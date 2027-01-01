"""the film join copies the pictures: its list, command, box reader and admission."""

from __future__ import annotations

import hashlib
import os
import struct
import subprocess
from collections.abc import Callable
from dataclasses import replace
from fractions import Fraction
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest
from test_av_reconstruction import _plan_kwargs

from comfyui_h3_context.adapters import film_packet_join as join
from comfyui_h3_context.adapters import media_subprocess
from comfyui_h3_context.adapters.av_reconstruction_media import (
    QualifiedAVMediaAdapter,
    _silence_wav,
)
from comfyui_h3_context.adapters.media_subprocess import (
    MediaProcessInvocation,
    OwnedOutputLease,
    create_output_lease,
)
from comfyui_h3_context.core.av_reconstruction import (
    AVBoundaryEvidence,
    AVMediaDescriptor,
    AVRational,
    AVReconstructionApproval,
    AVReconstructionPlan,
    AVTargetProfile,
    approve_av_reconstruction_plan,
    build_m26_derived_av_reconstruction_plan,
    native_av_target_profile,
    qualified_av_limits,
    qualified_av_target_profile,
    qualified_ffmpeg_capability,
)
from comfyui_h3_context.core.continuity_handoff import ContinuityBoundaryReceipt, ContinuityMode
from comfyui_h3_context.core.errors import MediaProcessError
from comfyui_h3_context.core.selective_rerun import SelectiveRerunDisposition

TARGET = native_av_target_profile(864, 480)
PARAMETER_SETS = bytes.fromhex("0164001effe1000667640028acd901000468ebe3cb")


def test_list_declares_only_the_video_stream_and_one_duration_per_segment() -> None:
    names = tuple(f"../h3-media-{letter}/artifact.media" for letter in "abc")

    assert join.film_list_text(names, (48, 72, 48), Fraction(24)) == (
        "ffconcat version 1.0\n"
        "stream\n"
        "exact_stream_id 0x1\n"
        "file ../h3-media-a/artifact.media\n"
        "duration 2.000000\n"
        "file ../h3-media-b/artifact.media\n"
        "duration 3.000000\n"
        "file ../h3-media-c/artifact.media\n"
        "duration 2.000000\n"
    )


def test_list_durations_are_differences_of_cumulative_starts() -> None:
    names = tuple(f"../h3-media-{letter}/artifact.media" for letter in "abc")

    text = join.film_list_text(names, (1, 1, 1), Fraction(30_000, 1_001))

    # One frame lasts 33366.67 us. Rounding each segment alone would end the list 1 us late.
    assert [line for line in text.splitlines() if line.startswith("duration ")] == [
        "duration 0.033367",
        "duration 0.033366",
        "duration 0.033367",
    ]


def test_entry_name_is_the_closed_relative_name_of_a_staged_lease(tmp_path: Path) -> None:
    scratch = (tmp_path / "scratch").resolve()
    segment = create_output_lease(scratch, suffix=".media")
    listing = create_output_lease(scratch, suffix=".ffconcat")
    try:
        assert join.film_list_entry_name(segment.path, listing.path) == (
            f"../{segment.path.parent.name}/artifact.media"
        )
    finally:
        listing.release()
        segment.release()


@pytest.mark.parametrize(
    "segment",
    (
        "other/h3-media-abc/artifact.media",
        "scratch/h3-media-abc/artifact.mp4",
        "scratch/h3-media-abc/clip.media",
        "scratch/holiday/artifact.media",
        "scratch/h3-media-/artifact.media",
        "scratch/h3-media-a b/artifact.media",
        "scratch/h3-media-a'b/artifact.media",
        "scratch/h3-media-\u00e9/artifact.media",
        "scratch/h3-media-abc/deeper/artifact.media",
    ),
)
def test_a_foreign_or_odd_segment_name_is_never_written(tmp_path: Path, segment: str) -> None:
    listing = tmp_path / "scratch" / "h3-media-list" / "artifact.ffconcat"

    assert join.film_list_entry_name(tmp_path / segment, listing) is None


