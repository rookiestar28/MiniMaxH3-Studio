"""exact-capability media inspection adapter tests."""

from __future__ import annotations

import hashlib
import inspect
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
from array import array
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from typing import Any, BinaryIO, cast

import pytest
from media_pin_fixture import semantic_media_pin
from test_av_reconstruction import _plan_kwargs
from test_film_packet_join import (
    FTYP,
    PARAMETER_SETS,
    _box,
    _movie,
    _track,
    build_native_plan,
)

import comfyui_h3_context.adapters.av_reconstruction_media as media_module
from comfyui_h3_context.adapters.av_reconstruction_media import (
    AVMediaAdapterError,
    M26DerivedMediaLease,
    QualifiedAVMediaAdapter,
)
from comfyui_h3_context.adapters.av_reconstruction_pipeline import execute_av_reconstruction
from comfyui_h3_context.adapters.av_reconstruction_store import (
    AVStoreInspectionStatus,
    AVStorePolicy,
    PrivateAVReconstructionStore,
)
from comfyui_h3_context.adapters.av_reconstruction_transport import AVTransportError
from comfyui_h3_context.adapters.film_packet_join import FILM_COPY_REFUSALS
from comfyui_h3_context.adapters.media_subprocess import (
    MediaProcessInvocation,
    OwnedOutputLease,
    ProcessCapture,
    ProcessStatus,
    SubprocessMediaRunner,
    create_output_lease,
)
from comfyui_h3_context.core.av_reconstruction import (
    AVMediaDescriptor,
    AVOperation,
    AVRational,
    AVReconstructionApproval,
    AVReconstructionPlan,
    AVReconstructionReceipt,
    approve_av_reconstruction_plan,
    build_av_reconstruction_plan,
    native_av_target_profile,
    qualified_av_limits,
    qualified_av_target_profile,
    qualified_ffmpeg_capability,
)
from comfyui_h3_context.core.errors import MediaProcessError
from comfyui_h3_context.core.segment_artifacts import SegmentArtifactReceipt


