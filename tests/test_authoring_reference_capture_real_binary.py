"""The editor offers every readable reference video, proved with the real pinned FFmpeg.

`test_authoring_reference_capture_path.py` drives the same chain with a stand-in ffprobe. This file
repeats the classes with the real pair: it makes each clip with the real FFmpeg, then runs the real
capture and its default duration probe, the real seed and workspace, and `initialize`, with the
real converter and a real conversion job for the converting classes. The classes are synthetic
colour bars and tones, never anyone's footage. Without the authorized pair variables every row
skips; with them, a clip that cannot be made fails the row, so a run with the pair set must end
with no skip.
"""

from __future__ import annotations

import contextlib
import os
import shutil
import subprocess
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from test_authoring_reference_capture_path import _capture, _convert, _workspace
from test_authoring_reference_video_conversion import _source
from test_m25_authoring_initialization import initialize

from comfyui_h3_context.adapters import comfyui_authoring_media_preview as media_preview
from comfyui_h3_context.adapters import comfyui_authoring_workspace as authoring_workspace
from comfyui_h3_context.adapters import comfyui_media_runtime
from comfyui_h3_context.adapters.authoring_video_facts import probe_authoring_video_facts
from comfyui_h3_context.adapters.av_reconstruction_media import QualifiedAVMediaAdapter

VIDEO: dict[str, list[str]] = {
    "h264": ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast"],
    "h264_10bit": ["-c:v", "libx264", "-pix_fmt", "yuv420p10le", "-preset", "ultrafast"],
    "vp9": [
        "-c:v",
        "libvpx-vp9",
        "-pix_fmt",
        "yuv420p",
        "-b:v",
        "0",
        "-crf",
        "45",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
    ],
    "hevc": [
        "-c:v",
        "libx265",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "ultrafast",
        "-x265-params",
        "log-level=error",
    ],
    "av1": [
        "-c:v",
        "libaom-av1",
        "-pix_fmt",
        "yuv420p",
        "-b:v",
        "0",
        "-crf",
        "50",
        "-cpu-used",
        "8",
    ],
    "av1_svt": ["-c:v", "libsvtav1", "-pix_fmt", "yuv420p", "-crf", "50", "-preset", "12"],
}
AUDIO: dict[str, list[str]] = {
    "aac": ["-c:a", "aac", "-ac", "2"],
    "opus": ["-c:a", "libopus", "-ac", "2"],
}


@dataclass(frozen=True)
class Clip:
    id: str
    name: str
    #: "inbound" ends at 200 or, for an untagged clip, at one conversion; "convert" must convert;
    #: "refused" is shown at selection with `code`.
    outcome: str
    width: int = 320
    height: int = 240
    rate: str = "24"
    seconds: str = "2"
    video: str = "h264"
    audio: str | None = "aac"
    extra: tuple[str, ...] = ()
    kind: str = "plain"
    code: str | None = None
    milliseconds: int | None = None


#: The colour tags a phone writes into an HD file.
_BT709_TAGS = (
    *("-color_range", "tv", "-colorspace", "bt709"),
    *("-color_primaries", "bt709", "-color_trc", "bt709"),
)

CLIPS = (
    Clip("control", "ctl.mp4", "inbound", 1920, 1080, milliseconds=2000),
    Clip(
        "no-audio-30fps", "na.mp4", "inbound", 640, 360, "30", "1.5", audio=None, milliseconds=1500
    ),
    Clip("mov", "a.mov", "inbound", milliseconds=2000),
    Clip("uhd", "uhd.mp4", "convert", 3840, 2160, seconds="1", milliseconds=1000),
    Clip("wide", "wide.mp4", "convert", 2050, 1024, seconds="1", milliseconds=1000),
    Clip("ntsc", "ntsc.mp4", "convert", 640, 360, "30000/1001", milliseconds=2002),
    Clip("ten-bit", "deep.mp4", "convert", video="h264_10bit", milliseconds=2000),
    Clip("second-audio", "two.mp4", "convert", kind="twoaudio", milliseconds=2000),
    Clip("timecode", "tc.mov", "convert", extra=("-timecode", "01:00:00:00"), milliseconds=2000),
    Clip("webm-vp9-opus", "a.webm", "convert", video="vp9", audio="opus", milliseconds=2008),
    Clip("mkv-h264-aac", "a.mkv", "convert", milliseconds=2021),
    Clip("mkv-h264-opus", "b.mkv", "convert", audio="opus", milliseconds=2008),
    Clip("mkv-vp9-aac", "c.mkv", "convert", video="vp9", milliseconds=2021),
    Clip(
        "forty-five-seconds",
        "long.mp4",
        "refused",
        rate="12",
        seconds="45",
        code="reference_too_long",
    ),
    Clip(
        "hevc-in-mkv",
        "hevc.mkv",
        "refused",
        video="hevc",
        code="reference_codec_unsupported",
    ),
    Clip(
        "av1-in-webm",
        "av1.webm",
        "refused",
        160,
        120,
        video="av1",
        audio="opus",
        code="reference_codec_unsupported",
    ),
    Clip(
        "truncated-mp4",
        "cut.mp4",
        "refused",
        640,
        360,
        kind="truncate",
        code="reference_codec_unsupported",
    ),
    Clip(
        "text-named-mkv",
        "text.mkv",
        "refused",
        kind="text",
        code="reference_container_unsupported",
    ),
    Clip(
        "random-named-mp4",
        "noise.mp4",
        "refused",
        kind="random",
        code="reference_container_unsupported",
    ),
    Clip(
        "webm-without-duration",
        "live.webm",
        "refused",
        video="vp9",
        audio="opus",
        kind="pipe-webm",
        code="missing_duration",
    ),
    # Phone clips: the pictures are stored turned, with the display rotation that turns them back.
    # `width` and `height` are the upright size.
    Clip("rotated-90", "r90.mp4", "convert", 180, 320, kind="rotate90", milliseconds=2000),
    Clip("rotated-180", "r180.mp4", "convert", 320, 180, kind="rotate180", milliseconds=2000),
    Clip("rotated-270", "r270.mp4", "convert", 180, 320, kind="rotate270", milliseconds=2000),
    Clip(
        "rotated-over-size",
        "rbig.mp4",
        "convert",
        2160,
        4096,
        seconds="1",
        kind="rotate90",
        milliseconds=1000,
        extra=_BT709_TAGS,
    ),
)