def test_join_command_copies_the_picture_and_cuts_the_sound(tmp_path: Path) -> None:
    inputs = (tmp_path / "a.media", tmp_path / "b.media")
    listing = tmp_path / "list.ffconcat"
    output = tmp_path / "film.mp4"

    argv = join.film_join_arguments(
        "C:/tools/ffmpeg.exe",
        inputs,
        listing,
        output,
        segment_samples=(64_000, 96_000),
        target=TARGET,
    )

    guard = (
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "mov",
        "-codec_whitelist",
        "h264,aac",
    )
    assert argv == (
        "C:/tools/ffmpeg.exe",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        *guard,
        "-i",
        str(inputs[0]),
        *guard,
        "-i",
        str(inputs[1]),
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "concat,mov",
        "-codec_whitelist",
        "h264,aac",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        str(listing),
        "-filter_complex",
        "[0:a:0]atrim=end_sample=64000,asetpts=N/SR/TB[a0];"
        "[1:a:0]atrim=end_sample=96000,asetpts=N/SR/TB[a1];"
        "[a0][a1]concat=n=2:v=0:a=1[concat_a];"
        "[concat_a]atrim=end_sample=160000,asetpts=N/SR/TB[a]",
        "-map",
        "2:v:0",
        "-map",
        "[a]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-metadata",
        "encoder=",
        "-video_track_timescale",
        "90000",
        "-movflags",
        "+faststart",
        "-threads",
        "1",
        "-f",
        "mp4",
        "-n",
        str(output),
    )
    assert {"atrim", "asetpts", "concat"} <= set(qualified_ffmpeg_capability().filters)
    assert join.FILM_LIST_FORMAT_WHITELIST == ("concat", "mov")


def _box(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), kind) + payload


def _track(
    *,
    handler: bytes = b"vide",
    entry: bytes = b"avc1",
    parameter_sets: bytes | None = PARAMETER_SETS,
    entries: int = 1,
) -> bytes:
    children = _box(b"colr", bytes(11))
    if parameter_sets is not None:
        children = _box(b"avcC", parameter_sets) + children
    sample_entry = _box(entry, bytes(78) + children)
    stsd = _box(b"stsd", bytes(4) + struct.pack(">I", entries) + sample_entry * entries)
    minf = _box(b"minf", _box(b"stbl", stsd + _box(b"stts", bytes(8))))
    hdlr = _box(b"hdlr", bytes(8) + handler + bytes(13))
    return _box(b"trak", _box(b"tkhd", bytes(84)) + _box(b"mdia", hdlr + minf))


FTYP = _box(b"ftyp", b"isom" + bytes(4) + b"isomavc1")
MDAT = _box(b"mdat", b"\x00\x00\x01frame-bytes")
SOUND = _track(handler=b"soun", entry=b"mp4a", parameter_sets=None)


def _movie(*tracks: bytes) -> bytes:
    return _box(b"moov", _box(b"mvhd", bytes(100)) + b"".join(tracks))


def _write(tmp_path: Path, payload: bytes) -> Path:
    path = tmp_path / "segment.media"
    path.write_bytes(payload)
    return path


@pytest.mark.parametrize(
    "payload",
    (
        FTYP + MDAT + _movie(_track(), SOUND),
        FTYP + _movie(SOUND, _track()) + MDAT,
        FTYP + struct.pack(">I4sQ", 1, b"mdat", 16 + 5) + b"bytes" + _movie(_track()),
        FTYP + _movie(_track()) + struct.pack(">I4s", 0, b"mdat") + b"to the end",
    ),
    ids=("movie-last", "movie-first", "large-size", "size-to-end"),
)
def test_parameter_sets_are_read_from_the_video_track(tmp_path: Path, payload: bytes) -> None:
    assert join.read_h264_parameter_sets(_write(tmp_path, payload)) == PARAMETER_SETS