@pytest.mark.parametrize("durations", [(1,), (1, 1), (15, 15), (15, 1), (1, 2, 1)])
def test_real_aac_aggregate_keeps_exact_video_cadence(
    tmp_path: Path, durations: tuple[int, ...]
) -> None:
    ffmpeg_value = os.environ.get("H3_CONTEXT_AUTHORIZED_FFMPEG_PATH")
    ffprobe_value = os.environ.get("H3_CONTEXT_AUTHORIZED_FFPROBE_PATH")
    if not ffmpeg_value or not ffprobe_value:
        pytest.skip("exact authorized media tool paths were not explicitly supplied")
    ffmpeg = Path(ffmpeg_value).resolve(strict=True)
    ffprobe = Path(ffprobe_value).resolve(strict=True)
    target = qualified_av_target_profile()
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=tmp_path / "scratch",
        clock_ms=lambda: 1,
    )
    sources: list[Path] = []
    for index, seconds in enumerate(durations):
        color = ("red", "blue")[index % 2]
        source = tmp_path / f"normalized-{index}.mp4"
        subprocess.run(
            [
                str(ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                f"color=c={color}:size={target.width}x{target.height}:rate=30:duration={seconds}",
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency={400 + index * 400}:sample_rate=48000:duration={seconds}",
                "-ac",
                "2",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-color_range",
                "tv",
                "-colorspace",
                "bt709",
                "-color_primaries",
                "bt709",
                "-color_trc",
                "bt709",
                "-video_track_timescale",
                "30000",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-threads",
                "1",
                "-n",
                str(source),
            ],
            check=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=60,
        )
        sources.append(source)
        source_capture = adapter._runner.run(adapter._probe_invocation(source))
        assert source_capture.status is ProcessStatus.SUCCEEDED
        source_probe = json.loads(source_capture.stdout)
        audio_frames = [row for row in source_probe["frames"] if row["media_type"] == "audio"]
        print(
            json.dumps(
                {
                    "source": index,
                    "seconds": seconds,
                    "audioEffectiveSamples": sum(row["duration"] for row in audio_frames),
                    "audioDecodedSamples": sum(row["nb_samples"] for row in audio_frames),
                    "lastAudioFrame": audio_frames[-1],
                }
            )
        )
    output = create_output_lease(tmp_path / "outputs", suffix=".mp4")
    try:
        expected_frames = sum(durations) * 30
        expected_samples = sum(durations) * 48_000
        seam_plan = None
        if len(durations) == 3:
            from test_av_seam_media import _seam_plan
            from test_av_seam_policy import _blend_spec

            from comfyui_h3_context.core.av_seam_policy import AVSeamOperation, AVSeamSpec

            seam_plan = _seam_plan(
                (AVSeamSpec(operation=AVSeamOperation.DIRECT_JOIN), _blend_spec(15)), count=3
            )
            expected_frames = seam_plan.total_output_frames
            expected_samples = seam_plan.total_output_samples
        # The old invocation remains executable during the controlled original-byte rollback.
        segment_kwargs: dict[str, Any] = {}
        if "segment_frames" in inspect.signature(adapter._aggregate_invocation).parameters:
            segment_kwargs = {
                "segment_frames": tuple(value * 30 for value in durations),
                "segment_samples": tuple(value * 48_000 for value in durations),
            }
        invocation = (
            adapter._seam_aggregate_invocation(
                tuple(sources), output, 64 * 1024 * 1024, seam_plan=seam_plan
            )
            if seam_plan is not None
            else adapter._aggregate_invocation(
                tuple(sources),
                output,
                64 * 1024 * 1024,
                expected_frames=expected_frames,
                expected_samples=expected_samples,
                **segment_kwargs,
            )
        )
        if len(sources) > 1:
            # PCM isolates the actual graph's direct join from a second lossy AAC encode.
            command = [str(ffmpeg), "-hide_banner", "-loglevel", "error", "-nostdin"]
            for source in sources:
                command.extend(("-i", str(source)))
            command.extend(
                (
                    "-filter_complex",
                    invocation.argv[invocation.argv.index("-filter_complex") + 1],
                    "-map",
                    "[v]",
                    "-f",
                    "null",
                    str(tmp_path / "discard.video"),
                    "-map",
                    "[a]",
                    "-ac",
                    "1",
                    "-f",
                    "f32le",
                    "pipe:1",
                )
            )
            joined_pcm = subprocess.run(command, check=True, capture_output=True, timeout=60).stdout
            source_pcm = subprocess.run(
                [
                    str(ffmpeg),
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-nostdin",
                    "-i",
                    str(sources[1]),
                    "-vn",
                    "-ac",
                    "1",
                    "-f",
                    "f32le",
                    "pipe:1",
                ],
                check=True,
                capture_output=True,
                timeout=30,
            ).stdout
            joined_samples, source_samples = array("f"), array("f")
            joined_samples.frombytes(joined_pcm)
            source_samples.frombytes(source_pcm)
            boundary = durations[0] * 48_000
            direct_join_error = max(
                abs(a - b)
                for a, b in zip(
                    joined_samples[boundary : boundary + 24_000],
                    source_samples[:24_000],
                    strict=True,
                )
            )
            print(json.dumps({"directJoinMaxSampleError": direct_join_error}))
            assert direct_join_error == 0
        adapter._run_ffmpeg(invocation, None)
        capture = adapter._runner.run(adapter._probe_invocation(output.path))
        assert capture.status is ProcessStatus.SUCCEEDED
        raw = json.loads(capture.stdout)
        video = next(row for row in raw["streams"] if row["codec_type"] == "video")
        frames = [row for row in raw["frames"] if row["media_type"] == "video"]
        print(
            json.dumps(
                {
                    "secondsPerSource": durations,
                    "averageRate": video["avg_frame_rate"],
                    "realRate": video["r_frame_rate"],
                    "videoDuration": video["duration"],
                    "frames": len(frames),
                    "boundaryTimestamps": [
                        row["best_effort_timestamp"]
                        for row in frames[durations[0] * 30 - 2 : durations[0] * 30 + 3]
                    ],
                    "bytes": output.path.stat().st_size,
                }
            )
        )
        descriptor = adapter._inspect_staged_output(
            output,
            segment_id="reconstruction.aggregate",
            authority_fingerprint=_fp(b"aggregate"),
            maximum_bytes=64 * 1024 * 1024,
            maximum_duration_ms=qualified_av_limits().max_total_duration_ms,
            cancellation=None,
        )
        assert descriptor.video is not None and descriptor.audio is not None
        assert descriptor.video.frame_rate == AVRational(30, 1)
        assert descriptor.video.decoded_frame_count == expected_frames
        assert descriptor.audio.decoded_sample_count == expected_samples
        assert descriptor.video.start_time == descriptor.audio.start_time == AVRational(0, 1)
        assert (
            descriptor.video.end_time.fraction
            == descriptor.audio.end_time.fraction
            == Fraction(expected_frames, 30)
        )
    finally:
        output.release()


def _fp(payload: bytes) -> str:
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def _probe_payload(
    *,
    vfr: bool = False,
    extra_stream: bool = False,
    video_frame_count: int = 30,
    format_duration: str = "1.000000",
    video_duration: str = "1.000000",
    audio_duration: str = "1.000000",
    discontinuous_video: bool = False,
    video_codec: str = "h264",
    pixel_format: str = "yuv420p",
    audio_codec: str = "aac",
    sample_format: str = "fltp",
    missing_audio: bool = False,
    duplicate_audio: bool = False,
    start_seconds: int = 0,
    discontinuous_audio: bool = False,
    initial_padding: int | None = 0,
    trailing_padding: int | None = None,
    seek_preroll: int | None = None,
    audio_frame_side_data: bool = False,
    video_frame_side_data_type: str | None = "H.26[45] User Data Unregistered SEI message",
    width: int = 512,
    sample_rate: int = 48_000,
    seconds: int = 1,
    frame_rate: int = 30,
) -> bytes:
    complete_audio_frames, final_audio_samples = divmod(sample_rate * seconds, 1024)
    audio_sizes = [1024] * complete_audio_frames
    if final_audio_samples:
        audio_sizes.append(final_audio_samples)
    audio_offset = 0
    audio_frames: list[dict[str, object]] = []
    for sample_count in audio_sizes:
        frame: dict[str, object] = {
            "media_type": "audio",
            "stream_index": 1,
            "best_effort_timestamp": (
                start_seconds * sample_rate
                + audio_offset
                + int(discontinuous_audio and audio_offset == audio_sizes[0] * 23)
            ),
            "duration": sample_count,
            "nb_samples": 1024,
        }
        if audio_frame_side_data and audio_offset == 0:
            frame["side_data_list"] = [
                {
                    "side_data_type": "Skip Samples",
                    "skip_samples": 1024,
                    "discard_padding": 0,
                }
            ]
        audio_frames.append(frame)
        audio_offset += sample_count
    video_frames = [
        {
            "media_type": "video",
            "stream_index": 0,
            "best_effort_timestamp": (
                start_seconds * 90_000
                + index * (90_000 // frame_rate)
                + int(discontinuous_video and index == 15)
            ),
            "duration": 90_000 // frame_rate,
        }
        for index in range(video_frame_count)
    ]
    if video_frame_side_data_type is not None:
        video_frames[0]["side_data_list"] = [{"side_data_type": video_frame_side_data_type}]
    streams: list[dict[str, object]] = [
        {
            "index": 0,
            "codec_type": "video",
            "codec_name": video_codec,
            "width": width,
            "height": 512,
            "pix_fmt": pixel_format,
            "color_range": "tv",
            "color_space": "bt709",
            "color_primaries": "bt709",
            "color_transfer": "bt709",
            "r_frame_rate": "60/1" if vfr else f"{frame_rate}/1",
            "avg_frame_rate": f"{frame_rate}/1",
            "time_base": "1/90000",
            "start_time": f"{start_seconds}.000000",
            "duration": video_duration,
        },
        {
            "index": 1,
            "codec_type": "audio",
            "codec_name": audio_codec,
            "sample_fmt": sample_format,
            "sample_rate": str(sample_rate),
            "channels": 2,
            "channel_layout": "stereo",
            "time_base": f"1/{sample_rate}",
            "start_time": f"{start_seconds}.000000",
            "duration": audio_duration,
            "r_frame_rate": "0/0",
            "avg_frame_rate": "0/0",
        },
    ]
    if initial_padding is not None:
        streams[1]["initial_padding"] = initial_padding
    if trailing_padding is not None:
        streams[1]["trailing_padding"] = trailing_padding
    if seek_preroll is not None:
        streams[1]["seek_preroll"] = seek_preroll
    if missing_audio:
        streams = streams[:1]
        audio_frames = []
    elif duplicate_audio:
        streams.append({**streams[1], "index": 2})
    if extra_stream:
        streams.append({"index": 2, "codec_type": "subtitle", "codec_name": "mov_text"})
    return json.dumps(
        {
            "format": {
                "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
                "duration": format_duration,
            },
            "streams": streams,
            "frames": [*video_frames, *audio_frames],
            "programs": [],
            "stream_groups": [],
        },
        separators=(",", ":"),
    ).encode("utf-8")


def _probe_with_unknown_member(location: str) -> bytes:
    value = cast(dict[str, Any], json.loads(_probe_payload()))
    if location == "root":
        value["unknown_root"] = True
    elif location == "format":
        cast(dict[str, Any], value["format"])["unknown_format"] = True
    elif location == "video_stream":
        cast(list[dict[str, Any]], value["streams"])[0]["unknown_video"] = True
    elif location == "frame":
        cast(list[dict[str, Any]], value["frames"])[0]["unknown_frame"] = True
    elif location == "programs":
        value["programs"] = [{"program_id": 1}]
    else:
        raise AssertionError("unknown probe fixture location")
    return json.dumps(value, separators=(",", ":")).encode("utf-8")


class _MutableCancellation:
    def __init__(self) -> None:
        self.cancelled = False
        self.calls = 0

    def is_cancelled(self) -> bool:
        self.calls += 1
        return self.cancelled


@contextmanager
def _accepted_pin(_path: Path, _expected_sha256: str) -> Iterator[None]:
    yield


def _stub_media_pins(monkeypatch: pytest.MonkeyPatch, *, native_media_pin: bool = False) -> None:
    monkeypatch.setattr(media_module, "_pin_exact_executable", _accepted_pin)
    if not native_media_pin:
        monkeypatch.setattr(media_module, "_pin_regular_media", semantic_media_pin)


def _adapter(
    root: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    probe_payload: bytes,
    status: ProcessStatus = ProcessStatus.SUCCEEDED,
) -> tuple[QualifiedAVMediaAdapter, list[MediaProcessInvocation]]:
    ffmpeg = (root / "ffmpeg.exe").resolve()
    ffprobe = (root / "ffprobe.exe").resolve()
    ffmpeg.write_bytes(b"synthetic ffmpeg")
    ffprobe.write_bytes(b"synthetic ffprobe")
    invocations: list[MediaProcessInvocation] = []

    def fake_run(
        _self: SubprocessMediaRunner,
        invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        del cancellation
        invocations.append(invocation)
        return ProcessCapture(
            status=status,
            stdout=probe_payload if status is ProcessStatus.SUCCEEDED else b"",
            stderr=b"private diagnostic must not escape",
            exit_code=0 if status is ProcessStatus.SUCCEEDED else 1,
        )

    _stub_media_pins(monkeypatch)
    monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
    return (
        QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 100,
        ),
        invocations,
    )


def test_exact_probe_builds_closed_descriptor_and_keeps_locator_private(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, invocations = _adapter(
            root,
            monkeypatch,
            probe_payload=_probe_payload(),
        )

        descriptor = adapter.inspect_payload(
            segment_id="segment.1",
            artifact_receipt_fingerprint=_fp(b"receipt"),
            artifact_output_fingerprint=_fp(payload),
            payload=payload,
        )

        assert descriptor.container == "mp4"
        assert descriptor.capability_fingerprint == qualified_ffmpeg_capability().fingerprint
        assert descriptor.warning_codes == ()
        assert descriptor.video is not None
        assert descriptor.video.frame_rate == AVRational(30, 1)
        assert descriptor.video.decoded_frame_count == 30
        assert descriptor.audio is not None
        assert descriptor.audio.decoded_sample_count == 48_000
        assert descriptor.audio.end_time == AVRational(1, 1)
        assert len(invocations) == 1
        invocation = invocations[0]
        assert invocation.executable == str((root / "ffprobe.exe").resolve())
        assert invocation.argv[0] == invocation.executable
        show_entries = invocation.argv[invocation.argv.index("-show_entries") + 1]
        assert "initial_padding" in show_entries
        assert "trailing_padding" in show_entries
        assert "seek_preroll" in show_entries
        assert "frame_side_data=side_data_type,skip_samples,discard_padding" in show_entries
        assert "-nostdin" not in invocation.argv
        assert invocation.argv.index("-show_format") < invocation.argv.index("-show_entries")
        assert invocation.argv.index("-show_streams") < invocation.argv.index("-show_entries")
        assert invocation.argv.index("-show_frames") < invocation.argv.index("-show_entries")
        public = json.dumps(invocation.to_public_dict(), sort_keys=True)
        assert str(root) not in public
        assert tuple((root / "scratch").iterdir()) == ()


@pytest.mark.skipif(os.name != "nt", reason="Real Windows executable identity pin")
def test_real_hash_replacement_is_rejected_before_process_use() -> None:
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"wrong ffmpeg identity")
        ffprobe.write_bytes(b"wrong ffprobe identity")

        with pytest.raises(AVMediaAdapterError, match="adapter_capability_changed"):
            QualifiedAVMediaAdapter(
                ffmpeg_path=ffmpeg,
                ffprobe_path=ffprobe,
                scratch_root=(root / "scratch").resolve(),
                clock_ms=lambda: 100,
            )


@pytest.mark.skipif(os.name != "nt", reason="Windows sharing semantics")
@pytest.mark.parametrize("pin_kind", ("executable", "media"))
def test_windows_pin_denies_in_place_write_during_use(pin_kind: str) -> None:
    with tempfile.TemporaryDirectory() as temporary:
        path = (Path(temporary) / "pinned.bin").resolve()
        original = b"A" * 4096
        replacement = b"B" * 4096
        path.write_bytes(original)

        def assert_write_denied() -> None:
            with pytest.raises(OSError):
                path.write_bytes(replacement)

        if pin_kind == "executable":
            with media_module._pin_exact_executable(
                path,
                hashlib.sha256(original).hexdigest(),
            ):
                assert_write_denied()
        else:
            with media_module._pin_regular_media(path, len(original)):
                assert_write_denied()

        assert path.read_bytes() == original


@pytest.mark.skipif(os.name != "nt", reason="Windows sharing semantics")
def test_windows_read_pin_still_allows_exact_executable_spawn() -> None:
    executable = Path(sys.executable).resolve()
    expected = hashlib.sha256(executable.read_bytes()).hexdigest()

    with media_module._pin_exact_executable(executable, expected):
        completed = subprocess.run(  # noqa: S603
            (str(executable), "-c", "raise SystemExit(0)"),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            shell=False,
            check=False,
        )

    assert completed.returncode == 0


@pytest.mark.parametrize(
    ("probe_payload", "expected"),
    (
        (_probe_payload(vfr=True), "inspection_invalid"),
        (_probe_payload(extra_stream=True), "inspection_invalid"),
        (_probe_payload(duplicate_audio=True), "inspection_invalid"),
        (_probe_payload(video_codec="vp8"), "inspection_invalid"),
        (_probe_payload(pixel_format="yuv444p"), "inspection_invalid"),
        (_probe_payload(audio_codec="mp3"), "inspection_invalid"),
        (_probe_payload(sample_format="s16"), "inspection_invalid"),
        (_probe_payload(discontinuous_audio=True), "inspection_invalid"),
        (_probe_payload(start_seconds=-1), "inspection_invalid"),
        (_probe_payload(initial_padding=1023), "inspection_invalid"),
        (_probe_payload(initial_padding=1024, trailing_padding=1024), "inspection_invalid"),
        (_probe_payload(audio_frame_side_data=True), "inspection_invalid"),
        (
            _probe_payload(video_frame_side_data_type="Mastering display metadata"),
            "inspection_invalid",
        ),
        (_probe_with_unknown_member("root"), "inspection_invalid"),
        (_probe_with_unknown_member("format"), "inspection_invalid"),
        (_probe_with_unknown_member("video_stream"), "inspection_invalid"),
        (_probe_with_unknown_member("frame"), "inspection_invalid"),
        (_probe_with_unknown_member("programs"), "inspection_invalid"),
        (b'{"format":', "inspection_invalid"),
    ),
)
def test_untrusted_probe_variants_fail_closed(
    monkeypatch: pytest.MonkeyPatch,
    probe_payload: bytes,
    expected: str,
) -> None:
    payload = b"synthetic-private-segment"
    with tempfile.TemporaryDirectory() as temporary:
        adapter, _ = _adapter(
            Path(temporary),
            monkeypatch,
            probe_payload=probe_payload,
        )
        with pytest.raises(AVMediaAdapterError, match=expected):
            adapter.inspect_payload(
                segment_id="segment.1",
                artifact_receipt_fingerprint=_fp(b"receipt"),
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
            )


@pytest.mark.parametrize(
    "probe_payload",
    (
        _probe_payload(format_duration="2.000000"),
        _probe_payload(video_duration="2.000000"),
        _probe_payload(audio_duration="2.000000"),
        _probe_payload(discontinuous_video=True),
    ),
)
def test_inconsistent_probe_timestamps_and_durations_fail_closed(
    monkeypatch: pytest.MonkeyPatch,
    probe_payload: bytes,
) -> None:
    payload = b"synthetic-private-segment"
    with tempfile.TemporaryDirectory() as temporary:
        adapter, _ = _adapter(
            Path(temporary),
            monkeypatch,
            probe_payload=probe_payload,
        )
        with pytest.raises(AVMediaAdapterError, match="inspection_invalid"):
            adapter.inspect_payload(
                segment_id="segment.1",
                artifact_receipt_fingerprint=_fp(b"receipt"),
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
            )


def _millisecond_rounded_probe(
    *, audio_samples: int, audio_duration: str, format_duration: str, video_frames: int = 24
) -> bytes:
    """A 24 fps / 32 kHz probe whose audio timeline is ``audio_samples`` long.

    Host SaveVideo MP4s state the stream and format durations in the movie timescale (1/1000 s):
    a 124-frame (5 s segment) output decodes 165,334 audio samples but declares 5.167 s.
    """

    value = cast(
        dict[str, Any],
        json.loads(
            _probe_payload(
                sample_rate=32_000,
                frame_rate=24,
                video_frame_count=video_frames,
                video_duration=f"{video_frames / 24:.6f}",
                audio_duration=audio_duration,
                format_duration=format_duration,
            )
        ),
    )
    frames = cast(list[dict[str, Any]], value["frames"])
    last_audio = [frame for frame in frames if frame["media_type"] == "audio"][-1]
    last_audio["duration"] = audio_samples - 31 * 1024
    assert 0 < last_audio["duration"] <= 1024
    return json.dumps(value, separators=(",", ":")).encode("utf-8")


def _inspect_probe(monkeypatch: pytest.MonkeyPatch, probe_payload: bytes) -> AVMediaDescriptor:
    payload = b"synthetic-private-segment"
    with tempfile.TemporaryDirectory() as temporary:
        adapter, _ = _adapter(Path(temporary), monkeypatch, probe_payload=probe_payload)
        return adapter.inspect_payload(
            segment_id="segment.1",
            artifact_receipt_fingerprint=_fp(b"receipt"),
            artifact_output_fingerprint=_fp(payload),
            payload=payload,
        )


@pytest.mark.parametrize(
    ("video_frames", "format_duration"),
    # The second case makes the audio the longest stream, so the format duration is rounded too.
    ((24, "1.000000"), (23, "1.000000")),
)
def test_millisecond_rounded_container_durations_are_admitted(
    monkeypatch: pytest.MonkeyPatch, video_frames: int, format_duration: str
) -> None:
    descriptor = _inspect_probe(
        monkeypatch,
        _millisecond_rounded_probe(
            audio_samples=31_990,
            audio_duration="1.000000",
            format_duration=format_duration,
            video_frames=video_frames,
        ),
    )

    # The decoded timeline stays the authority; the rounded declaration is only cross-checked.
    assert descriptor.audio is not None
    assert descriptor.audio.decoded_sample_count == 31_990
    assert descriptor.audio.end_time == AVRational(3_199, 3_200)
    assert descriptor.video is not None
    assert descriptor.video.decoded_frame_count == video_frames


@pytest.mark.parametrize(
    ("audio_samples", "audio_duration"),
    (
        (31_990, "1.001000"),  # on the millisecond grid, but 1.3125 ms from the timeline
        (31_968, "1.000000"),  # exactly 1 ms from the timeline: not a rounding of it
        (31_990, "1.000300"),  # off the millisecond grid: only the one-tick tolerance applies
    ),
)
def test_declared_durations_beyond_millisecond_rounding_fail_closed(
    monkeypatch: pytest.MonkeyPatch, audio_samples: int, audio_duration: str
) -> None:
    with pytest.raises(AVMediaAdapterError, match="inspection_invalid"):
        _inspect_probe(
            monkeypatch,
            _millisecond_rounded_probe(
                audio_samples=audio_samples,
                audio_duration=audio_duration,
                format_duration="1.000000",
            ),
        )


def _restated_millisecond_video_probe(video_duration: str) -> bytes:
    """A 170-frame (7 s continuation segment) probe on host SaveVideo's 1/12288 video time base.

    MP4 writes the video edit list in the movie timescale (1/1000 s), and ffprobe restates it in the
    track's time base: a 7083 ms edit list becomes 87,036 ticks, printed as 7.083008 s, while the
    decoded timeline is 170/24 = 7.083333 s.
    """

    value = cast(
        dict[str, Any],
        json.loads(
            _probe_payload(
                sample_rate=32_000,
                frame_rate=24,
                video_frame_count=170,
                seconds=7,
                video_duration=video_duration,
                audio_duration="7.000000",
                format_duration=video_duration,
            )
        ),
    )
    cast(list[dict[str, Any]], value["streams"])[0]["time_base"] = "1/12288"
    for frame in cast(list[dict[str, Any]], value["frames"]):
        if frame["media_type"] == "video":
            frame["best_effort_timestamp"] = frame["best_effort_timestamp"] // 3_750 * 512
            frame["duration"] = 512
    return json.dumps(value, separators=(",", ":")).encode("utf-8")


def test_millisecond_edit_list_restated_in_the_video_time_base_is_admitted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    descriptor = _inspect_probe(monkeypatch, _restated_millisecond_video_probe("7.083008"))

    # The decoded timeline stays the authority; the restated declaration is only cross-checked.
    assert descriptor.video is not None
    assert descriptor.video.decoded_frame_count == 170
    assert descriptor.audio is not None
    assert descriptor.audio.decoded_sample_count == 224_000


def test_video_declaration_off_every_whole_millisecond_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 7.0831 s is 1.2 ticks of 1/12288 from 7.083 s and 2.9 ticks from the decoded 170/24 s.
    with pytest.raises(AVMediaAdapterError, match="inspection_invalid"):
        _inspect_probe(monkeypatch, _restated_millisecond_video_probe("7.083100"))


@pytest.mark.parametrize("missing_audio", (False, True))
def test_audio_absence_and_nonzero_timestamps_are_explicit_facts(
    monkeypatch: pytest.MonkeyPatch,
    missing_audio: bool,
) -> None:
    payload = b"synthetic-private-segment"
    with tempfile.TemporaryDirectory() as temporary:
        adapter, _ = _adapter(
            Path(temporary),
            monkeypatch,
            probe_payload=_probe_payload(missing_audio=missing_audio, start_seconds=1),
        )
        descriptor = adapter.inspect_payload(
            segment_id="segment.1",
            artifact_receipt_fingerprint=_fp(b"receipt"),
            artifact_output_fingerprint=_fp(payload),
            payload=payload,
        )

        assert descriptor.video is not None
        assert descriptor.video.start_time == AVRational(1, 1)
        assert descriptor.video.end_time == AVRational(2, 1)
        assert descriptor.stream_count == (1 if missing_audio else 2)
        if missing_audio:
            assert descriptor.audio is None
        else:
            assert descriptor.audio is not None
            assert descriptor.audio.start_time == AVRational(1, 1)


@pytest.mark.parametrize("trailing_padding", (None, 0))
@pytest.mark.parametrize("seek_preroll", (None, 0))
def test_one_reported_aac_priming_frame_leaves_the_sample_accounting_unchanged(
    monkeypatch: pytest.MonkeyPatch,
    trailing_padding: int | None,
    seek_preroll: int | None,
) -> None:
    primed = _inspect_probe(
        monkeypatch,
        _probe_payload(
            initial_padding=1024, trailing_padding=trailing_padding, seek_preroll=seek_preroll
        ),
    )
    zero = _inspect_probe(monkeypatch, _probe_payload(initial_padding=0))
    absent = _inspect_probe(monkeypatch, _probe_payload(initial_padding=None))

    assert primed.audio is not None
    assert primed.audio == zero.audio == absent.audio
    assert primed.audio.start_time == AVRational(0, 1)
    assert primed.audio.decoded_sample_count == 48_000
    assert primed.audio.end_time == AVRational(1, 1)


@pytest.mark.parametrize(
    "probe_payload",
    (
        _probe_payload(initial_padding=1025),
        _probe_payload(initial_padding=2048),
        _probe_payload(initial_padding=-1),
        _probe_payload(initial_padding=1024, trailing_padding=1),
        _probe_payload(initial_padding=1024, seek_preroll=1),
        _probe_payload(seek_preroll=1024),
        _probe_payload(initial_padding=1024, audio_codec="pcm_s16le"),
    ),
)
def test_other_audio_padding_stays_refused(
    monkeypatch: pytest.MonkeyPatch,
    probe_payload: bytes,
) -> None:
    with pytest.raises(AVMediaAdapterError, match="inspection_invalid"):
        _inspect_probe(monkeypatch, probe_payload)


def test_reported_aac_priming_is_refused_away_from_a_zero_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    twin = _inspect_probe(monkeypatch, _probe_payload(start_seconds=1))
    assert twin.audio is not None and twin.audio.start_time == AVRational(1, 1)

    with pytest.raises(AVMediaAdapterError, match="inspection_invalid"):
        _inspect_probe(monkeypatch, _probe_payload(start_seconds=1, initial_padding=1024))


def test_duplicate_probe_member_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = b"synthetic-private-segment"
    duplicate = _probe_payload().replace(
        b'{"format":',
        b'{"format":{"format_name":"mov","format_name":"mp4","duration":"1"},"ignored":',
        1,
    )
    with tempfile.TemporaryDirectory() as temporary:
        adapter, _ = _adapter(
            Path(temporary),
            monkeypatch,
            probe_payload=duplicate,
        )
        with pytest.raises(AVMediaAdapterError, match="inspection_invalid"):
            adapter.inspect_payload(
                segment_id="segment.1",
                artifact_receipt_fingerprint=_fp(b"receipt"),
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
            )


def test_executable_replacement_at_use_time_spawns_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    pin_count = 0
    run_count = 0

    @contextmanager
    def replacement_pin(_path: Path, _expected_sha256: str) -> Iterator[None]:
        nonlocal pin_count
        pin_count += 1
        if pin_count >= 3:
            raise AVMediaAdapterError("adapter_capability_changed")
        yield

    def fake_run(
        _self: SubprocessMediaRunner,
        _invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        nonlocal run_count
        del cancellation
        run_count += 1
        raise AssertionError("replacement must fail before spawn")

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        monkeypatch.setattr(media_module, "_pin_exact_executable", replacement_pin)
        monkeypatch.setattr(media_module, "_pin_regular_media", semantic_media_pin)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 100,
        )

        with pytest.raises(AVMediaAdapterError, match="adapter_capability_changed"):
            adapter.inspect_payload(
                segment_id="segment.1",
                artifact_receipt_fingerprint=_fp(b"receipt"),
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
            )

        assert run_count == 0
        assert tuple((root / "scratch").iterdir()) == ()


def test_process_concurrency_is_shared_across_adapter_instances(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    entered = threading.Event()
    release = threading.Event()

    def blocking_run(
        _self: SubprocessMediaRunner,
        _invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        del cancellation
        entered.set()
        if not release.wait(timeout=5):
            raise AssertionError("test process slot was not released")
        return ProcessCapture(
            status=ProcessStatus.SUCCEEDED,
            stdout=_probe_payload(),
            exit_code=0,
        )

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", blocking_run)
        adapters = tuple(
            QualifiedAVMediaAdapter(
                ffmpeg_path=ffmpeg,
                ffprobe_path=ffprobe,
                scratch_root=(root / f"scratch-{index}").resolve(),
                clock_ms=lambda: 100,
            )
            for index in range(2)
        )

        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(
                adapters[0].inspect_payload,
                segment_id="segment.1",
                artifact_receipt_fingerprint=_fp(b"receipt"),
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
            )
            assert entered.wait(timeout=5)
            with pytest.raises(AVMediaAdapterError, match="resource_limit"):
                adapters[1].inspect_payload(
                    segment_id="segment.1",
                    artifact_receipt_fingerprint=_fp(b"receipt"),
                    artifact_output_fingerprint=_fp(payload),
                    payload=payload,
                )
            release.set()
            first_descriptor = first.result(timeout=5)
            assert first_descriptor.video is not None
            assert first_descriptor.video.decoded_frame_count == 30


def test_inspection_pins_staged_input_across_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    active: set[str] = set()

    @contextmanager
    def tracked_pin(path: Path, maximum_bytes: int) -> Iterator[tuple[int, str]]:
        stored = path.read_bytes()
        assert len(stored) <= maximum_bytes
        key = str(path)
        active.add(key)
        try:
            yield len(stored), _fp(stored)
        finally:
            active.remove(key)

    def fake_run(
        _self: SubprocessMediaRunner,
        invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        del cancellation
        assert invocation.argv[-1] in active
        return ProcessCapture(
            status=ProcessStatus.SUCCEEDED,
            stdout=_probe_payload(),
            exit_code=0,
        )

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(media_module, "_pin_regular_media", tracked_pin)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 100,
        )

        adapter.inspect_payload(
            segment_id="segment.1",
            artifact_receipt_fingerprint=_fp(b"receipt"),
            artifact_output_fingerprint=_fp(payload),
            payload=payload,
        )

        assert active == set()


@pytest.mark.parametrize(
    ("status", "expected"),
    (
        (ProcessStatus.OUTPUT_LIMIT, "resource_limit"),
        (ProcessStatus.TIMED_OUT, "timed_out"),
        (ProcessStatus.CANCELLED, "cancelled"),
        (ProcessStatus.TERMINATION_FAILED, "termination_failed"),
        (ProcessStatus.SPAWN_FAILED, "adapter_unavailable"),
    ),
)
def test_probe_process_statuses_map_without_raw_diagnostics(
    monkeypatch: pytest.MonkeyPatch,
    status: ProcessStatus,
    expected: str,
) -> None:
    payload = b"synthetic-private-segment"
    with tempfile.TemporaryDirectory() as temporary:
        adapter, _ = _adapter(
            Path(temporary),
            monkeypatch,
            probe_payload=b"",
            status=status,
        )
        with pytest.raises(AVMediaAdapterError) as raised:
            adapter.inspect_payload(
                segment_id="segment.1",
                artifact_receipt_fingerprint=_fp(b"receipt"),
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
            )
        assert raised.value.code == expected
        assert "private diagnostic" not in str(raised.value)


def test_inspection_rechecks_cancellation_after_successful_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    cancellation_state = _MutableCancellation()
    with tempfile.TemporaryDirectory() as temporary:
        adapter, _ = _adapter(
            Path(temporary),
            monkeypatch,
            probe_payload=_probe_payload(),
        )

        def cancel_after_probe(
            _self: SubprocessMediaRunner,
            _invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            assert cancellation is cancellation_state
            cancellation_state.cancelled = True
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=_probe_payload(),
                exit_code=0,
            )

        monkeypatch.setattr(SubprocessMediaRunner, "run", cancel_after_probe)
        with pytest.raises(AVMediaAdapterError, match="cancelled"):
            adapter.inspect_payload(
                segment_id="segment.1",
                artifact_receipt_fingerprint=_fp(b"receipt"),
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
                cancellation=cancellation_state,
            )

        assert cancellation_state.calls >= 2


def _executable_plan(
    payload: bytes,
    *,
    missing_audio: bool,
) -> tuple[AVReconstructionPlan, AVReconstructionApproval]:
    kwargs = _plan_kwargs(count=1)
    receipt = replace(
        kwargs["artifact_receipts"][0],
        output_fingerprint=_fp(payload),
        byte_length=len(payload),
        receipt_fingerprint=None,
    )
    descriptor = replace(
        kwargs["media_descriptors"][0],
        artifact_receipt_fingerprint=receipt.fingerprint,
        artifact_output_fingerprint=receipt.output_fingerprint,
        artifact_byte_length=receipt.byte_length,
        stream_count=1 if missing_audio else 2,
        audio=None if missing_audio else kwargs["media_descriptors"][0].audio,
    )
    decision = replace(
        kwargs["selective_plan"].decisions[0],
        reused_receipt_fingerprint=receipt.fingerprint,
    )
    selective_plan = replace(
        kwargs["selective_plan"],
        decisions=(decision,),
        reusable_receipts=(receipt,),
        plan_fingerprint=None,
    )
    selective_approval = replace(
        kwargs["selective_approval"],
        plan_fingerprint=selective_plan.fingerprint,
        approval_fingerprint=None,
    )
    plan = build_av_reconstruction_plan(
        **{
            **kwargs,
            "selective_plan": selective_plan,
            "selective_approval": selective_approval,
            "artifact_receipts": (receipt,),
            "media_descriptors": (descriptor,),
        }
    )
    approval = approve_av_reconstruction_plan(
        plan,
        approved_at_ms=310,
        expires_at_ms=600,
    )
    return plan, approval


def _plan_from_inspected_descriptor(
    *,
    receipt: SegmentArtifactReceipt,
    descriptor: AVMediaDescriptor,
) -> tuple[AVReconstructionPlan, AVReconstructionApproval]:
    kwargs = _plan_kwargs(count=1)
    decision = replace(
        kwargs["selective_plan"].decisions[0],
        reused_receipt_fingerprint=receipt.fingerprint,
    )
    selective_plan = replace(
        kwargs["selective_plan"],
        decisions=(decision,),
        reusable_receipts=(receipt,),
        plan_fingerprint=None,
    )
    selective_approval = replace(
        kwargs["selective_approval"],
        plan_fingerprint=selective_plan.fingerprint,
        approval_fingerprint=None,
    )
    plan = build_av_reconstruction_plan(
        **{
            **kwargs,
            "selective_plan": selective_plan,
            "selective_approval": selective_approval,
            "artifact_receipts": (receipt,),
            "media_descriptors": (descriptor,),
        }
    )
    return plan, approve_av_reconstruction_plan(
        plan,
        approved_at_ms=310,
        expires_at_ms=600,
    )


def _qualified_binary_paths_from_environment() -> tuple[Path, Path]:
    ffmpeg_value = os.environ.get("H3_M17_11_FFMPEG_PATH")
    ffprobe_value = os.environ.get("H3_M17_11_FFPROBE_PATH")
    if not ffmpeg_value or not ffprobe_value:
        pytest.skip("exact Gate-0 media paths were not explicitly supplied")
    return Path(ffmpeg_value).resolve(strict=True), Path(ffprobe_value).resolve(strict=True)


def test_exact_qualified_binary_executes_activated_profile_matrix() -> None:
    ffmpeg, ffprobe = _qualified_binary_paths_from_environment()
    cases = (
        ("passthrough", 512, 48_000, True, (AVOperation.PASSTHROUGH,)),
        ("normalize_video", 640, 48_000, True, (AVOperation.NORMALIZE_VIDEO,)),
        ("normalize_audio", 512, 96_000, True, (AVOperation.NORMALIZE_AUDIO,)),
        ("insert_silence", 512, 48_000, False, (AVOperation.INSERT_SILENCE,)),
    )
    workspace_tmp = (Path.cwd() / ".tmp").resolve()
    workspace_tmp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=workspace_tmp) as temporary:
        root = Path(temporary).resolve()
        now_ms = [250]
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: now_ms[0],
        )
        output_root = root / "outputs"
        output_root.mkdir()

        for name, width, sample_rate, has_audio, expected_operations in cases:
            media_path = root / f"{name}.mp4"
            argv = [
                str(ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                f"color=c=black:s={width}x512:r=30:d=1",
            ]
            if has_audio:
                argv.extend(
                    (
                        "-f",
                        "lavfi",
                        "-i",
                        f"anullsrc=r={sample_rate}:cl=stereo:d=1",
                    )
                )
            argv.extend(("-map", "0:v:0"))
            if has_audio:
                argv.extend(("-map", "1:a:0"))
            argv.extend(
                (
                    "-frames:v",
                    "30",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-preset",
                    "medium",
                    "-crf",
                    "18",
                    "-x264-params",
                    "colorprim=bt709:transfer=bt709:colormatrix=bt709:range=limited",
                )
            )
            if has_audio:
                argv.extend(
                    (
                        "-c:a",
                        "aac",
                        "-b:a",
                        "192k",
                        "-ar",
                        str(sample_rate),
                        "-ac",
                        "2",
                    )
                )
            argv.extend(
                (
                    "-map_metadata",
                    "-1",
                    "-map_chapters",
                    "-1",
                    "-metadata",
                    "encoder=",
                    "-color_range",
                    "tv",
                    "-colorspace",
                    "bt709",
                    "-color_primaries",
                    "bt709",
                    "-color_trc",
                    "bt709",
                    "-video_track_timescale",
                    "90000",
                    "-movflags",
                    "+faststart",
                    "-threads",
                    "1",
                    "-n",
                    str(media_path),
                )
            )
            generated = subprocess.run(  # noqa: S603
                argv,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                shell=False,
                check=False,
                timeout=30,
            )
            assert generated.returncode == 0
            payload = media_path.read_bytes()
            kwargs = _plan_kwargs(count=1)
            receipt = replace(
                kwargs["artifact_receipts"][0],
                output_fingerprint=_fp(payload),
                byte_length=len(payload),
                receipt_fingerprint=None,
            )
            assert receipt.output_fingerprint is not None
            now_ms[0] = 250
            descriptor = adapter.inspect_payload(
                segment_id=receipt.segment_id,
                artifact_receipt_fingerprint=receipt.fingerprint,
                artifact_output_fingerprint=receipt.output_fingerprint,
                payload=payload,
            )
            plan, approval = _plan_from_inspected_descriptor(
                receipt=receipt,
                descriptor=descriptor,
            )
            assert plan.segments[0].operations == expected_operations
            aggregate = create_output_lease(output_root, suffix=".mp4")
            derived = (
                None
                if expected_operations == (AVOperation.PASSTHROUGH,)
                else create_output_lease(output_root, suffix=".mp4")
            )
            now_ms[0] = 400
            result = adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((receipt.segment_id, payload),),
                aggregate_output=aggregate,
                derived_outputs=(() if derived is None else ((receipt.segment_id, derived),)),
            )
            media_module._assert_exact_output(
                result.aggregate_descriptor,
                expected_frames=30,
                expected_samples=48_000,
            )
            assert aggregate.path.is_file()
            aggregate.release()
            if derived is not None:
                assert derived.path.is_file()
                derived.release()

            # the same real-binary case executed from an incremental source must be
            # observationally identical to the whole-bytes execution just performed.
            source = _ReplaySource(payload)
            source_aggregate = create_output_lease(output_root, suffix=".mp4")
            source_derived = (
                None
                if expected_operations == (AVOperation.PASSTHROUGH,)
                else create_output_lease(output_root, suffix=".mp4")
            )
            source_result = adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((receipt.segment_id, source),),
                aggregate_output=source_aggregate,
                derived_outputs=(
                    () if source_derived is None else ((receipt.segment_id, source_derived),)
                ),
            )
            assert source.stream_calls == (
                1 if expected_operations == (AVOperation.PASSTHROUGH,) else 2
            )
            assert source_result.execution_fingerprint == result.execution_fingerprint
            assert (
                source_result.aggregate_descriptor.to_wire()
                == result.aggregate_descriptor.to_wire()
            )
            source_aggregate.release()
            if source_derived is not None:
                source_derived.release()


def _executable_operation_plan(
    payload: bytes,
    *,
    operation: AVOperation,
    claimed_audio_codec: str = "aac",
) -> tuple[AVReconstructionPlan, AVReconstructionApproval]:
    kwargs = _plan_kwargs(count=1)
    receipt = replace(
        kwargs["artifact_receipts"][0],
        output_fingerprint=_fp(payload),
        byte_length=len(payload),
        receipt_fingerprint=None,
    )
    descriptor = replace(
        kwargs["media_descriptors"][0],
        artifact_receipt_fingerprint=receipt.fingerprint,
        artifact_output_fingerprint=receipt.output_fingerprint,
        artifact_byte_length=receipt.byte_length,
    )
    if operation is AVOperation.NORMALIZE_VIDEO:
        assert descriptor.video is not None
        descriptor = replace(descriptor, video=replace(descriptor.video, width=640))
    elif operation is AVOperation.NORMALIZE_AUDIO:
        assert descriptor.audio is not None
        descriptor = replace(
            descriptor,
            audio=replace(
                descriptor.audio,
                codec=claimed_audio_codec,
                sample_rate=96_000,
                time_base=AVRational(1, 96_000),
                decoded_sample_count=96_000,
            ),
        )
    else:
        raise AssertionError("unsupported operation fixture")
    decision = replace(
        kwargs["selective_plan"].decisions[0],
        reused_receipt_fingerprint=receipt.fingerprint,
    )
    selective_plan = replace(
        kwargs["selective_plan"],
        decisions=(decision,),
        reusable_receipts=(receipt,),
        plan_fingerprint=None,
    )
    selective_approval = replace(
        kwargs["selective_approval"],
        plan_fingerprint=selective_plan.fingerprint,
        approval_fingerprint=None,
    )
    plan = build_av_reconstruction_plan(
        **{
            **kwargs,
            "selective_plan": selective_plan,
            "selective_approval": selective_approval,
            "artifact_receipts": (receipt,),
            "media_descriptors": (descriptor,),
        }
    )
    assert plan.segments[0].operations == (operation,)
    return plan, approve_av_reconstruction_plan(
        plan,
        approved_at_ms=310,
        expires_at_ms=600,
    )


@pytest.mark.parametrize(
    ("missing_audio", "expected_operation", "expected_ffmpeg_calls"),
    (
        (False, AVOperation.PASSTHROUGH, 1),
        (True, AVOperation.INSERT_SILENCE, 2),
    ),
)
def test_execution_uses_approved_operations_and_reinspects_every_output(
    monkeypatch: pytest.MonkeyPatch,
    missing_audio: bool,
    expected_operation: AVOperation,
    expected_ffmpeg_calls: int,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=missing_audio)
    assert expected_operation in plan.segments[0].operations
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        derived = create_output_lease(output_root, suffix=".mp4") if missing_audio else None
        invocations: list[MediaProcessInvocation] = []

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            del cancellation
            invocations.append(invocation)
            if invocation.tool == "ffmpeg":
                for lease in invocation.output_leases:
                    lease.path.write_bytes(b"synthetic encoded output")
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(b"synthetic encoded output"),
                    artifacts=invocation.output_leases,
                )
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=_probe_payload(
                    missing_audio=(
                        missing_audio and not any(item.tool == "ffmpeg" for item in invocations)
                    )
                ),
                exit_code=0,
            )

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        result = adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=((plan.segments[0].segment_id, payload),),
            aggregate_output=aggregate,
            derived_outputs=(() if derived is None else ((plan.segments[0].segment_id, derived),)),
        )

        ffmpeg_calls = [item for item in invocations if item.tool == "ffmpeg"]
        ffprobe_calls = [item for item in invocations if item.tool == "ffprobe"]
        assert len(ffmpeg_calls) == expected_ffmpeg_calls
        assert all(
            "colorprim=bt709:transfer=bt709:colormatrix=bt709:range=limited" in item.argv
            for item in ffmpeg_calls
            if "libx264" in item.argv
        )
        assert all(item.argv[item.argv.index("-f") + 1] == "mp4" for item in ffmpeg_calls)
        aggregate_filter = ffmpeg_calls[-1].argv[ffmpeg_calls[-1].argv.index("-filter_complex") + 1]
        assert "trim=end_frame=30" in aggregate_filter
        assert "atrim=end_sample=48000" in aggregate_filter
        assert len(ffprobe_calls) == 2 + int(missing_audio)
        assert all(item.executable in {str(ffmpeg), str(ffprobe)} for item in invocations)
        assert result.aggregate_descriptor.video is not None
        assert result.aggregate_descriptor.video.decoded_frame_count == 30
        assert result.aggregate_descriptor.audio is not None
        assert result.aggregate_descriptor.audio.decoded_sample_count == 48_000
        assert len(result.derived_descriptors) == int(missing_audio)
        assert result.execution_fingerprint.startswith("sha256:")
        assert aggregate.path.is_file()
        if derived is not None:
            assert derived.path.is_file()
            transform_argv = " ".join(ffmpeg_calls[0].argv)
            assert "aformat" in transform_argv
            assert "atrim=end_sample=48000" in transform_argv
            assert "-y" not in ffmpeg_calls[0].argv

        aggregate.release()
        if derived is not None:
            derived.release()