#: How the stored pictures are turned, and the display rotation (counter-clockwise) that undoes it.
_ROTATIONS = {
    "rotate90": ("transpose=1", "90"),
    "rotate180": ("hflip,vflip", "180"),
    "rotate270": ("transpose=2", "270"),
}


def _command(ffmpeg: str, clip: Clip, target: str, video: str) -> list[str]:
    command = [
        ffmpeg,
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size={clip.width}x{clip.height}:rate={clip.rate}:duration={clip.seconds}",
    ]
    if clip.audio:
        command += [
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=48000:duration={clip.seconds}",
        ]
    if clip.kind == "twoaudio":
        command += [
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=660:sample_rate=48000:duration={clip.seconds}",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:a",
        ]
    command += VIDEO[video] + (AUDIO[clip.audio] if clip.audio else []) + list(clip.extra)
    command += ["-f", "webm", "pipe:1"] if clip.kind == "pipe-webm" else [target]
    return command


def _make_rotated(ffmpeg: str, clip: Clip, target: Path) -> None:
    """A phone-style clip: pictures stored turned, with the display rotation that turns them back.

    The upright original stays beside it as `upright-<name>`, the reference for the converted copy.
    """

    turn, degrees = _ROTATIONS[clip.kind]
    upright = target.with_name("upright-" + target.name)
    stored = target.with_name("stored-" + target.name)
    quiet = [ffmpeg, "-v", "error", "-nostdin"]
    for command in (
        _command(ffmpeg, clip, str(upright), clip.video),
        [*quiet, "-i", str(upright), "-vf", turn, *VIDEO[clip.video], *clip.extra]
        + ["-c:a", "copy", str(stored)],
        [*quiet, "-display_rotation:v:0", degrees, "-i", str(stored), "-c", "copy", str(target)],
    ):
        done = subprocess.run(command, capture_output=True, timeout=180)
        assert done.returncode == 0, f"ffmpeg exit {done.returncode}"


def _make(ffmpeg: str, clip: Clip, target: Path) -> None:
    """Write one synthetic clip; a clip that cannot be made fails the row, it never skips."""

    if clip.kind in _ROTATIONS:
        _make_rotated(ffmpeg, clip, target)
        return
    if clip.kind == "text":
        target.write_bytes(b"this is a plain text file, not a video\n" * 20)
        return
    if clip.kind == "random":
        # Bytes of no container: a fixed pattern that starts with neither magic nor a box type.
        target.write_bytes(bytes((index * 131 + 7) % 256 for index in range(4096)))
        return
    if clip.kind == "pipe-webm":
        done = subprocess.run(_command(ffmpeg, clip, str(target), clip.video), capture_output=True)
        assert done.returncode == 0 and done.stdout, f"ffmpeg exit {done.returncode}"
        target.write_bytes(done.stdout)
        return
    if clip.kind == "truncate":
        whole = target.with_name("whole-" + target.name)
        done = subprocess.run(_command(ffmpeg, clip, str(whole), clip.video), capture_output=True)
        assert done.returncode == 0, f"ffmpeg exit {done.returncode}"
        body = whole.read_bytes()
        target.write_bytes(body[: int(len(body) * 0.6)])
        return
    done = subprocess.run(
        _command(ffmpeg, clip, str(target), clip.video), capture_output=True, timeout=180
    )
    if done.returncode != 0 and clip.video == "av1":
        # The first encoder is not in every build; its partial file stays, the retry has its own.
        retry = target.with_name("svt-" + target.name)
        done = subprocess.run(
            _command(ffmpeg, clip, str(retry), "av1_svt"), capture_output=True, timeout=180
        )
        assert done.returncode == 0, f"ffmpeg exit {done.returncode}"
        shutil.copyfile(retry, target)
        return
    assert done.returncode == 0, f"ffmpeg exit {done.returncode}"