@pytest.mark.parametrize(
    "payload",
    (
        b"",
        b"not a movie at all",
        FTYP + MDAT,
        (FTYP + _movie(_track()))[:-10],
        FTYP + struct.pack(">I4s", 1_000_000, b"moov") + bytes(64),
        FTYP + struct.pack(">I4s", 4, b"free") + _movie(_track()),
        FTYP + _movie(SOUND),
        FTYP + _movie(_track(), _track()),
        FTYP + _movie(_track(entry=b"hvc1")),
        FTYP + _movie(_track(parameter_sets=None)),
        FTYP + _movie(_track(entries=2)),
        FTYP + _movie(_track()) + _movie(_track()),
    ),
    ids=(
        "empty",
        "text",
        "no-movie",
        "truncated",
        "oversized-declaration",
        "undersized-box",
        "sound-only",
        "two-video-tracks",
        "other-codec",
        "no-parameter-sets",
        "two-sample-entries",
        "two-movies",
    ),
)
def test_a_file_the_reader_cannot_vouch_for_is_unreadable(tmp_path: Path, payload: bytes) -> None:
    assert join.read_h264_parameter_sets(_write(tmp_path, payload)) is None


def test_the_reader_never_raises_and_bounds_the_movie_box(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert join.read_h264_parameter_sets(tmp_path / "absent.media") is None
    assert join.read_h264_parameter_sets(tmp_path) is None
    path = _write(tmp_path, FTYP + _movie(_track()))
    monkeypatch.setattr(join, "MAX_MOVIE_BOX_BYTES", 64)
    assert join.read_h264_parameter_sets(path) is None


def _descriptors() -> tuple[AVMediaDescriptor, ...]:
    """Two cut segments of the native target, 48 frames each."""

    return tuple(
        replace(
            item,
            video=replace(
                item.video,
                width=864,
                height=480,
                frame_rate=AVRational(24, 1),
                end_time=AVRational(2, 1),
                decoded_frame_count=48,
            ),
        )
        for item in _plan_kwargs(count=2)["media_descriptors"]
    )


def _refusal(
    *,
    descriptors: tuple[AVMediaDescriptor, ...] | None = None,
    frames: tuple[int, ...] = (48, 48),
    parameter_sets: tuple[bytes | None, ...] = (PARAMETER_SETS, PARAMETER_SETS),
) -> str | None:
    return join.film_copy_refusal(
        TARGET,
        _descriptors() if descriptors is None else descriptors,
        frames,
        parameter_sets,
    )


def test_matching_native_segments_are_admitted() -> None:
    assert _refusal() is None


def test_the_legacy_profile_is_never_copied() -> None:
    refusal = join.film_copy_refusal(
        qualified_av_target_profile(), _descriptors(), (48, 48), (PARAMETER_SETS,) * 2
    )

    assert refusal == "profile_not_native"
    assert refusal in join.FILM_COPY_REFUSALS


@pytest.mark.parametrize(
    "change",
    (
        {"codec": "hevc"},
        {"width": 866},
        {"height": 482},
        {"pixel_format": "yuv444p"},
        {"color_range": "pc"},
        {"color_space": "bt470bg"},
        {"color_primaries": "bt470bg"},
        {"color_transfer": "iec61966-2-1"},
        {"rotation_degrees": 90},
        # A descriptor holds frames = duration x rate, so these three move their end time too.
        {"frame_rate": AVRational(25, 1), "end_time": AVRational(48, 25)},
        {"time_base": AVRational(1, 12_288)},
        {"start_time": AVRational(1, 24), "end_time": AVRational(49, 24)},
        {"decoded_frame_count": 47, "end_time": AVRational(47, 24)},
    ),
    ids=lambda change: next(iter(change)),
)
def test_one_differing_video_fact_refuses_the_copy(change: dict[str, Any]) -> None:
    first, second = _descriptors()
    assert second.video is not None
    changed = replace(second, video=replace(second.video, **change))

    assert _refusal(descriptors=(first, changed)) == "segment_facts"


def test_missing_video_or_an_incomplete_census_refuses_the_copy() -> None:
    first, second = _descriptors()

    sound_only = replace(second, video=None, stream_count=1)
    assert _refusal(descriptors=(first, sound_only)) == "segment_facts"
    assert _refusal(descriptors=()) == "segment_facts"
    assert _refusal(frames=(48,)) == "segment_facts"
    assert _refusal(parameter_sets=(PARAMETER_SETS,)) == "segment_facts"


def test_parameter_sets_must_be_readable_and_byte_equal() -> None:
    unreadable = _refusal(parameter_sets=(PARAMETER_SETS, None))
    different = _refusal(parameter_sets=(PARAMETER_SETS, PARAMETER_SETS + b"\x00"))

    assert unreadable == "parameter_sets_unreadable"
    assert different == "parameter_sets_differ"
    assert {unreadable, different, "segment_facts"} <= set(join.FILM_COPY_REFUSALS)


def _lease_with(root: Path, payload: bytes | None) -> OwnedOutputLease:
    lease = create_output_lease(root, suffix=".mp4")
    if payload is not None:
        lease.path.write_bytes(payload)
    return lease


def test_adopt_moves_the_owned_artifact_into_an_empty_lease(tmp_path: Path) -> None:
    root = (tmp_path / "outputs").resolve()
    target = _lease_with(root, None)
    source = _lease_with(root, b"joined")

    target.adopt_artifact(source, expected_bytes=6)

    assert target.path.read_bytes() == b"joined"
    assert not source.path.exists()
    source.release()
    target.release()
    assert list(root.iterdir()) == []


@pytest.mark.parametrize(
    "case",
    (
        "existing-target",
        "foreign-size",
        "missing-source",
        "linked-source",
        "linked-target",
        "released-source",
        "released-target",
        "itself",
    ),
)
def test_adopt_refuses_anything_but_an_owned_artifact_into_an_empty_lease(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    root = (tmp_path / "outputs").resolve()
    target = _lease_with(root, b"earlier" if case == "existing-target" else None)
    source = _lease_with(root, None if case == "missing-source" else b"joined")
    if case in ("linked-source", "linked-target"):
        linked = source.path if case == "linked-source" else target.path
        real = media_subprocess._has_reparse_point
        monkeypatch.setattr(
            media_subprocess, "_has_reparse_point", lambda path: path == linked or real(path)
        )
    if case == "released-source":
        source.release()
    if case == "released-target":
        target.release()

    with pytest.raises(MediaProcessError):
        target.adopt_artifact(
            target if case == "itself" else source,
            expected_bytes=5 if case == "foreign-size" else 6,
        )

    monkeypatch.undo()
    if case == "existing-target":
        assert target.path.read_bytes() == b"earlier"
    else:
        assert not target.path.exists()
    source.release()
    target.release()
    assert list(root.iterdir()) == []


def _sha(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode()).hexdigest()


def build_native_plan(
    descriptors: tuple[AVMediaDescriptor, ...],
    derived_receipts: tuple[str, ...],
    target: AVTargetProfile,
) -> tuple[AVReconstructionPlan, AVReconstructionApproval]:
    """A native film of the given cut segments, approved from 310 to 600 on the test clock."""

    count = len(descriptors)
    workspace = _sha("workspace")
    plan = build_m26_derived_av_reconstruction_plan(
        workspace_id="workspace.native",
        workspace_revision=1,
        workspace_fingerprint=workspace,
        assembly_authorization_fingerprint=_sha("authorization"),
        generation_plan_fingerprint=_sha("generation-plan"),
        generation_state_fingerprint=_sha("generation-state"),
        manifest_fingerprints=tuple(_sha(f"manifest-{index}") for index in range(count)),
        derived_input_receipt_fingerprints=derived_receipts,
        source_contribution_fingerprints=tuple(_sha(f"source-{index}") for index in range(count)),
        segment_dispositions=(SelectiveRerunDisposition.QUEUE,) * count,
        media_descriptors=descriptors,
        boundary_evidence=tuple(
            AVBoundaryEvidence(
                workspace_id="workspace.native",
                workspace_revision=1,
                workspace_fingerprint=workspace,
                predecessor_segment_id=first.segment_id,
                successor_segment_id=second.segment_id,
                receipt=ContinuityBoundaryReceipt(
                    boundary_id=f"m26.cut.{index}",
                    mode=ContinuityMode.CUT,
                    audio_not_carried=True,
                ),
            )
            for index, (first, second) in enumerate(pairwise(descriptors))
        ),
        capability=qualified_ffmpeg_capability(),
        limits=qualified_av_limits(),
        target_profile=target,
        planned_at_ms=300,
    )
    return plan, approve_av_reconstruction_plan(plan, approved_at_ms=310, expires_at_ms=600)


# The rows below run the pinned FFmpeg pair.


def _media_pair() -> tuple[Path, Path]:
    ffmpeg = os.environ.get("H3_STREAM_COPY_FFMPEG_PATH")
    ffprobe = os.environ.get("H3_STREAM_COPY_FFPROBE_PATH")
    if not ffmpeg or not ffprobe:
        pytest.skip("exact Gate-0 media paths were not explicitly supplied")
    return Path(ffmpeg).resolve(strict=True), Path(ffprobe).resolve(strict=True)


def _run(*argv: object) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - exact qualified binary, fixed argv.
        [str(item) for item in argv],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )


def _host_source(ffmpeg: Path, path: Path, width: int, height: int, number: int) -> bytes:
    """A clip as the host saves one: 24 fps, 32 kHz, sRGB transfer, longer than its part."""

    completed = _run(
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size={width}x{height}:rate=24:duration=2",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency={220 + number * 37}:sample_rate=32000:duration=2",
        "-filter_complex",
        f"[0:v]hue=h={number * 47},noise=alls=10:allf=t,format=yuv420p[v]",
        "-map",
        "[v]",
        "-map",
        "1:a:0",
        "-c:v",
        "libx264",
        "-x264-params",
        "colorprim=bt709:transfer=iec61966-2-1:colormatrix=bt709:range=limited",
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "iec61966-2-1",
        "-c:a",
        "aac",
        "-ar",
        "32000",
        "-ac",
        "2",
        path,
    )
    assert completed.returncode == 0, completed.stderr
    return path.read_bytes()


def _picture_hashes(ffmpeg: Path, path: Path) -> list[str]:
    completed = _run(ffmpeg, "-v", "error", "-i", path, "-map", "0:v:0", "-f", "framemd5", "-")
    assert completed.returncode == 0, completed.stderr
    return [
        line.split(",")[-1].strip()
        for line in completed.stdout.splitlines()
        if line and not line.startswith("#")
    ]


def _sound_packets(ffmpeg: Path, path: Path) -> str:
    completed = _run(
        ffmpeg, "-v", "error", "-i", path, "-map", "0:a:0", "-c", "copy", "-f", "md5", "-"
    )
    assert completed.returncode == 0, completed.stderr
    return completed.stdout.strip()


def _cut_segments(
    adapter: QualifiedAVMediaAdapter,
    ffmpeg: Path,
    root: Path,
    width: int,
    height: int,
    count: int,
) -> tuple[tuple[AVMediaDescriptor, ...], tuple[str, ...], tuple[bytes, ...]]:
    """One second of each of ``count`` clips, cut by the product's own crop."""

    from test_av_reconstruction_media import _ReplaySource

    descriptors: list[AVMediaDescriptor] = []
    receipts: list[str] = []
    crops: list[bytes] = []
    for number in range(count):
        payload = _host_source(ffmpeg, root / f"source-{number}.mp4", width, height, number)
        lease = adapter.derive_m26_input(
            segment_id=f"segment.native.{number}",
            original_receipt_fingerprint=_sha(f"original-{number}"),
            original_source=_ReplaySource(payload),
            contribution_frames=24,
            contribution_samples=32_000,
        )
        try:
            receipt = _sha(f"derived-{number}")
            descriptors.append(
                lease.inspect(
                    segment_id=f"segment.native.{number}", derived_receipt_fingerprint=receipt
                )
            )
            receipts.append(receipt)
            crops.append(lease._lease.path.read_bytes())
        finally:
            lease.release()
    return tuple(descriptors), tuple(receipts), tuple(crops)


@pytest.mark.parametrize(
    ("width", "height", "count"),
    ((864, 480, 1), (864, 480, 2), (864, 480, 5), (864, 480, 15), (640, 640, 2)),
)
def test_real_pair_film_keeps_the_segments_pictures_and_todays_sound(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    width: int,
    height: int,
    count: int,
) -> None:
    ffmpeg, ffprobe = _media_pair()
    now = [250]
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: now[0],
    )
    target = native_av_target_profile(width, height)
    descriptors, receipts, crops = _cut_segments(adapter, ffmpeg, tmp_path, width, height, count)
    segments = [tmp_path / f"segment-{number}.mp4" for number in range(count)]
    for path, payload in zip(segments, crops, strict=True):
        path.write_bytes(payload)
    plan, approval = build_native_plan(descriptors, receipts, target)
    outputs = (tmp_path / "outputs").resolve()
    film = create_output_lease(outputs, suffix=".mp4")
    today = create_output_lease(outputs, suffix=".mp4")
    now[0] = 400
    try:
        adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=tuple(
                (segment.segment_id, payload)
                for segment, payload in zip(plan.segments, crops, strict=True)
            ),
            aggregate_output=film,
            derived_outputs=(),
        )
        invocation = adapter._aggregate_invocation(
            tuple(segments),
            today,
            1 << 30,
            expected_frames=24 * count,
            expected_samples=32_000 * count,
            segment_frames=(24,) * count,
            segment_samples=(32_000,) * count,
            target_profile=target,
        )
        encoded = _run(*invocation.argv)
        assert encoded.returncode == 0, encoded.stderr

        # The normal route copies: it never falls back on the pinned pair.
        assert not [item for item in caplog.records if "film join" in item.getMessage()]
        expected = [value for path in segments for value in _picture_hashes(ffmpeg, path)]
        assert len(expected) == 24 * count
        assert _picture_hashes(ffmpeg, film.path) == expected
        # The check can tell the two routes apart: today's encode changes the pictures.
        assert _picture_hashes(ffmpeg, today.path) != expected
        assert _sound_packets(ffmpeg, film.path) == _sound_packets(ffmpeg, today.path)
    finally:
        today.release()
        film.release()