def test_execution_rechecks_cancellation_before_result_handoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    cancellation = _MutableCancellation()
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        _stub_media_pins(monkeypatch)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        def fake_ffmpeg(
            _self: QualifiedAVMediaAdapter,
            _invocation: MediaProcessInvocation,
            _cancellation: object,
        ) -> None:
            return

        def inspect_then_cancel(
            _self: QualifiedAVMediaAdapter,
            _lease: OwnedOutputLease,
            **_kwargs: object,
        ) -> AVMediaDescriptor:
            cancellation.cancelled = True
            return plan.segments[0].descriptor

        monkeypatch.setattr(QualifiedAVMediaAdapter, "_run_ffmpeg", fake_ffmpeg)
        monkeypatch.setattr(
            QualifiedAVMediaAdapter,
            "_inspect_staged_output",
            inspect_then_cancel,
        )

        with pytest.raises(AVMediaAdapterError, match="cancelled"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, payload),),
                aggregate_output=aggregate,
                derived_outputs=(),
                cancellation=cancellation,
            )

        assert cancellation.calls >= 2
        assert aggregate.released


@pytest.mark.parametrize(
    ("operation", "required_argv", "forbidden_argv"),
    (
        (
            AVOperation.NORMALIZE_VIDEO,
            (
                "scale=512:512:force_original_aspect_ratio=decrease:force_divisible_by=2:"
                "flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30/1,",
                "-c:v libx264",
                "-c:a copy",
                "-x264-params",
                "colorprim=bt709:transfer=bt709:colormatrix=bt709:range=limited",
            ),
            ("aresample=",),
        ),
        (
            AVOperation.NORMALIZE_AUDIO,
            ("aresample=48000", "-c:v copy", "-c:a aac"),
            ("scale=",),
        ),
    ),
)
def test_each_activated_transform_maps_to_exact_approved_command(
    monkeypatch: pytest.MonkeyPatch,
    operation: AVOperation,
    required_argv: tuple[str, ...],
    forbidden_argv: tuple[str, ...],
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_operation_plan(payload, operation=operation)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        derived = create_output_lease(output_root, suffix=".mp4")
        invocations: list[MediaProcessInvocation] = []

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            del cancellation
            invocations.append(invocation)
            if invocation.tool == "ffmpeg":
                invocation.output_leases[0].path.write_bytes(b"synthetic encoded output")
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(b"synthetic encoded output"),
                    artifacts=invocation.output_leases,
                )
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=(
                    _probe_payload(width=640)
                    if operation is AVOperation.NORMALIZE_VIDEO
                    and not any(item.tool == "ffmpeg" for item in invocations)
                    else _probe_payload(sample_rate=96_000)
                    if operation is AVOperation.NORMALIZE_AUDIO
                    and not any(item.tool == "ffmpeg" for item in invocations)
                    else _probe_payload()
                ),
                exit_code=0,
            )

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=((plan.segments[0].segment_id, payload),),
            aggregate_output=aggregate,
            derived_outputs=((plan.segments[0].segment_id, derived),),
        )

        transform = next(item for item in invocations if item.tool == "ffmpeg")
        joined = " ".join(transform.argv)
        assert all(value in joined for value in required_argv)
        assert all(value not in joined for value in forbidden_argv)
        assert transform.max_owned_output_bytes <= plan.limits.max_aggregate_output_bytes
        aggregate.release()
        derived.release()