@pytest.fixture(scope="module")
def real_pair() -> tuple[str, str]:
    ffmpeg = os.environ.get("H3_CONTEXT_AUTHORIZED_FFMPEG_PATH")
    ffprobe = os.environ.get("H3_CONTEXT_AUTHORIZED_FFPROBE_PATH")
    if not ffmpeg or not ffprobe:
        pytest.skip("the qualified FFmpeg build is not configured")
    return ffmpeg, ffprobe


@pytest.fixture(scope="module")
def made_clips(
    real_pair: tuple[str, str], tmp_path_factory: pytest.TempPathFactory
) -> dict[str, Path]:
    folder = tmp_path_factory.mktemp("reference-clips")
    made: dict[str, Path] = {}
    for clip in CLIPS:
        target = folder / clip.name
        _make(real_pair[0], clip, target)
        made[clip.id] = target
    return made


@pytest.fixture
def real_chain(
    real_pair: tuple[str, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[QualifiedAVMediaAdapter]:
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=Path(real_pair[0]),
        ffprobe_path=Path(real_pair[1]),
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: int(time.time() * 1000),
    )
    monkeypatch.setattr(media_preview, "current_authoring_media_preview_adapter", lambda: adapter)
    # The runtime manager is not started in a test: the lease is a host seam, not what is probed.
    monkeypatch.setattr(
        comfyui_media_runtime, "media_runtime_lease", lambda: contextlib.nullcontext()
    )
    yield adapter


def _gray_frames(ffmpeg: str, path: Path) -> bytes:
    """Each frame at 64x64 in gray.

    Gray is comparable only between files with the same colour tags.
    """

    command = [ffmpeg, "-v", "error", "-nostdin", "-i", str(path), "-an"]
    command += ["-vf", "scale=64:64:flags=area,format=gray", "-f", "rawvideo", "pipe:1"]
    done = subprocess.run(command, capture_output=True, timeout=180)
    assert done.returncode == 0, f"ffmpeg exit {done.returncode}"
    return done.stdout


def _assert_upright_copy(
    ffmpeg: str, adapter: QualifiedAVMediaAdapter, receipt: Any, made: Path, clip: Clip
) -> None:
    """The attached copy has the upright size, every picture, and the upright pictures."""

    copy = _source(receipt).media_path
    facts = probe_authoring_video_facts(copy, adapter, time.monotonic() + 30.0)
    # Over the bound, the copy is scaled into the 2048 square as every large clip is.
    size = (1080, 2048) if clip.height > 2048 else (clip.width, clip.height)
    assert (facts.width, facts.height) == size
    assert facts.frame_count == int(clip.rate) * int(clip.seconds)
    expected = _gray_frames(ffmpeg, made.with_name("upright-" + made.name))
    observed = _gray_frames(ffmpeg, copy)
    assert len(observed) == len(expected)
    difference = sum(abs(a - b) for a, b in zip(observed, expected, strict=True)) / len(expected)
    assert difference < 8.0, difference


@pytest.mark.parametrize("clip", CLIPS, ids=[clip.id for clip in CLIPS])
def test_a_real_reference_video_ends_in_one_of_three_outcomes(
    tmp_path: Path,
    real_pair: tuple[str, str],
    real_chain: QualifiedAVMediaAdapter,
    made_clips: dict[str, Path],
    clip: Clip,
) -> None:
    root = tmp_path / "input"
    root.mkdir()
    shutil.copyfile(made_clips[clip.id], root / clip.name)
    _path, registry, receipt = _capture(tmp_path, clip.name)
    try:
        workspace, projection, row = _workspace(registry, receipt)
        handle = str(projection["workspace_handle"])
        if clip.outcome == "refused":
            assert (row["admissible"], row["reason"]) == (False, clip.code)
            # Never claimed: `initialize` runs and does not touch the source.
            assert workspace.dispatch(initialize(projection)).status == 200
            return
        assert (row["admissible"], row["reason"]) == (True, None)
        assert clip.milliseconds is not None
        assert abs(int(row["duration_milliseconds"]) - clip.milliseconds) <= 60
        needs_copy: Any = None
        try:
            response = workspace.dispatch(initialize(projection))
        except authoring_workspace.AuthoringWorkbenchError as asked:
            needs_copy = asked
        if needs_copy is None:
            # A clip with its colour tagged is read as it is; this class never needs a copy.
            assert clip.outcome == "inbound"
            assert response.status == 200
            return
        assert (needs_copy.status, needs_copy.code) == (422, "reference_conversion_required")
        done = _convert(workspace, handle)
        assert done["state"] == "succeeded"
        assert workspace.dispatch(initialize(projection)).status == 200
        if clip.kind in _ROTATIONS:
            _assert_upright_copy(real_pair[0], real_chain, receipt, made_clips[clip.id], clip)
    finally:
        receipt.release()