def test_real_pair_refuses_a_foreign_container_as_a_later_input(tmp_path: Path) -> None:
    ffmpeg, ffprobe = _media_pair()
    from test_av_reconstruction_media import _executable_plan
    from test_av_seam_media import _seam_plan
    from test_av_seam_policy import _blend_spec

    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: 400,
    )
    clip = tmp_path / "clip.mp4"
    _host_source(ffmpeg, clip, 512, 512, 0)
    wave_file = tmp_path / "sound.wav"
    wave_file.write_bytes(_silence_wav(48_000))
    flac = tmp_path / "sound.flac"
    made = _run(ffmpeg, "-v", "error", "-nostdin", "-i", wave_file, "-c:a", "flac", flac)
    assert made.returncode == 0, made.stderr
    listing = tmp_path / "list.ffconcat"
    listing.write_text("ffconcat version 1.0\nfile clip.mp4\n", encoding="ascii")
    outputs = (tmp_path / "outputs").resolve()

    def run_into_a_new_lease(build: Callable[[OwnedOutputLease], MediaProcessInvocation]) -> str:
        lease = create_output_lease(outputs, suffix=".mp4")
        try:
            completed = _run(*build(lease).argv)
            return "" if completed.returncode == 0 else completed.stderr
        finally:
            lease.release()

    joins = (
        lambda lease: adapter._aggregate_invocation(
            (clip, wave_file),
            lease,
            1 << 26,
            expected_frames=60,
            expected_samples=96_000,
            segment_frames=(30, 30),
            segment_samples=(48_000, 48_000),
        ),
        lambda lease: adapter._seam_aggregate_invocation(
            (clip, wave_file), lease, 1 << 26, seam_plan=_seam_plan((_blend_spec(15),))
        ),
        lambda lease: adapter._film_copy_invocation(
            (clip, wave_file),
            listing,
            lease,
            1 << 26,
            segment_samples=(48_000, 48_000),
            target=native_av_target_profile(512, 512),
        ),
    )
    for build in joins:
        assert "not on whitelist" in run_into_a_new_lease(build)

    segment = _executable_plan(b"synthetic-private-segment", missing_audio=True)[0].segments[0]

    def transform(silence: Path) -> Callable[[OwnedOutputLease], MediaProcessInvocation]:
        return lambda lease: adapter._transform_invocation(segment, clip, lease, silence, 1 << 26)

    assert "not on whitelist" in run_into_a_new_lease(transform(flac))
    assert run_into_a_new_lease(transform(wave_file)) == ""