def test_execution_reinspects_every_source_before_transform_spawn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_operation_plan(
        payload,
        operation=AVOperation.NORMALIZE_AUDIO,
        claimed_audio_codec="pcm_s16le",
    )
    assert plan.segments[0].descriptor.audio is not None
    assert plan.segments[0].descriptor.audio.codec == "pcm_s16le"
    invocations: list[MediaProcessInvocation] = []

    def fake_run(
        _self: SubprocessMediaRunner,
        invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        del cancellation
        invocations.append(invocation)
        if invocation.tool == "ffmpeg":
            raise AssertionError("source facts must be reconciled before transform spawn")
        return ProcessCapture(
            status=ProcessStatus.SUCCEEDED,
            stdout=_probe_payload(),
            exit_code=0,
        )

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        derived = create_output_lease(output_root, suffix=".mp4")
        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        with pytest.raises(AVMediaAdapterError, match="inspection_stale"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, payload),),
                aggregate_output=aggregate,
                derived_outputs=((plan.segments[0].segment_id, derived),),
            )

        assert invocations
        assert all(item.tool == "ffprobe" for item in invocations)
        assert aggregate.released
        assert derived.released


def test_output_reinspection_mismatch_releases_all_outputs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        ffmpeg_seen = False

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            nonlocal ffmpeg_seen
            del cancellation
            if invocation.tool == "ffmpeg":
                ffmpeg_seen = True
                invocation.output_leases[0].path.write_bytes(b"mismatched output")
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(b"mismatched output"),
                    artifacts=invocation.output_leases,
                )
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=_probe_payload(video_frame_count=29 if ffmpeg_seen else 30),
                exit_code=0,
            )

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        with pytest.raises(AVMediaAdapterError, match="media_output_invalid"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, payload),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert aggregate.released
        assert tuple((root / "scratch").iterdir()) == ()


def test_execution_pins_every_process_input_and_enforces_temp_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=True)
    active: dict[str, int] = {}

    @contextmanager
    def tracked_pin(path: Path, maximum_bytes: int) -> Iterator[tuple[int, str]]:
        stored = path.read_bytes()
        assert len(stored) <= maximum_bytes
        key = str(path)
        active[key] = active.get(key, 0) + 1
        try:
            yield len(stored), _fp(stored)
        finally:
            active[key] -= 1
            if active[key] == 0:
                del active[key]

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        derived = create_output_lease(output_root, suffix=".mp4")
        ffmpeg_seen = False

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            nonlocal ffmpeg_seen
            del cancellation
            if invocation.tool == "ffmpeg":
                ffmpeg_seen = True
                input_paths = tuple(
                    invocation.argv[index + 1]
                    for index, value in enumerate(invocation.argv[:-1])
                    if value == "-i"
                )
                assert input_paths
                assert all(active.get(path, 0) > 0 for path in input_paths)
                invocation.output_leases[0].path.write_bytes(b"synthetic encoded output")
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(b"synthetic encoded output"),
                    artifacts=invocation.output_leases,
                )
            assert active.get(invocation.argv[-1], 0) > 0
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=_probe_payload(missing_audio=not ffmpeg_seen),
                exit_code=0,
            )

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(media_module, "_pin_regular_media", tracked_pin)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        result = adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=((plan.segments[0].segment_id, payload),),
            aggregate_output=aggregate,
            derived_outputs=((plan.segments[0].segment_id, derived),),
        )

        assert result.aggregate_descriptor.video is not None
        assert active == {}
        aggregate.release()
        derived.release()


def test_temp_budget_exhaustion_prevents_process_spawn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    run_count = 0

    def fake_run(
        _self: SubprocessMediaRunner,
        _invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        nonlocal run_count
        del cancellation
        run_count += 1
        raise AssertionError("exhausted temp budget must prevent spawn")

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        constrained = replace(plan.limits, max_temp_bytes=len(payload) - 1)
        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(media_module, "qualified_av_limits", lambda: constrained)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        with pytest.raises(AVMediaAdapterError, match="resource_limit"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, payload),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert run_count == 0
        assert aggregate.released


def test_scratch_cleanup_failure_releases_otherwise_successful_outputs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    original_release = OwnedOutputLease.release
    injected = False
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            del cancellation
            if invocation.tool == "ffmpeg":
                invocation.output_leases[0].path.write_bytes(b"synthetic encoded output")
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(b"synthetic encoded output"),
                    artifacts=invocation.output_leases,
                )
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=_probe_payload(),
                exit_code=0,
            )

        def fail_one_scratch_release(lease: OwnedOutputLease) -> None:
            nonlocal injected
            if not injected and str(lease.root).startswith(str(root / "scratch")):
                injected = True
                raise OSError("injected private cleanup failure")
            original_release(lease)

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        monkeypatch.setattr(OwnedOutputLease, "release", fail_one_scratch_release)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        with pytest.raises(AVMediaAdapterError, match="cleanup_failed"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, payload),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert injected
        assert aggregate.released


# ---------------------------------------------------------------------------
# incremental source-backed inputs and the rolling assembly
# ---------------------------------------------------------------------------


class _ReplaySource:
    """Fake ``AVSegmentSource`` replaying one payload into every destination.

    ``report_declared=True`` models a lying source: it writes ``replay`` but reports the
    declared identity, so only the adapter's own pinned hash can catch the forgery.
    """

    def __init__(
        self,
        payload: bytes,
        *,
        declared: tuple[int, str] | None = None,
        replay: bytes | None = None,
        error: Exception | None = None,
        report_declared: bool = False,
        fail_on_call: int | None = None,
    ) -> None:
        self._replay = payload if replay is None else replay
        self._declared = (len(payload), _fp(payload)) if declared is None else declared
        self._error = error
        self._report_declared = report_declared
        self._fail_on_call = fail_on_call
        self.stream_calls = 0
        self.destinations: list[Path] = []
        self.prior_destination_alive_at_call: list[bool] = []

    @property
    def byte_length(self) -> int:
        return self._declared[0]

    @property
    def content_fingerprint(self) -> str:
        return self._declared[1]

    def stream_into(
        self,
        destination: Path,
        *,
        cancellation: object = None,
    ) -> tuple[int, str]:
        del cancellation
        self.stream_calls += 1
        self.prior_destination_alive_at_call.append(
            any(item.exists() for item in self.destinations)
        )
        self.destinations.append(Path(destination))
        if self._error is not None and self._fail_on_call in (None, self.stream_calls):
            raise self._error
        with open(destination, "xb") as handle:
            handle.write(self._replay)
        if self._report_declared:
            return self._declared
        return (len(self._replay), _fp(self._replay))


def _prepared_adapter(
    monkeypatch: pytest.MonkeyPatch,
    root: Path,
    *,
    missing_audio: bool,
    native_media_pin: bool = False,
) -> tuple[QualifiedAVMediaAdapter, OwnedOutputLease, OwnedOutputLease | None]:
    root.mkdir(parents=True, exist_ok=True)
    ffmpeg = (root / "ffmpeg.exe").resolve()
    ffprobe = (root / "ffprobe.exe").resolve()
    ffmpeg.write_bytes(b"synthetic ffmpeg")
    ffprobe.write_bytes(b"synthetic ffprobe")
    output_root = root / "outputs"
    output_root.mkdir()
    aggregate = create_output_lease(output_root, suffix=".mp4")
    derived = create_output_lease(output_root, suffix=".mp4") if missing_audio else None
    invocations: list[MediaProcessInvocation] = []

    def fake_run(
        _self: SubprocessMediaRunner,
        invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        del cancellation
        invocations.append(invocation)
        if invocation.tool == "ffmpeg":
            for lease in invocation.output_leases:
                lease.path.write_bytes(b"synthetic encoded output")
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                exit_code=0,
                owned_output_bytes=len(b"synthetic encoded output"),
                artifacts=invocation.output_leases,
            )
        return ProcessCapture(
            status=ProcessStatus.SUCCEEDED,
            stdout=_probe_payload(
                missing_audio=(
                    missing_audio and not any(item.tool == "ffmpeg" for item in invocations)
                )
            ),
            exit_code=0,
        )

    _stub_media_pins(monkeypatch, native_media_pin=native_media_pin)
    monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(root / "scratch").resolve(),
        clock_ms=lambda: 400,
    )
    return adapter, aggregate, derived


@pytest.mark.parametrize("missing_audio", (False, True))
def test_source_backed_execution_matches_bytes_execution_exactly(
    monkeypatch: pytest.MonkeyPatch,
    missing_audio: bool,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=missing_audio)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, derived = _prepared_adapter(
            monkeypatch, root / "bytes", missing_audio=missing_audio
        )
        baseline = adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=((plan.segments[0].segment_id, payload),),
            aggregate_output=aggregate,
            derived_outputs=(() if derived is None else ((plan.segments[0].segment_id, derived),)),
        )
        aggregate.release()
        if derived is not None:
            derived.release()

        source = _ReplaySource(payload)
        adapter, aggregate, derived = _prepared_adapter(
            monkeypatch, root / "src", missing_audio=missing_audio
        )
        incremental = adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=((plan.segments[0].segment_id, source),),
            aggregate_output=aggregate,
            derived_outputs=(() if derived is None else ((plan.segments[0].segment_id, derived),)),
        )

        # Parity oracle: the incremental transport must be observationally identical.
        assert incremental.execution_fingerprint == baseline.execution_fingerprint
        assert incremental.aggregate_descriptor.to_wire() == baseline.aggregate_descriptor.to_wire()
        assert [item.to_wire() for item in incremental.derived_descriptors] == [
            item.to_wire() for item in baseline.derived_descriptors
        ]
        # Rolling assembly: a non-passthrough source streams once to verify and once to
        # transform, and the verified copy is already gone when the second stream begins.
        assert source.stream_calls == (2 if missing_audio else 1)
        if missing_audio:
            assert len(set(source.destinations)) == 2
            assert source.prior_destination_alive_at_call == [False, False]
        assert not any(item.exists() for item in source.destinations)
        assert tuple((root / "src" / "scratch").iterdir()) == ()
        aggregate.release()
        if derived is not None:
            derived.release()


def test_source_declared_identity_mismatch_fails_before_any_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, _ = _prepared_adapter(monkeypatch, root, missing_audio=False)
        source = _ReplaySource(payload, declared=(len(payload) + 1, _fp(payload)))

        with pytest.raises(AVMediaAdapterError, match="inspection_stale"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, source),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert source.stream_calls == 0
        assert aggregate.released


@pytest.mark.skipif(os.name != "nt", reason="Real Windows media identity pin")
def test_lying_source_content_is_caught_by_the_adapters_own_pin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, _ = _prepared_adapter(
            monkeypatch, root, missing_audio=False, native_media_pin=True
        )
        # Same length, different content, and the source reports the declared identity:
        # only the adapter's own pinned hash can catch it.
        source = _ReplaySource(
            payload,
            replay=b"synthetic-PRIVATE-segment",
            report_declared=True,
        )

        with pytest.raises(AVMediaAdapterError, match="inspection_stale"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, source),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert source.stream_calls == 1
        assert aggregate.released
        assert tuple((root / "scratch").iterdir()) == ()


@pytest.mark.parametrize(
    ("error", "expected_code"),
    (
        (RuntimeError("foreign source failure"), "inspection_unavailable"),
        (AVTransportError("transport_unavailable"), "inspection_unavailable"),
        (AVTransportError("transport_identity_mismatch"), "inspection_stale"),
        (AVTransportError("transport_cancelled"), "cancelled"),
    ),
)
def test_source_stream_failures_map_to_closed_adapter_outcomes(
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
    expected_code: str,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, _ = _prepared_adapter(monkeypatch, root, missing_audio=False)
        source = _ReplaySource(payload, error=error)

        with pytest.raises(AVMediaAdapterError, match=expected_code):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, source),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert source.stream_calls == 1
        assert aggregate.released
        assert tuple((root / "scratch").iterdir()) == ()


def test_a_payload_that_is_neither_bytes_nor_source_is_unsupported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, _ = _prepared_adapter(monkeypatch, root, missing_audio=False)

        with pytest.raises(AVMediaAdapterError, match="operation_unsupported"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, cast(bytes, bytearray(payload))),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert aggregate.released


def _executable_cohort_plan(
    payloads: tuple[bytes, ...],
) -> tuple[AVReconstructionPlan, AVReconstructionApproval]:
    """A frozen bounded cohort: every segment misses audio, so every segment transforms."""

    kwargs = _plan_kwargs(count=len(payloads))
    receipts = tuple(
        replace(
            receipt,
            output_fingerprint=_fp(payload),
            byte_length=len(payload),
            receipt_fingerprint=None,
        )
        for receipt, payload in zip(kwargs["artifact_receipts"], payloads, strict=True)
    )
    descriptors = tuple(
        replace(
            descriptor,
            artifact_receipt_fingerprint=receipt.fingerprint,
            artifact_output_fingerprint=receipt.output_fingerprint,
            artifact_byte_length=receipt.byte_length,
            stream_count=1,
            audio=None,
        )
        for descriptor, receipt in zip(kwargs["media_descriptors"], receipts, strict=True)
    )
    decisions = tuple(
        replace(decision, reused_receipt_fingerprint=receipt.fingerprint)
        for decision, receipt in zip(kwargs["selective_plan"].decisions, receipts, strict=True)
    )
    selective_plan = replace(
        kwargs["selective_plan"],
        decisions=decisions,
        reusable_receipts=receipts,
        plan_fingerprint=None,
    )
    selective_approval = replace(
        kwargs["selective_approval"],
        plan_fingerprint=selective_plan.fingerprint,
        approval_fingerprint=None,
    )
    plan = build_av_reconstruction_plan(
        **{
            **kwargs,
            "selective_plan": selective_plan,
            "selective_approval": selective_approval,
            "artifact_receipts": receipts,
            "media_descriptors": descriptors,
        }
    )
    approval = approve_av_reconstruction_plan(
        plan,
        approved_at_ms=310,
        expires_at_ms=600,
    )
    return plan, approval


def test_bounded_cohort_peak_staged_copies_rolling_versus_bytes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Stress row: over a frozen 3-segment all-transform cohort, the bytes path holds every
    staged input for the whole run (peak == cohort size) while the rolling assembly keeps at
    most one source-backed staged copy alive at any sampled moment, at identical output."""

    payloads = tuple(f"synthetic-private-segment-{index}".encode("ascii") for index in range(3))
    plan, approval = _executable_cohort_plan(payloads)
    assert all(item.operations != (AVOperation.PASSTHROUGH,) for item in plan.segments)

    def _staged_media_count(root: Path) -> int:
        scratch = root / "scratch"
        if not scratch.is_dir():
            return 0
        return sum(
            1
            for child in scratch.iterdir()
            if child.is_dir()
            for item in child.iterdir()
            if item.suffix == ".media" and item.is_file()
        )

    def _run(
        sub_root: Path,
        entries: tuple[tuple[str, object], ...],
    ) -> tuple[Any, list[int]]:
        sub_root.mkdir(parents=True, exist_ok=True)
        ffmpeg = (sub_root / "ffmpeg.exe").resolve()
        ffprobe = (sub_root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        output_root = sub_root / "outputs"
        output_root.mkdir()
        aggregate = create_output_lease(output_root, suffix=".mp4")
        derived = tuple(
            (segment.segment_id, create_output_lease(output_root, suffix=".mp4"))
            for segment in plan.segments
        )
        invocations: list[MediaProcessInvocation] = []
        samples: list[int] = []

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            del cancellation
            samples.append(_staged_media_count(sub_root))
            invocations.append(invocation)
            if invocation.tool == "ffmpeg":
                for lease in invocation.output_leases:
                    lease.path.write_bytes(b"synthetic encoded output")
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(b"synthetic encoded output"),
                    artifacts=invocation.output_leases,
                )
            ffmpeg_calls = sum(1 for item in invocations if item.tool == "ffmpeg")
            if ffmpeg_calls == 0:
                stdout = _probe_payload(missing_audio=True)
            elif ffmpeg_calls <= len(plan.segments):
                stdout = _probe_payload()
            else:
                stdout = _probe_payload(
                    video_frame_count=90,
                    seconds=3,
                    format_duration="3.000000",
                    video_duration="3.000000",
                    audio_duration="3.000000",
                )
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=stdout,
                exit_code=0,
            )

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(sub_root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )
        result = adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=cast(tuple[tuple[str, Any], ...], entries),
            aggregate_output=aggregate,
            derived_outputs=derived,
        )
        aggregate.release()
        for _, lease in derived:
            lease.release()
        return result, samples

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        baseline, byte_samples = _run(
            root / "bytes",
            tuple(
                (segment.segment_id, payload)
                for segment, payload in zip(plan.segments, payloads, strict=True)
            ),
        )
        sources = tuple(_ReplaySource(payload) for payload in payloads)
        incremental, source_samples = _run(
            root / "src",
            tuple(
                (segment.segment_id, source)
                for segment, source in zip(plan.segments, sources, strict=True)
            ),
        )

    # Identical outputs over the identical cohort: the parity oracle at cohort scale.
    assert incremental.execution_fingerprint == baseline.execution_fingerprint
    # The bytes path really held the complete duplicate staging set at its peak...
    assert max(byte_samples) == len(payloads)
    # ...and the rolling assembly never held more than one source-backed staged copy.
    assert max(source_samples) <= 1
    assert all(source.stream_calls == 2 for source in sources)


class _ChunkedFloodSource:
    """A cooperating but overlong source: declares the right identity, writes 4-byte chunks
    forever, and polls cancellation between chunks. Only the adapter's watchdog stops it."""

    def __init__(self, payload: bytes) -> None:
        self._declared = (len(payload), _fp(payload))
        self.bytes_written = 0

    @property
    def byte_length(self) -> int:
        return self._declared[0]

    @property
    def content_fingerprint(self) -> str:
        return self._declared[1]

    def stream_into(
        self,
        destination: Path,
        *,
        cancellation: Any = None,
    ) -> tuple[int, str]:
        # Unbuffered so every chunk lands on disk where the watchdog's lstat can see it.
        with open(destination, "xb", buffering=0) as handle:
            for _ in range(10_000):
                if cancellation is not None and cancellation.is_cancelled():
                    raise AVTransportError("transport_cancelled")
                handle.write(b"XXXX")
                self.bytes_written += 4
        return self._declared


def test_a_source_that_writes_more_than_declared_is_refused_before_probing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, _ = _prepared_adapter(monkeypatch, root, missing_audio=False)
        # Writes double the declared bytes in one call and reports the declared identity.
        source = _ReplaySource(payload, replay=payload * 2, report_declared=True)

        with pytest.raises(AVMediaAdapterError, match="inspection_stale"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, source),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        assert source.stream_calls == 1
        assert aggregate.released
        assert tuple((root / "scratch").iterdir()) == ()


def test_the_watchdog_stops_a_flooding_source_within_one_chunk(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=False)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, _ = _prepared_adapter(monkeypatch, root, missing_audio=False)
        source = _ChunkedFloodSource(payload)

        with pytest.raises(AVMediaAdapterError, match="inspection_stale"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, source),),
                aggregate_output=aggregate,
                derived_outputs=(),
            )

        # Tripped within one 4-byte chunk of the declared length, not at the 40 KB flood.
        assert source.bytes_written <= len(payload) + 8
        assert aggregate.released
        assert tuple((root / "scratch").iterdir()) == ()


def test_transform_time_restream_failure_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=True)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, derived = _prepared_adapter(monkeypatch, root, missing_audio=True)
        assert derived is not None
        # The verification pass (first stream) succeeds; the transform-time re-stream fails.
        source = _ReplaySource(
            payload,
            error=RuntimeError("foreign source failure"),
            fail_on_call=2,
        )

        with pytest.raises(AVMediaAdapterError, match="inspection_unavailable"):
            adapter.execute_plan(
                plan=plan,
                approval=approval,
                input_payloads=((plan.segments[0].segment_id, source),),
                aggregate_output=aggregate,
                derived_outputs=((plan.segments[0].segment_id, derived),),
            )

        assert source.stream_calls == 2
        assert aggregate.released
        assert derived.released
        assert tuple((root / "scratch").iterdir()) == ()


def test_m26_media_bridge_crops_exact_frame_and_sample_tail_then_releases_only_lease(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_payload = b"synthetic-m26-original-artifact"
    derived_payload = b"synthetic-m26-derived-input"
    original_probe = _probe_payload(
        video_frame_count=362,
        format_duration="15.083333",
        video_duration="15.083333",
        audio_duration="15.000000",
        sample_rate=32_000,
        seconds=15,
        frame_rate=24,
    )
    derived_probe = _probe_payload(
        video_frame_count=360,
        format_duration="15.000000",
        video_duration="15.000000",
        audio_duration="15.000000",
        sample_rate=32_000,
        seconds=15,
        frame_rate=24,
    )
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        invocations: list[MediaProcessInvocation] = []
        probe_calls = 0

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            nonlocal probe_calls
            del cancellation
            invocations.append(invocation)
            if invocation.tool == "ffmpeg":
                invocation.output_leases[0].path.write_bytes(derived_payload)
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(derived_payload),
                    artifacts=invocation.output_leases,
                )
            probe_calls += 1
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=original_probe if probe_calls == 1 else derived_probe,
                exit_code=0,
            )

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )
        source = _ReplaySource(original_payload)
        lease = adapter.derive_m26_input(
            segment_id="segment.m26.crop",
            original_receipt_fingerprint=_fp(b"m26-original-receipt"),
            original_source=source,
            contribution_frames=360,
            contribution_samples=480_000,
        )

        assert lease.original_descriptor.video is not None
        assert lease.original_descriptor.video.decoded_frame_count == 362
        assert lease.original_descriptor.audio is not None
        assert lease.original_descriptor.audio.decoded_sample_count == 480_000
        assert source.stream_calls == 1
        assert len(source.destinations) == 1
        assert not source.destinations[0].exists()
        crop = next(item for item in invocations if item.tool == "ffmpeg")
        arguments = " ".join(crop.argv)
        assert "trim=start_frame=0:end_frame=360" in arguments
        assert "atrim=start_sample=0:end_sample=480000" in arguments
        assert "libx264" in crop.codec_whitelist
        assert "aac" in crop.codec_whitelist
        assert crop.argv[crop.argv.index("-codec_whitelist") + 1] == ",".join(crop.codec_whitelist)
        assert "apad" not in arguments
        assert "tpad" not in arguments
        descriptor = lease.inspect(
            segment_id="segment.m26.crop",
            derived_receipt_fingerprint=_fp(b"m26-derived-receipt"),
        )
        assert descriptor.video is not None
        assert descriptor.video.decoded_frame_count == 360
        assert descriptor.audio is not None
        assert descriptor.audio.decoded_sample_count == 480_000
        assert descriptor.artifact_output_fingerprint == _fp(derived_payload)
        assert not lease._lease.released
        lease.release()
        assert lease._lease.released
        assert tuple((root / "scratch").iterdir()) == ()


def _with_video_transfer(payload: bytes, transfer: str) -> bytes:
    value = json.loads(payload)
    for stream in value["streams"]:
        if stream["codec_type"] == "video":
            stream["color_transfer"] = transfer
    return json.dumps(value, separators=(",", ":")).encode("utf-8")


# The exact pre-conversion crop graph. A BT.709 source must keep it byte for byte, because the
# derived input's receipt and every stored assembly built from it depend on the crop's output.
_BT709_CROP_GRAPH = (
    "[0:v:0]trim=start_frame=0:end_frame=360,setpts=PTS-STARTPTS,format=yuv420p[v];"
    "[0:a:0]atrim=start_sample=0:end_sample=480000,asetpts=PTS-STARTPTS,aresample=32000,"
    "aformat=sample_fmts=fltp:channel_layouts=stereo[a]"
)


@pytest.mark.parametrize(
    ("transfer", "expected_graph"),
    (
        ("bt709", _BT709_CROP_GRAPH),
        (
            "iec61966-2-1",
            "[0:v:0]trim=start_frame=0:end_frame=360,setpts=PTS-STARTPTS,"
            "colorspace=all=bt709,"
            "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709,"
            "format=yuv420p[v];"
            "[0:a:0]atrim=start_sample=0:end_sample=480000,asetpts=PTS-STARTPTS,aresample=32000,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo[a]",
        ),
        ("smpte170m", None),
    ),
)
def test_m26_crop_admits_native_srgb_outputs_by_conversion_only(
    monkeypatch: pytest.MonkeyPatch, transfer: str, expected_graph: str | None
) -> None:
    """Host CreateVideo tags native H3 outputs sRGB; the M26 crop must admit and convert them."""

    original_payload = b"synthetic-m26-native-output"
    derived_payload = b"synthetic-m26-derived-input"
    original_probe = _with_video_transfer(
        _probe_payload(
            video_frame_count=362,
            format_duration="15.083333",
            video_duration="15.083333",
            audio_duration="15.000000",
            sample_rate=32_000,
            seconds=15,
            frame_rate=24,
        ),
        transfer,
    )
    derived_probe = _probe_payload(
        video_frame_count=360,
        format_duration="15.000000",
        video_duration="15.000000",
        audio_duration="15.000000",
        sample_rate=32_000,
        seconds=15,
        frame_rate=24,
    )
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        invocations: list[MediaProcessInvocation] = []
        probe_calls = 0

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            nonlocal probe_calls
            del cancellation
            invocations.append(invocation)
            if invocation.tool == "ffmpeg":
                invocation.output_leases[0].path.write_bytes(derived_payload)
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(derived_payload),
                    artifacts=invocation.output_leases,
                )
            probe_calls += 1
            return ProcessCapture(
                status=ProcessStatus.SUCCEEDED,
                stdout=original_probe if probe_calls == 1 else derived_probe,
                exit_code=0,
            )

        _stub_media_pins(monkeypatch)
        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: 400,
        )

        def derive() -> M26DerivedMediaLease:
            return adapter.derive_m26_input(
                segment_id="segment.m26.native",
                original_receipt_fingerprint=_fp(b"m26-native-receipt"),
                original_source=_ReplaySource(original_payload),
                contribution_frames=360,
                contribution_samples=480_000,
            )

        if expected_graph is None:
            with pytest.raises(AVMediaAdapterError, match="m26_source_contribution_invalid"):
                derive()
            assert all(item.tool != "ffmpeg" for item in invocations)
            return
        lease = derive()
        crop = next(item for item in invocations if item.tool == "ffmpeg")
        assert crop.argv[crop.argv.index("-filter_complex") + 1] == expected_graph
        assert crop.argv[crop.argv.index("-color_trc") + 1] == "bt709"
        assert lease.original_descriptor.video is not None
        assert lease.original_descriptor.video.color_transfer == transfer
        lease.release()


def test_real_native_srgb_output_is_cropped_by_pixel_conversion(tmp_path: Path) -> None:
    """A host-shaped source (sRGB transfer, B-frames) crops to BT.709 with converted pixels."""

    ffmpeg_value = os.environ.get("H3_CONTEXT_AUTHORIZED_FFMPEG_PATH")
    ffprobe_value = os.environ.get("H3_CONTEXT_AUTHORIZED_FFPROBE_PATH")
    if not ffmpeg_value or not ffprobe_value:
        pytest.skip("exact authorized media tool paths were not explicitly supplied")
    ffmpeg = Path(ffmpeg_value).resolve(strict=True)
    ffprobe = Path(ffprobe_value).resolve(strict=True)
    source = tmp_path / "native.mp4"
    subprocess.run(  # noqa: S603 - exact authorized binary, fixed argv.
        [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x808080:s=864x480:r=24:d=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=330:sample_rate=32000:duration=2",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-frames:v",
            "48",
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            # The VUI carries what the host writes: BT.709 primaries and matrix, sRGB transfer.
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
            "-b:a",
            "192k",
            "-ar",
            "32000",
            "-ac",
            "2",
            "-video_track_timescale",
            "12288",
            "-n",
            str(source),
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=True,
        timeout=60,
    )
    payload = source.read_bytes()
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: 1,
    )
    lease = adapter.derive_m26_input(
        segment_id="segment.m26.native.real",
        original_receipt_fingerprint=_fp(b"m26-native-real-receipt"),
        original_source=_ReplaySource(payload),
        contribution_frames=48,
        contribution_samples=64_000,
    )
    try:
        assert lease.original_descriptor.video is not None
        assert lease.original_descriptor.video.color_transfer == "iec61966-2-1"
        descriptor = lease.inspect(
            segment_id="segment.m26.native.real",
            derived_receipt_fingerprint=_fp(b"m26-native-real-derived"),
        )
        assert descriptor.video is not None
        assert descriptor.video.color_transfer == "bt709"
        assert descriptor.video.decoded_frame_count == 48

        def middle_luma(path: Path) -> int:
            frame = subprocess.run(  # noqa: S603 - exact authorized binary, fixed argv.
                [
                    str(ffmpeg),
                    "-v",
                    "error",
                    "-nostdin",
                    "-i",
                    str(path),
                    "-vf",
                    "select=eq(n\\,24)",
                    "-frames:v",
                    "1",
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "gray",
                    "-",
                ],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                check=True,
                timeout=60,
            ).stdout
            return frame[240 * 864 + 432]

        # sRGB mid-grey re-encoded through the BT.709 curve is darker by about ten luma codes;
        # an unchanged value would mean the crop relabelled the transfer instead of converting.
        assert middle_luma(source) - middle_luma(lease._lease.path) >= 4
    finally:
        lease.release()


def test_real_legacy_normalize_keeps_a_wide_source_display_aspect(tmp_path: Path) -> None:
    """A 16:9 source normalized to the square legacy target displays undistorted (D-01)."""

    ffmpeg, ffprobe = _qualified_binary_paths_from_environment()
    source = tmp_path / "wide.mp4"
    subprocess.run(  # noqa: S603 - exact qualified binary, fixed argv.
        [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=864x480:r=30:d=1,drawbox=x=332:y=140:w=200:h=200:color=white:t=fill",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo:d=1",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-frames:v",
            "30",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-preset",
            "medium",
            "-crf",
            "18",
            "-x264-params",
            "colorprim=bt709:transfer=bt709:colormatrix=bt709:range=limited",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
            "-metadata",
            "encoder=",
            "-color_range",
            "tv",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-video_track_timescale",
            "90000",
            "-movflags",
            "+faststart",
            "-threads",
            "1",
            "-n",
            str(source),
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=True,
        timeout=30,
    )
    payload = source.read_bytes()
    now_ms = [250]
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: now_ms[0],
    )
    kwargs = _plan_kwargs(count=1)
    receipt = replace(
        kwargs["artifact_receipts"][0],
        output_fingerprint=_fp(payload),
        byte_length=len(payload),
        receipt_fingerprint=None,
    )
    assert receipt.output_fingerprint is not None
    descriptor = adapter.inspect_payload(
        segment_id=receipt.segment_id,
        artifact_receipt_fingerprint=receipt.fingerprint,
        artifact_output_fingerprint=receipt.output_fingerprint,
        payload=payload,
    )
    plan, approval = _plan_from_inspected_descriptor(receipt=receipt, descriptor=descriptor)
    assert plan.segments[0].operations == (AVOperation.NORMALIZE_VIDEO,)
    output_root = tmp_path / "outputs"
    output_root.mkdir()
    aggregate = create_output_lease(output_root, suffix=".mp4")
    derived = create_output_lease(output_root, suffix=".mp4")
    now_ms[0] = 400
    adapter.execute_plan(
        plan=plan,
        approval=approval,
        input_payloads=((receipt.segment_id, payload),),
        aggregate_output=aggregate,
        derived_outputs=((receipt.segment_id, derived),),
    )
    try:
        streams = json.loads(
            subprocess.run(  # noqa: S603 - exact qualified binary, fixed argv.
                [
                    str(ffprobe),
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=width,height,sample_aspect_ratio",
                    "-of",
                    "json",
                    str(aggregate.path),
                ],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                check=True,
                timeout=30,
            ).stdout
        )["streams"][0]
        assert (streams["width"], streams["height"]) == (512, 512)
        assert streams["sample_aspect_ratio"] == "1:1"
        frame = subprocess.run(  # noqa: S603 - exact qualified binary, fixed argv.
            [
                str(ffmpeg),
                "-v",
                "error",
                "-nostdin",
                "-i",
                str(aggregate.path),
                "-vf",
                "select=eq(n\\,15)",
                "-frames:v",
                "1",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "gray",
                "-",
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
            timeout=30,
        ).stdout
        bright = [index for index, value in enumerate(frame) if value > 128]
        columns = {index % 512 for index in bright}
        rows = {index // 512 for index in bright}
        # The drawn square must stay square on a square-pixel output; the old stretch made it
        # 118 x 213 (display aspect 0.56).
        assert abs(len(columns) / len(rows) - 1.0) <= 0.05
    finally:
        aggregate.release()
        derived.release()


#: Filters the legacy graphs use beyond the capability's declarative ``filters`` member. The
#: capability fingerprint is bound into stored receipts, so these additions are pinned here
#: instead of moving it: ``pad`` and ``setsar`` keep the display aspect when normalizing to the
#: square target; ``colorspace`` and ``setparams`` convert an sRGB-tagged source in the crop.
LEGACY_GRAPH_FILTER_ADDITIONS = frozenset({"pad", "setsar", "colorspace", "setparams"})


def _graph_filters(invocation: MediaProcessInvocation) -> set[str]:
    graph = invocation.argv[invocation.argv.index("-filter_complex") + 1]
    names: set[str] = set()
    for chain in graph.split(";"):
        for item in chain.split(","):
            bare = re.sub(r"(\[[^\]]*\])+$", "", re.sub(r"^(\[[^\]]*\])+", "", item.strip()))
            names.add(bare.split("=", 1)[0])
    return names


def test_native_graphs_use_only_declared_filters_and_legacy_additions_are_pinned(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter, _invocations = _adapter(tmp_path, monkeypatch, probe_payload=b"{}")
    outputs = tmp_path / "outputs"
    outputs.mkdir()
    lease = create_output_lease(outputs, suffix=".mp4")
    inputs = (tmp_path / "a.mp4", tmp_path / "b.mp4")
    declared = set(qualified_ffmpeg_capability().filters)
    try:
        native = adapter._aggregate_invocation(
            inputs,
            lease,
            1 << 20,
            expected_frames=96,
            expected_samples=128_000,
            segment_frames=(48, 48),
            segment_samples=(64_000, 64_000),
            target_profile=native_av_target_profile(864, 480),
        )
        # The native path encodes only this aggregate; every filter it uses is declared.
        assert _graph_filters(native) <= declared
        legacy_aggregate = adapter._aggregate_invocation(
            inputs,
            lease,
            1 << 20,
            expected_frames=60,
            expected_samples=96_000,
            segment_frames=(30, 30),
            segment_samples=(48_000, 48_000),
        )
        assert _graph_filters(legacy_aggregate) <= declared
        plan, _approval = _executable_operation_plan(
            b"synthetic-private-segment", operation=AVOperation.NORMALIZE_VIDEO
        )
        normalize = adapter._transform_invocation(plan.segments[0], inputs[0], lease, None, 1 << 20)
        crops = [
            adapter._m26_crop_invocation(
                inputs[0],
                lease,
                contribution_frames=48,
                contribution_samples=64_000,
                convert_srgb=convert,
            )
            for convert in (False, True)
        ]
        legacy_graphs = [_graph_filters(item) for item in (normalize, *crops)]
        assert all(item <= declared | LEGACY_GRAPH_FILTER_ADDITIONS for item in legacy_graphs)
        # Each pinned addition is still in use; drop it from the table when its graph drops it.
        assert set().union(*legacy_graphs) - declared == LEGACY_GRAPH_FILTER_ADDITIONS
    finally:
        lease.release()


def _input_guards(argv: tuple[str, ...]) -> list[dict[str, str]]:
    """For each input, the whitelists given since the previous one.

    FFmpeg applies each of these options to the next input only, so a whitelist given once
    leaves every later input unrestricted.
    """

    guards: list[dict[str, str]] = []
    pending: dict[str, str] = {}
    for index, value in enumerate(argv):
        if value in ("-protocol_whitelist", "-format_whitelist", "-codec_whitelist"):
            pending[value] = argv[index + 1]
        elif value == "-i":
            guards.append(pending)
            pending = {}
    return guards


def test_every_input_of_the_join_command_carries_its_whitelists(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter, _invocations = _adapter(tmp_path, monkeypatch, probe_payload=b"{}")
    outputs = tmp_path / "outputs"
    outputs.mkdir()
    lease = create_output_lease(outputs, suffix=".mp4")
    try:
        invocation = adapter._aggregate_invocation(
            tuple(tmp_path / f"{index}.media" for index in range(3)),
            lease,
            1 << 20,
            expected_frames=144,
            expected_samples=192_000,
            segment_frames=(48, 48, 48),
            segment_samples=(64_000, 64_000, 64_000),
            target_profile=native_av_target_profile(864, 480),
        )
    finally:
        lease.release()

    assert (
        _input_guards(invocation.argv)
        == [
            {
                "-protocol_whitelist": "file",
                "-format_whitelist": "mov",
                "-codec_whitelist": "h264,aac",
            }
        ]
        * 3
    )


def test_both_inputs_of_the_silence_transform_carry_its_whitelists(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter, _invocations = _adapter(tmp_path, monkeypatch, probe_payload=b"{}")
    outputs = tmp_path / "outputs"
    outputs.mkdir()
    lease = create_output_lease(outputs, suffix=".mp4")
    plan, _approval = _executable_plan(b"synthetic-private-segment", missing_audio=True)
    try:
        invocation = adapter._transform_invocation(
            plan.segments[0], tmp_path / "a.media", lease, tmp_path / "silence.wav", 1 << 20
        )
    finally:
        lease.release()

    capability = qualified_ffmpeg_capability()
    expected = {
        "-protocol_whitelist": "file",
        "-format_whitelist": ",".join(capability.demuxers),
        "-codec_whitelist": ",".join((*capability.video_decoders, *capability.audio_decoders)),
    }
    assert _input_guards(invocation.argv) == [expected, expected]


#: A native target whose height the probe fixture reports.
_NATIVE_JOIN_TARGET = native_av_target_profile(864, 512)


class _NativeJoin:
    """A two-segment native plan over a scripted runner; each segment is one second.

    A failed copy releases its output leases, as ``SubprocessMediaRunner`` does.
    """

    def __init__(
        self,
        monkeypatch: pytest.MonkeyPatch,
        root: Path,
        *,
        parameter_sets: tuple[bytes, bytes] = (PARAMETER_SETS, PARAMETER_SETS),
        movies: bool = True,
        copy_status: ProcessStatus = ProcessStatus.SUCCEEDED,
        copy_seconds: int = 2,
    ) -> None:
        _stub_media_pins(monkeypatch)
        ffmpeg = (root / "ffmpeg.exe").resolve()
        ffprobe = (root / "ffprobe.exe").resolve()
        ffmpeg.write_bytes(b"synthetic ffmpeg")
        ffprobe.write_bytes(b"synthetic ffprobe")
        self.ffmpeg_runs: list[str] = []
        self.launches = 0
        self.lists: list[str] = []
        self.invocations: list[MediaProcessInvocation] = []
        written: dict[str, str] = {}

        def fake_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            del cancellation
            self.launches += 1
            if invocation.tool == "ffmpeg":
                kind = "copy" if "-safe" in invocation.argv else "encode"
                self.ffmpeg_runs.append(kind)
                self.invocations.append(invocation)
                if kind == "copy":
                    listing = invocation.argv[invocation.argv.index("-safe") + 3]
                    self.lists.append(Path(listing).read_text(encoding="ascii"))
                    if copy_status is not ProcessStatus.SUCCEEDED:
                        for lease in invocation.output_leases:
                            lease.release()
                        return ProcessCapture(status=copy_status, exit_code=1)
                for lease in invocation.output_leases:
                    lease.path.write_bytes(f"{kind} film".encode())
                    written[str(lease.path)] = kind
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED, exit_code=0, artifacts=invocation.output_leases
                )
            kind = next((written[item] for item in invocation.argv if item in written), "segment")
            seconds = {"segment": 1, "copy": copy_seconds, "encode": 2}[kind]
            duration = f"{seconds}.000000"
            payload = _probe_payload(
                width=864,
                sample_rate=32_000,
                frame_rate=24,
                seconds=seconds,
                video_frame_count=24 * seconds,
                format_duration=duration,
                video_duration=duration,
                audio_duration=duration,
            )
            return ProcessCapture(status=ProcessStatus.SUCCEEDED, stdout=payload, exit_code=0)

        monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
        now = [250]
        self.adapter = QualifiedAVMediaAdapter(
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            scratch_root=(root / "scratch").resolve(),
            clock_ms=lambda: now[0],
        )
        self.payloads = tuple(
            FTYP + _box(b"mdat", bytes([index])) + _movie(_track(parameter_sets=value))
            if movies
            else f"synthetic-private-segment-{index}".encode()
            for index, value in enumerate(parameter_sets)
        )
        self.plan, self.approval = self._plan()
        self.launches = 0
        now[0] = 400
        self.output_root = root / "outputs"
        self.output_root.mkdir()
        self.output = create_output_lease(self.output_root, suffix=".mp4")

    def _plan(self) -> tuple[AVReconstructionPlan, AVReconstructionApproval]:
        derived = tuple(_fp(f"derived-{index}".encode()) for index in range(2))
        descriptors = tuple(
            self.adapter.inspect_payload(
                segment_id=f"segment.native.{index}",
                artifact_receipt_fingerprint=receipt,
                artifact_output_fingerprint=_fp(payload),
                payload=payload,
            )
            for index, (receipt, payload) in enumerate(zip(derived, self.payloads, strict=True))
        )
        return build_native_plan(descriptors, derived, _NATIVE_JOIN_TARGET)

    def execute(
        self,
        *,
        sources: tuple[object, ...] | None = None,
        cancellation: _MutableCancellation | None = None,
    ) -> None:
        self.adapter.execute_plan(
            plan=self.plan,
            approval=self.approval,
            input_payloads=tuple(
                (segment.segment_id, cast(Any, source))
                for segment, source in zip(
                    self.plan.segments, self.payloads if sources is None else sources, strict=True
                )
            ),
            aggregate_output=self.output,
            derived_outputs=(),
            cancellation=cancellation,
        )

    def leftovers(self) -> list[str]:
        """Lease directories besides the caller's output."""

        kept = self.output.directory.name
        return sorted(item.name for item in self.output_root.iterdir() if item.name != kept) + [
            item.name for item in (self.output_root.parent / "scratch").iterdir()
        ]


def _join_log(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [item.getMessage() for item in caplog.records if item.name == media_module.__name__]


def test_a_native_film_copies_its_pictures_once_and_logs_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    case = _NativeJoin(monkeypatch, tmp_path)

    case.execute()

    assert case.ffmpeg_runs == ["copy"]
    assert case.output.path.read_bytes() == b"copy film"
    copy = case.invocations[0]
    assert copy.format_whitelist == ("concat", "mov")
    assert copy.codec_whitelist == ("h264", "aac")
    assert copy.output_leases[0] is not case.output
    assert case.lists[0].count("file ../h3-media-") == 2
    assert case.lists[0].count("duration 1.000000\n") == 2
    assert _join_log(caplog) == []
    assert case.leftovers() == []
    case.output.release()


@pytest.mark.parametrize(
    ("failure", "reason"),
    (("command", "copy_failed"), ("output", "copy_refused"), ("move", "copy_not_moved")),
)
def test_a_copy_that_fails_is_followed_by_one_encode(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    failure: str,
    reason: str,
) -> None:
    case = _NativeJoin(
        monkeypatch,
        tmp_path,
        copy_status=ProcessStatus.FAILED if failure == "command" else ProcessStatus.SUCCEEDED,
        copy_seconds=1 if failure == "output" else 2,
    )
    if failure == "move":

        def refused_move(*_args: object, **_kwargs: object) -> None:
            raise MediaProcessError("synthetic refused move")

        monkeypatch.setattr(OwnedOutputLease, "adopt_artifact", refused_move)

    case.execute()

    assert case.ffmpeg_runs == ["copy", "encode"]
    assert case.output.path.read_bytes() == b"encode film"
    (message,) = _join_log(caplog)
    assert reason in message and reason in FILM_COPY_REFUSALS
    assert str(tmp_path) not in message and "h3-media-" not in message
    assert case.leftovers() == []
    case.output.release()


@pytest.mark.parametrize(
    ("movies", "parameter_sets", "reason"),
    (
        (True, (PARAMETER_SETS, PARAMETER_SETS + b"\x00"), "parameter_sets_differ"),
        (False, (PARAMETER_SETS, PARAMETER_SETS), "parameter_sets_unreadable"),
    ),
)
def test_segments_that_cannot_share_a_track_are_encoded_without_trying_the_copy(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    movies: bool,
    parameter_sets: tuple[bytes, bytes],
    reason: str,
) -> None:
    case = _NativeJoin(monkeypatch, tmp_path, movies=movies, parameter_sets=parameter_sets)

    case.execute()

    assert case.ffmpeg_runs == ["encode"]
    assert reason in _join_log(caplog)[0]
    assert case.leftovers() == []
    case.output.release()


@pytest.mark.skipif(os.name != "nt", reason="Windows sharing semantics")
def test_a_copy_that_another_program_holds_open_is_followed_by_one_encode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    case = _NativeJoin(monkeypatch, tmp_path)
    held: list[BinaryIO] = []
    accepted = media_module._assert_exact_output
    build_encode = QualifiedAVMediaAdapter._aggregate_invocation

    def hold_after_accepting(*args: Any, **kwargs: Any) -> None:
        accepted(*args, **kwargs)
        if not held:
            # On Windows this handle allows neither renaming nor deleting the file.
            held.append(case.invocations[0].output_leases[0].path.open("rb"))

    def let_go_then_build(adapter: QualifiedAVMediaAdapter, *args: Any, **kwargs: Any) -> Any:
        held[0].close()
        return build_encode(adapter, *args, **kwargs)

    monkeypatch.setattr(media_module, "_assert_exact_output", hold_after_accepting)
    monkeypatch.setattr(QualifiedAVMediaAdapter, "_aggregate_invocation", let_go_then_build)

    case.execute()

    assert case.ffmpeg_runs == ["copy", "encode"]
    assert case.output.path.read_bytes() == b"encode film"
    (message,) = _join_log(caplog)
    assert "copy_not_moved" in message
    assert case.leftovers() == []
    case.output.release()


@pytest.mark.parametrize("change", ("same-length", "longer"))
def test_a_list_that_changed_after_it_was_written_is_never_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    change: str,
) -> None:
    case = _NativeJoin(monkeypatch, tmp_path)
    from comfyui_h3_context.adapters.segment_artifact_store import _write_new_file as write

    def write_then_change(path: Path, payload: bytes) -> None:
        write(path, payload)
        if path.suffix == ".ffconcat":
            changed = payload.replace(b"duration 1.000000", b"duration 9.000000", 1)
            path.write_bytes(changed if change == "same-length" else payload + b"file x\n")

    monkeypatch.setattr(media_module, "_write_new_file", write_then_change)

    case.execute()

    assert case.ffmpeg_runs == ["encode"]
    (message,) = _join_log(caplog)
    assert "copy_failed" in message
    assert case.leftovers() == []
    case.output.release()


@pytest.mark.parametrize("moment", ("during-the-copy", "after-its-probe"))
def test_a_cancelled_copy_ends_cancelled_and_never_falls_back(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    moment: str,
) -> None:
    cancellation = _MutableCancellation()
    case = _NativeJoin(
        monkeypatch,
        tmp_path,
        copy_status=(
            ProcessStatus.CANCELLED if moment == "during-the-copy" else ProcessStatus.SUCCEEDED
        ),
    )
    if moment == "after-its-probe":
        accepted = media_module._assert_exact_output

        def cancel_after_accepting(*args: Any, **kwargs: Any) -> None:
            accepted(*args, **kwargs)
            cancellation.cancelled = True

        monkeypatch.setattr(media_module, "_assert_exact_output", cancel_after_accepting)
    moves: list[OwnedOutputLease] = []
    adopt = OwnedOutputLease.adopt_artifact

    def recording(
        lease: OwnedOutputLease, source: OwnedOutputLease, *, expected_bytes: int
    ) -> None:
        moves.append(source)
        adopt(lease, source, expected_bytes=expected_bytes)

    monkeypatch.setattr(OwnedOutputLease, "adopt_artifact", recording)

    with pytest.raises(AVMediaAdapterError, match="cancelled"):
        case.execute(cancellation=cancellation)

    assert case.ffmpeg_runs == ["copy"]
    # A later cancellation point ends the run the same way, so only this shows that the check
    # stands before the move: a cancelled film must never reach the final output.
    assert moves == []
    assert _join_log(caplog) == []
    assert case.output.released
    assert list(case.output_root.iterdir()) == []


def test_the_budget_of_a_native_plan_counts_the_copy_and_the_encode_that_may_follow(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from comfyui_h3_context.core.av_reconstruction import execution_budget_ms

    # The worst successful run: the copy is refused after its probe, then the encode runs.
    case = _NativeJoin(monkeypatch, tmp_path, copy_seconds=1)
    sources = tuple(_ReplaySource(payload) for payload in case.payloads)

    case.execute(sources=sources)

    steps = case.launches + sum(source.stream_calls for source in sources)
    assert steps == 8
    assert execution_budget_ms(case.plan) == steps * qualified_av_limits().process_timeout_ms
    case.output.release()


def test_join_commands_build_at_the_sizes_they_promise(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The copy takes 64 inputs. Today's join keeps its whole graph in one argument, so it builds
    # up to 35 segments; a longer video has at most 15.
    adapter, _invocations = _adapter(tmp_path, monkeypatch, probe_payload=b"{}")
    outputs = tmp_path / "outputs"
    outputs.mkdir()
    lease = create_output_lease(outputs, suffix=".mp4")
    # Every input path is 200 characters, as the assertion below demands: the anchor
    # is one character on POSIX and three on Windows, so the folder name makes up the difference.
    directory = Path(tmp_path.anchor) / ("d" * (183 - len(tmp_path.anchor)))
    paths = tuple(directory / f"segment-{index:02}.media" for index in range(64))
    target = native_av_target_profile(864, 480)
    try:
        copy = adapter._film_copy_invocation(
            paths,
            directory / "list.ffconcat",
            lease,
            1 << 30,
            segment_samples=(480_000,) * 64,
            target=target,
        )
        encode = adapter._aggregate_invocation(
            paths[:35],
            lease,
            1 << 30,
            expected_frames=120 * 35,
            expected_samples=160_000 * 35,
            segment_frames=(120,) * 35,
            segment_samples=(160_000,) * 35,
            target_profile=target,
        )
        direct = SimpleNamespace(
            segment_ids=("segment",) * 35,
            crossfade_count=0,
            total_output_frames=30 * 35,
            total_output_samples=48_000 * 35,
            segment_emitted_frames=(30,) * 35,
            segment_emitted_samples=(48_000,) * 35,
        )
        seam = adapter._seam_aggregate_invocation(
            paths[:35], lease, 1 << 30, seam_plan=cast(Any, direct)
        )
    finally:
        lease.release()

    assert len(str(paths[0])) >= 200
    assert copy.argv.count("-i") == 65 and encode.argv.count("-i") == seam.argv.count("-i") == 35
    for invocation in (copy, encode, seam):
        assert len(subprocess.list2cmdline(invocation.argv)) < 32_767


def _all_transform_plan(count: int) -> AVReconstructionPlan:
    """A plan of ``count`` segments that each need a video transform (24 fps into 30 fps)."""

    kwargs = _plan_kwargs(count=count)
    kwargs["media_descriptors"] = tuple(
        replace(
            item,
            video=replace(item.video, frame_rate=AVRational(24, 1), decoded_frame_count=24),
        )
        for item in kwargs["media_descriptors"]
    )
    return build_av_reconstruction_plan(**kwargs)


@pytest.mark.parametrize("missing_audio", (False, True))
def test_execution_budget_counts_every_bounded_step_of_execute_plan(
    monkeypatch: pytest.MonkeyPatch,
    missing_audio: bool,
) -> None:
    from comfyui_h3_context.core.av_reconstruction import execution_budget_ms

    # The transaction horizon is the budget; a step the budget does not count could let a valid
    # execution outlive it and fail at commit again. Every runner launch and every source stream
    # has its own qualified timeout, so the budget must count both, exactly.
    payload = b"synthetic-private-segment"
    plan, approval = _executable_plan(payload, missing_audio=missing_audio)
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, derived = _prepared_adapter(
            monkeypatch, root, missing_audio=missing_audio
        )
        fake_run = SubprocessMediaRunner.run
        launches: list[str] = []

        def counting_run(
            self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            launches.append(invocation.tool)
            return fake_run(self, invocation, cancellation)  # type: ignore[arg-type]

        monkeypatch.setattr(SubprocessMediaRunner, "run", counting_run)
        source = _ReplaySource(payload)
        adapter.execute_plan(
            plan=plan,
            approval=approval,
            input_payloads=((plan.segments[0].segment_id, source),),
            aggregate_output=aggregate,
            derived_outputs=(() if derived is None else ((plan.segments[0].segment_id, derived),)),
        )

        steps = len(launches) + source.stream_calls
        assert steps == (7 if missing_audio else 4)
        assert execution_budget_ms(plan) == steps * qualified_av_limits().process_timeout_ms
        aggregate.release()
        if derived is not None:
            derived.release()


@pytest.mark.parametrize(
    ("count", "transformed", "steps"),
    ((1, False, 4), (5, False, 12), (15, False, 32), (1, True, 7), (5, True, 27), (15, True, 77)),
)
def test_execution_budget_follows_the_step_count(count: int, transformed: bool, steps: int) -> None:
    from comfyui_h3_context.core.av_reconstruction import execution_budget_ms

    plan = (
        _all_transform_plan(count)
        if transformed
        else build_av_reconstruction_plan(**_plan_kwargs(count=count))
    )
    assert all(
        (item.operations != (AVOperation.PASSTHROUGH,)) is transformed for item in plan.segments
    )
    assert execution_budget_ms(plan) == steps * qualified_av_limits().process_timeout_ms


def test_execution_budget_reads_the_qualified_timeout_not_the_plan_limits() -> None:
    from comfyui_h3_context.core.av_reconstruction import execution_budget_ms

    # Every deadline execute_plan waits on reads qualified_av_limits(); a plan whose own limits
    # carry a lower timeout must not shrink the horizon below those deadlines.
    plan = _all_transform_plan(5)
    expected = execution_budget_ms(plan)
    object.__setattr__(plan, "limits", replace(plan.limits, process_timeout_ms=1_000))
    assert plan.limits.process_timeout_ms == 1_000
    assert execution_budget_ms(plan) == expected == 27 * 600_000


@pytest.mark.parametrize(
    ("count", "transformed"),
    ((2, False), (5, False), (15, False), (2, True), (5, True), (15, True)),
)
def test_seamed_route_runs_no_more_steps_than_the_execution_budget(
    monkeypatch: pytest.MonkeyPatch,
    count: int,
    transformed: bool,
) -> None:
    from test_av_seam_pipeline import _plan_from_inspected

    from comfyui_h3_context.core.av_reconstruction import execution_budget_ms
    from comfyui_h3_context.core.av_seam_policy import (
        AVSeamOperation,
        AVSeamSpec,
        approve_av_seam_plan,
        build_av_seam_plan,
    )

    # The seamed route opens its transaction with the base plan's budget, so its real steps must
    # stay within it: per segment a stage stream and its probe, per transformed segment the
    # transform and its probe (no rolling re-stream), then the seam aggregate and its probe.
    payloads = tuple(f"synthetic-private-segment-{index}".encode() for index in range(count))
    kwargs = _plan_kwargs(count=count)
    receipts = tuple(
        replace(
            receipt,
            output_fingerprint=_fp(payload),
            byte_length=len(payload),
            receipt_fingerprint=None,
        )
        for receipt, payload in zip(kwargs["artifact_receipts"], payloads, strict=True)
    )
    descriptors = tuple(
        replace(
            descriptor,
            artifact_receipt_fingerprint=receipt.fingerprint,
            artifact_output_fingerprint=receipt.output_fingerprint,
            artifact_byte_length=receipt.byte_length,
            video=(
                replace(descriptor.video, frame_rate=AVRational(24, 1), decoded_frame_count=24)
                if transformed
                else descriptor.video
            ),
        )
        for descriptor, receipt in zip(kwargs["media_descriptors"], receipts, strict=True)
    )
    plan, approval = _plan_from_inspected(receipts, descriptors)
    assert all(
        (item.operations != (AVOperation.PASSTHROUGH,)) is transformed for item in plan.segments
    )
    seam_plan = build_av_seam_plan(
        base_plan=plan,
        base_approval=approval,
        seam_specs=tuple(
            AVSeamSpec(operation=AVSeamOperation.DIRECT_JOIN) for _ in range(count - 1)
        ),
        planned_at_ms=320,
    )
    seam_approval = approve_av_seam_plan(
        seam_plan, base_approval=approval, approved_at_ms=330, expires_at_ms=600
    )
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        adapter, aggregate, _derived = _prepared_adapter(monkeypatch, root, missing_audio=False)
        written: set[str] = set()
        launches: list[str] = []

        def counting_run(
            _self: SubprocessMediaRunner,
            invocation: MediaProcessInvocation,
            cancellation: object = None,
        ) -> ProcessCapture:
            del cancellation
            launches.append(invocation.tool)
            if invocation.tool == "ffmpeg":
                for lease in invocation.output_leases:
                    lease.path.write_bytes(b"synthetic encoded output")
                    written.add(str(lease.path))
                return ProcessCapture(
                    status=ProcessStatus.SUCCEEDED,
                    exit_code=0,
                    owned_output_bytes=len(b"synthetic encoded output"),
                    artifacts=invocation.output_leases,
                )
            probed = " ".join(invocation.argv)
            if str(aggregate.path) in probed:
                seconds = seam_plan.total_output_frames // 30
                duration = f"{seconds}.000000"
                payload = _probe_payload(
                    seconds=seconds,
                    video_frame_count=seam_plan.total_output_frames,
                    format_duration=duration,
                    video_duration=duration,
                    audio_duration=duration,
                )
            elif transformed and not any(path in probed for path in written):
                payload = _probe_payload(frame_rate=24, video_frame_count=24)
            else:
                payload = _probe_payload()
            return ProcessCapture(status=ProcessStatus.SUCCEEDED, stdout=payload, exit_code=0)

        monkeypatch.setattr(SubprocessMediaRunner, "run", counting_run)
        sources = tuple(_ReplaySource(payload) for payload in payloads)
        adapter.execute_seam_plan(
            plan=plan,
            approval=approval,
            seam_plan=seam_plan,
            seam_approval=seam_approval,
            input_payloads=tuple(
                (segment.segment_id, source)
                for segment, source in zip(plan.segments, sources, strict=True)
            ),
            aggregate_output=aggregate,
        )
        steps = len(launches) + sum(source.stream_calls for source in sources)
        transforms = count if transformed else 0
        assert steps == 2 * count + 2 * transforms + 2
        assert steps * qualified_av_limits().process_timeout_ms <= execution_budget_ms(plan)
        aggregate.release()


# A film's copy of its pictures lies in the store's transaction folder. Where another program holds
# that file, the store must still clean the folder up, or it closes itself for every later film.
def _films_in_a_store(
    case: _NativeJoin, root: Path
) -> tuple[PrivateAVReconstructionStore, Callable[[str], AVReconstructionReceipt]]:
    store = PrivateAVReconstructionStore(
        root / "store",
        policy=AVStorePolicy(
            max_member_bytes=1024 * 1024,
            max_total_bytes=4 * 1024 * 1024,
            max_transactions=3,
            max_members_per_transaction=65,
            max_recovery_entries=256,
            max_concurrent_writes=1,
            transaction_ttl_ms=86_400_000,
        ),
        clock_ms=lambda: 400,
    )

    def film(transaction_id: str) -> AVReconstructionReceipt:
        return execute_av_reconstruction(
            store=store,
            adapter=case.adapter,
            transaction_id=transaction_id,
            plan=case.plan,
            approval=case.approval,
            input_payloads=tuple(
                (segment.segment_id, payload)
                for segment, payload in zip(case.plan.segments, case.payloads, strict=True)
            ),
            clock_ms=lambda: 400,
        )

    return store, film


def _hold_the_copy(monkeypatch: pytest.MonkeyPatch, *, releases: int) -> list[int]:
    """Refuse the move of the copy, and its first ``releases`` releases."""

    release = OwnedOutputLease.release
    refused: list[int] = []

    def refused_move(*_args: object, **_kwargs: object) -> None:
        raise MediaProcessError("synthetic refused move")

    def held(lease: OwnedOutputLease) -> None:
        in_the_store = lease.root.parent.name == "staging"
        if in_the_store and lease.path.name == "artifact.mp4" and len(refused) < releases:
            refused.append(1)
            raise MediaProcessError("synthetic held staging file")
        release(lease)

    monkeypatch.setattr(OwnedOutputLease, "adopt_artifact", refused_move)
    monkeypatch.setattr(OwnedOutputLease, "release", held)
    return refused


def test_a_copy_held_once_leaves_the_film_and_the_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    case = _NativeJoin(monkeypatch, tmp_path)
    store, film = _films_in_a_store(case, tmp_path)
    refused = _hold_the_copy(monkeypatch, releases=1)

    receipt = film("transaction.film.1")

    assert refused == [1]
    assert case.ffmpeg_runs == ["copy", "encode"]
    assert store.inspect(receipt).status is AVStoreInspectionStatus.COMPLETE
    film("transaction.film.2")
    case.output.release()


def test_a_copy_held_until_the_film_ends_fails_that_film_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    case = _NativeJoin(monkeypatch, tmp_path)
    _store, film = _films_in_a_store(case, tmp_path)
    refused = _hold_the_copy(monkeypatch, releases=2)

    # The join cannot delete its copy, so this film fails.
    with pytest.raises(AVMediaAdapterError, match="cleanup_failed"):
        film("transaction.film.1")

    assert refused == [1, 1]
    # The holder has let go by the time the store cleans up, so the next film is made.
    film("transaction.film.2")
    case.output.release()
