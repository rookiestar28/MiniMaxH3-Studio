"""The boundary excerpt reader ( D7): 39 pictures and their sound at either edge.

The real-binary rows encode their own sources with the qualified pair. Every picture carries its
own number as eight black or white columns, and the sound is a chirp, so a window that starts one
picture or a few samples off is seen. A skip does not qualify the change.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import subprocess
import time
from array import array
from collections.abc import Iterator, Sequence
from fractions import Fraction
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.adapters import boundary_excerpt_media as media
from comfyui_h3_context.adapters.authoring_video_facts import probe_authoring_video_facts
from comfyui_h3_context.adapters.av_reconstruction_media import QualifiedAVMediaAdapter
from comfyui_h3_context.adapters.executable_admission import pin_exact_executable
from comfyui_h3_context.adapters.media_subprocess import (
    ProcessCapture,
    ProcessStatus,
    create_output_lease,
)
from comfyui_h3_context.core.authoring_reference_input import (
    REFERENCE_INPUT_AUDIO_DECODERS,
    REFERENCE_INPUT_DEMUXERS,
    REFERENCE_INPUT_VIDEO_DECODERS,
)
from comfyui_h3_context.core.sequence_continuation import PIN_FRAMES

SLOTS = 39
SAMPLES = 52_000
WIDTH, HEIGHT = 256, 96
NTSC_FILM = Fraction(24_000, 1001)
NTSC_DOUBLE = Fraction(60_000, 1001)


def _expected_pictures(times: Sequence[Fraction], end: Fraction, edge: str) -> list[int]:
    """The number of the picture on screen at each of the window's 39 times."""

    start = times[0] if edge == "start" else end - Fraction(SLOTS, 24)
    return [
        max(
            number
            for number, time in enumerate(times)
            if time <= start + Fraction(slot, 24) + Fraction(2, 1000)
        )
        for slot in range(SLOTS)
    ]


def _constant_rate(count: int, rate: Fraction) -> tuple[list[Fraction], Fraction]:
    return [Fraction(number) / rate for number in range(count)], Fraction(count) / rate


def _counter_frames(count: int, width: int = WIDTH, height: int = HEIGHT) -> bytes:
    column = width // 8
    frames = []
    for number in range(count):
        row = b"".join(
            (b"\xff\xff\xff" if number >> bit & 1 else b"\x00\x00\x00") * column for bit in range(8)
        )
        frames.append(row * height)
    return b"".join(frames)


def _numbers(window: media.BoundaryWindow) -> list[int]:
    size = window.width * window.height * 3
    assert len(window.frames) == SLOTS * size
    column = window.width // 8
    middle = window.height // 2
    result = []
    for slot in range(SLOTS):
        frame = window.frames[slot * size : (slot + 1) * size]
        result.append(
            sum(
                1 << bit
                for bit in range(8)
                if frame[(middle * window.width + column * bit + column // 2) * 3] > 127
            )
        )
    return result


def _chirp(time: float) -> float:
    return 0.5 * math.sin(2.0 * math.pi * (200.0 * time + 0.5 * 350.0 * time * time))


def _sides(window: media.BoundaryWindow) -> tuple[array[float], array[float]]:
    assert window.channels == 2
    assert len(window.pcm) == 2 * SAMPLES * 4
    both = array("f")
    both.frombytes(window.pcm)
    return both[:SAMPLES], both[SAMPLES:]


def _lag(samples: array[float], source_time: float, first: int, length: int = 4000) -> int:
    """How many samples ``samples[first:first + length]`` sits from the chirp at ``source_time``."""

    reach = 64
    expected = [
        _chirp(source_time + index / 32_000)
        for index in range(first - reach, first + length + reach)
    ]
    piece = samples[first : first + length]

    def match(lag: int) -> float:
        return sum(value * expected[offset + reach + lag] for offset, value in enumerate(piece))

    return max(range(-reach, reach + 1), key=match)


def _write_sound(path: Path, seconds: float, rate: int, channels: int) -> None:
    samples = array("h")
    for index in range(round(seconds * rate)):
        value = round(_chirp(index / rate) * 32_767)
        # The second channel is the first one inverted: an interleaved layout cannot pass.
        samples.extend((value, -value)[:channels])
    path.write_bytes(samples.tobytes())


# --------------------------------------------------------------------------------------------
# Rows that need no binary.


def test_slots_take_the_picture_on_screen_at_each_time() -> None:
    base = Fraction(1, 60)
    ticks = tuple(range(240))
    chosen = media._slot_pictures(ticks, base, Fraction(4) - media.WINDOW_SECONDS)
    # 60 pictures a second on a 24 fps grid: two, then three, from 2.375 s on.
    assert chosen[:5] == (142, 145, 147, 150, 152)
    assert chosen[-1] == 237
    slow = media._slot_pictures(tuple(range(48)), Fraction(1, 12), Fraction(0))
    assert slow[:6] == (0, 0, 1, 1, 2, 2)


def test_a_millisecond_time_base_does_not_move_a_picture_to_the_next_slot() -> None:
    ticks = tuple(round(number * 1000 / 24) for number in range(96))
    chosen = media._slot_pictures(ticks, Fraction(1, 1000), Fraction(0))
    assert chosen == tuple(range(SLOTS))
    # The start of a window counted back from a rounded end can come out 1 ms early.
    early = media._slot_pictures(ticks, Fraction(1, 1000), Fraction(-1, 1000))
    assert early == tuple(range(SLOTS))


def test_the_selection_names_times_between_the_neighbouring_pictures() -> None:
    expression = media._selection((0, 1, 2, 3, 4, 5), Fraction(1, 10), (1, 2, 4))
    assert expression == ("between(t,0.050000000,0.250000000)+between(t,0.350000000,0.450000000)")


@pytest.mark.parametrize(
    ("display", "canvas", "size", "cover"),
    [
        ((1920, 1080), None, (1354, 760), (1354, 762)),
        ((1920, 1080), (864, 480), (864, 480), (864, 486)),
        ((1080, 1920), (864, 480), (864, 480), (864, 1536)),
        ((640, 360), None, (640, 360), (640, 360)),
        ((641, 361), None, (640, 360), (640, 362)),
        ((1920, 1080), (1920, 1088), (1348, 764), (1360, 764)),
    ],
)
def test_the_window_size_covers_the_canvas_within_the_area_bound(
    display: tuple[int, int],
    canvas: tuple[int, int] | None,
    size: tuple[int, int],
    cover: tuple[int, int],
) -> None:
    video = media._Video(
        index=0,
        time_base=Fraction(1, 24),
        display_width=Fraction(display[0]),
        display_height=Fraction(display[1]),
        matrix="bt709",
        colour_range="tv",
        audio_index=None,
        audio_channels=0,
    )
    assert media._window_size(video, 1344, 768, canvas) == size
    assert media._cover_size(video, *size) == cover


class _FakeTools:
    """Answers the four commands the reader runs; keeps every invocation."""

    def __init__(
        self,
        *,
        pictures: int = 48,
        frame_bytes_off: int = 0,
        spend: float = 0.0,
    ) -> None:
        self.now = 100.0
        self.spend = spend
        self.invocations: list[Any] = []
        self.probes: list[Any] = []
        self.pictures = pictures
        self.frame_bytes_off = frame_bytes_off
        self.facts_status = ProcessStatus.SUCCEEDED
        self.packets_status = ProcessStatus.SUCCEEDED

    def run(self, invocation: Any, cancellation: Any = None) -> ProcessCapture:
        self.invocations.append(invocation)
        self.probes.append(cancellation)
        self.now += self.spend
        if cancellation is not None and cancellation.is_cancelled():
            return ProcessCapture(status=ProcessStatus.CANCELLED)
        argv = invocation.argv
        if "-show_entries" in argv:
            if argv[argv.index("-show_entries") + 1].startswith("packet="):
                rows = [{"pts": n, "duration": 1, "flags": "K__"} for n in range(self.pictures)]
                body = json.dumps({"packets": rows}).encode()
                return ProcessCapture(status=self.packets_status, stdout=body)
            streams = [
                {
                    "index": 0,
                    "codec_type": "video",
                    "codec_name": "h264",
                    "width": 4,
                    "height": 2,
                    "pix_fmt": "yuv420p",
                    "time_base": "1/24",
                },
                {"index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 2},
            ]
            body = json.dumps({"streams": streams}).encode()
            return ProcessCapture(status=self.facts_status, stdout=body)
        elif "-vf" in argv:
            body = bytes(4 * 2 * 3 * SLOTS + self.frame_bytes_off)
        else:
            body = bytes(8 * 100)
        return ProcessCapture(status=ProcessStatus.SUCCEEDED, stdout=body)


@contextlib.contextmanager
def _no_pin(path: Path, expected: str, **_: Any) -> Iterator[None]:
    yield


def _faked(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, tools: _FakeTools
) -> tuple[media.BoundaryExcerptReader, Path]:
    monkeypatch.setattr(media, "pin_exact_executable", _no_pin)
    reader = media.BoundaryExcerptReader(
        tmp_path / "ffmpeg.exe", tmp_path / "ffprobe.exe", clock=lambda: tools.now
    )
    reader._runner = tools  # type: ignore[assignment]
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"not read by the fake")
    return reader, source


def test_every_command_reads_its_input_under_the_reference_lists(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools()
    reader, source = _faked(monkeypatch, tmp_path, tools)
    window = reader.read_boundary_window(source, edge="end", bound_width=4, bound_height=2)

    assert len(tools.invocations) == 4
    decoders = (*REFERENCE_INPUT_VIDEO_DECODERS, *REFERENCE_INPUT_AUDIO_DECODERS)
    for invocation in tools.invocations:
        argv = list(invocation.argv)
        source_at = argv.index("-i")
        for option, value in (
            ("-protocol_whitelist", "file"),
            ("-format_whitelist", ",".join(REFERENCE_INPUT_DEMUXERS)),
            ("-codec_whitelist", ",".join(decoders)),
        ):
            assert argv[argv.index(option) + 1] == value
            assert argv.index(option) < source_at
        assert invocation.protocol_whitelist == ("file",)
        assert invocation.format_whitelist == REFERENCE_INPUT_DEMUXERS
        assert invocation.codec_whitelist == decoders
    assert len(window.pcm) == 2 * SAMPLES * 4


@pytest.mark.parametrize(
    ("spend", "given"),
    [(7.0, [30, 23, 16, 9]), (16.0, [30, 14])],
    ids=["in-time", "out-of-time"],
)
def test_one_time_limit_covers_every_process_of_a_window(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, spend: float, given: list[int]
) -> None:
    tools = _FakeTools(spend=spend)
    reader, source = _faked(monkeypatch, tmp_path, tools)
    if len(given) == 4:
        reader.read_boundary_window(source, edge="end", bound_width=4, bound_height=2)
    else:
        with pytest.raises(media.BoundaryExcerptMediaError, match="decode_failed"):
            reader.read_boundary_window(source, edge="end", bound_width=4, bound_height=2)
    assert [invocation.timeout_seconds for invocation in tools.invocations] == given


@pytest.mark.skipif(os.name != "nt", reason="Real Windows executable identity pin")
def test_running_out_of_time_under_the_real_pin_is_still_a_decode_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools(spend=25.0)
    reader, source = _faked(monkeypatch, tmp_path, tools)
    stand_in = tmp_path / "tool.exe"
    stand_in.write_bytes(b"stands in for a qualified binary")
    digest = hashlib.sha256(stand_in.read_bytes()).hexdigest()
    reader._tools = {name: (stand_in, digest) for name in ("ffmpeg", "ffprobe")}
    monkeypatch.setattr(media, "pin_exact_executable", pin_exact_executable)
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        reader.inspect(source)
    assert refusal.value.code == "decode_failed"
    assert len(tools.invocations) == 1


def test_the_facts_have_their_own_shorter_limit(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools(spend=7.0)
    reader, source = _faked(monkeypatch, tmp_path, tools)
    reader.inspect(source)
    assert [invocation.timeout_seconds for invocation in tools.invocations] == [20, 13]


@pytest.mark.parametrize("off", [-1, 1])
def test_a_picture_read_of_the_wrong_length_is_refused(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, off: int
) -> None:
    reader, source = _faked(monkeypatch, tmp_path, _FakeTools(frame_bytes_off=off))
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        reader.read_boundary_window(source, edge="start", bound_width=4, bound_height=2)
    assert refusal.value.code == "decode_failed"


def test_a_picture_list_over_its_bound_is_too_large(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools()
    tools.packets_status = ProcessStatus.OUTPUT_LIMIT
    reader, source = _faked(monkeypatch, tmp_path, tools)
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        reader.inspect(source)
    assert refusal.value.code == "input_too_large"


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (ProcessStatus.TIMED_OUT, "decode_failed"),
        (ProcessStatus.SPAWN_FAILED, "media_tools_unavailable"),
        (ProcessStatus.FAILED, "reference_container_unsupported"),
    ],
)
def test_only_a_refused_input_is_named_after_the_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, status: ProcessStatus, code: str
) -> None:
    tools = _FakeTools()
    tools.facts_status = status
    reader, source = _faked(monkeypatch, tmp_path, tools)
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        reader.inspect(source)
    assert refusal.value.code == code


def test_a_binary_that_is_not_the_pinned_one_is_refused(tmp_path: Path) -> None:
    other = tmp_path / "ffmpeg.exe"
    other.write_bytes(b"another build")
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        media.BoundaryExcerptReader(other, other)
    assert refusal.value.code == "media_tools_unavailable"


# --------------------------------------------------------------------------------------------
# Rows on the qualified pair.


@pytest.fixture
def pair() -> tuple[Path, Path]:
    ffmpeg = os.environ.get("H3_CONTEXT_AUTHORIZED_FFMPEG_PATH")
    ffprobe = os.environ.get("H3_CONTEXT_AUTHORIZED_FFPROBE_PATH")
    if not ffmpeg or not ffprobe:
        pytest.skip("the qualified FFmpeg build is not configured")
    return Path(ffmpeg), Path(ffprobe)


@pytest.fixture
def reader(pair: tuple[Path, Path]) -> media.BoundaryExcerptReader:
    return media.BoundaryExcerptReader(*pair)


def _ffmpeg(binary: Path, *arguments: str, stdin: bytes | None = None) -> None:
    subprocess.run(
        [str(binary), "-v", "error", "-y", *arguments], input=stdin, check=True, timeout=120
    )


def _clip(
    binary: Path,
    target: Path,
    *,
    pictures: bytes,
    size: tuple[int, int] = (WIDTH, HEIGHT),
    rate: Fraction = Fraction(24),
    sound: float | None = None,
    sound_rate: int = 32_000,
    sound_channels: int = 2,
    video: tuple[str, ...] = ("-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p"),
    audio: tuple[str, ...] = ("-c:a", "pcm_s16le"),
    filters: str | None = None,
    output: tuple[str, ...] = (),
) -> Path:
    arguments = [
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{size[0]}x{size[1]}",
        "-r",
        f"{rate.numerator}/{rate.denominator}",
        "-i",
        "pipe:0",
    ]
    if sound is not None:
        raw = target.with_suffix(".s16")
        _write_sound(raw, sound, sound_rate, sound_channels)
        arguments += ["-f", "s16le", "-ar", str(sound_rate)]
        arguments += ["-ac", str(sound_channels), "-i", str(raw)]
    if filters is not None:
        arguments += ["-vf", filters]
    arguments += [*video, *(audio if sound is not None else ()), *output, str(target)]
    _ffmpeg(binary, *arguments, stdin=pictures)
    return target


def _window(
    reader: media.BoundaryExcerptReader, source: Path, edge: str, **options: Any
) -> media.BoundaryWindow:
    bounds = {"bound_width": WIDTH, "bound_height": HEIGHT, **options}
    return reader.read_boundary_window(source, edge=edge, **bounds)  # type: ignore[arg-type]


@pytest.mark.parametrize("edge", ["start", "end"])
@pytest.mark.parametrize(
    "rate",
    [NTSC_FILM, Fraction(24), Fraction(25), Fraction(30), NTSC_DOUBLE],
    ids=["23.976", "24", "25", "30", "59.94"],
)
def test_the_window_holds_the_right_pictures_and_their_sound(
    pair: tuple[Path, Path],
    reader: media.BoundaryExcerptReader,
    tmp_path: Path,
    rate: Fraction,
    edge: str,
) -> None:
    count = round(4 * rate)
    times, end = _constant_rate(count, rate)
    source = _clip(
        pair[0],
        tmp_path / "clip.mov",
        pictures=_counter_frames(count),
        rate=rate,
        sound=float(end),
    )
    window = _window(reader, source, edge)

    assert (window.width, window.height) == (WIDTH, HEIGHT)
    assert _numbers(window) == _expected_pictures(times, end, edge)
    start = 0.0 if edge == "start" else float(end - media.WINDOW_SECONDS)
    left, right = _sides(window)
    assert abs(_lag(left, start, 0)) <= 1
    assert abs(_lag(left, start, SAMPLES - 4000)) <= 1
    assert all(abs(a + b) < 1e-3 for a, b in zip(left[:2000], right[:2000], strict=True))


@pytest.mark.parametrize("edge", ["start", "end"])
def test_a_variable_rate_video_is_read_by_its_own_times(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path, edge: str
) -> None:
    count = 120
    # A pause of 50 ms after every tenth picture, none in the last twenty.
    times = [Fraction(n, 30) + Fraction(min(n, 100) // 10, 20) for n in range(count)]
    end = times[-1] + Fraction(1, 30)
    source = _clip(
        pair[0],
        tmp_path / "clip.mp4",
        pictures=_counter_frames(count),
        rate=Fraction(30),
        sound=float(end),
        sound_rate=48_000,
        audio=("-c:a", "aac", "-b:a", "192k"),
        filters="settb=1/90000,setpts='(N/30+floor(min(N,100)/10)*0.05)/TB'",
        output=(
            "-fps_mode",
            "passthrough",
            "-video_track_timescale",
            "90000",
            # Without it the encoder rounds the times to thirtieths and the pause is lost.
            "-enc_time_base:v",
            "1/90000",
        ),
    )
    written, _ = _picture_times(pair[1], source)
    assert max(abs(a - b) for a, b in zip(written, times, strict=True)) < Fraction(1, 1000)
    window = _window(reader, source, edge)

    assert _numbers(window) == _expected_pictures(times, end, edge)
    start = 0.0 if edge == "start" else float(end - media.WINDOW_SECONDS)
    left, _right = _sides(window)
    assert abs(_lag(left, start, 0)) <= 1
    assert abs(_lag(left, start, SAMPLES - 4000)) <= 1


@pytest.mark.parametrize("edge", ["start", "end"])
def test_a_webm_recording_with_vp9_and_opus_is_read(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path, edge: str
) -> None:
    rate = Fraction(30)
    count = 120
    times, end = _constant_rate(count, rate)
    source = _clip(
        pair[0],
        tmp_path / "clip.webm",
        pictures=_counter_frames(count),
        rate=rate,
        sound=float(end),
        sound_rate=48_000,
        video=("-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "10", "-pix_fmt", "yuv420p"),
        audio=("-c:a", "libopus", "-b:a", "192k"),
    )
    window = _window(reader, source, edge)

    assert _numbers(window) == _expected_pictures(times, end, edge)
    start = 0.0 if edge == "start" else float(end - media.WINDOW_SECONDS)
    left, _right = _sides(window)
    # Opus states its own delay; its window is held to the same sample rule.
    assert abs(_lag(left, start, 0)) <= 1


def test_pictures_end_the_window_when_the_sound_goes_on(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    times, end = _constant_rate(96, Fraction(24))
    source = _clip(pair[0], tmp_path / "clip.mov", pictures=_counter_frames(96), sound=9.0)
    window = _window(reader, source, "end")

    # The container lasts 9 s here; the last picture leaves the screen at 4 s.
    assert window.facts.duration_seconds == pytest.approx(4.0)
    assert _numbers(window) == _expected_pictures(times, end, "end")
    left, _right = _sides(window)
    assert abs(_lag(left, 2.375, SAMPLES - 4000)) <= 1


@pytest.mark.parametrize(
    ("seconds", "heard"),
    [(3.0, 20_000), (1.0, 0)],
    ids=["ends-inside-the-window", "ends-before-the-window"],
)
def test_a_sound_track_that_ends_early_is_padded_with_silence(
    pair: tuple[Path, Path],
    reader: media.BoundaryExcerptReader,
    tmp_path: Path,
    seconds: float,
    heard: int,
) -> None:
    source = _clip(pair[0], tmp_path / "clip.mov", pictures=_counter_frames(96), sound=seconds)
    left, right = _sides(_window(reader, source, "end"))

    if heard:
        assert abs(_lag(left, 2.375, 0)) <= 1
        assert max(map(abs, left[heard - 2000 : heard - 100])) > 0.4
    assert max(map(abs, left[heard + 100 :])) == 0.0
    assert max(map(abs, right[heard + 100 :])) == 0.0


def test_a_sound_track_that_starts_late_keeps_its_place(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    source = _clip(
        pair[0],
        tmp_path / "clip.mov",
        pictures=_counter_frames(96),
        sound=1.0,
        # `-itsoffset` on the raw input does not reach the file; shifting the times does.
        output=("-af", "asetpts=PTS+3/TB"),
    )
    assert _sound_start(pair[1], source) == 3
    left, _right = _sides(_window(reader, source, "end"))

    # The window starts at 2.375 s and the track at 3 s: 20,000 silent samples, then its start.
    assert max(map(abs, left[:19_900])) == 0.0
    assert abs(_lag(left, -0.625, 21_000)) <= 1


def test_a_mono_track_is_doubled_at_its_own_level(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    source = _clip(
        pair[0],
        tmp_path / "clip.mov",
        pictures=_counter_frames(48),
        sound=2.0,
        sound_channels=1,
    )
    left, right = _sides(_window(reader, source, "start"))

    assert left == right
    assert max(map(abs, left)) == pytest.approx(0.5, abs=1e-3)


def test_a_video_without_sound_gives_none(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    source = _clip(pair[0], tmp_path / "clip.mp4", pictures=_counter_frames(48))
    window = _window(reader, source, "end")

    assert (window.pcm, window.channels, window.facts.has_sound) == (b"", 0, False)
    assert len(window.frames) == SLOTS * WIDTH * HEIGHT * 3


def test_a_turned_video_is_read_as_it_is_shown(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    times, end = _constant_rate(48, Fraction(24))
    flat = _clip(pair[0], tmp_path / "flat.mp4", pictures=_counter_frames(48))
    turned = tmp_path / "turned.mp4"
    _ffmpeg(pair[0], "-display_rotation", "90", "-i", str(flat), "-c", "copy", str(turned))

    window = _window(reader, turned, "end", bound_width=HEIGHT, bound_height=WIDTH)

    assert (window.facts.width, window.facts.height) == (HEIGHT, WIDTH)
    assert (window.width, window.height) == (HEIGHT, WIDTH)
    size = HEIGHT * WIDTH * 3
    numbers = []
    for slot in range(SLOTS):
        frame = window.frames[slot * size : (slot + 1) * size]
        # A quarter turn anticlockwise: column `bit` of the source is a row counted from below.
        numbers.append(
            sum(
                1 << bit
                for bit in range(8)
                if frame[((WIDTH - 1 - (32 * bit + 16)) * HEIGHT + HEIGHT // 2) * 3] > 127
            )
        )
    assert numbers == _expected_pictures(times, end, "end")


def test_non_square_pixels_are_made_square(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    times, end = _constant_rate(48, Fraction(24))
    source = _clip(
        pair[0],
        tmp_path / "clip.mp4",
        pictures=_counter_frames(48, WIDTH // 2),
        size=(WIDTH // 2, HEIGHT),
        filters="setsar=2/1",
    )
    window = _window(reader, source, "end")

    assert (window.facts.width, window.facts.height) == (WIDTH, HEIGHT)
    assert (window.width, window.height) == (WIDTH, HEIGHT)
    assert _numbers(window) == _expected_pictures(times, end, "end")


def test_the_canvas_is_covered_and_the_picture_centred(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    row = b"\xff\x00\x00" * (WIDTH // 2) + b"\x00\x00\xff" * (WIDTH // 2)
    source = _clip(pair[0], tmp_path / "clip.mp4", pictures=row * HEIGHT * 48)
    window = _window(reader, source, "start", canvas=(96, 96))

    assert (window.width, window.height) == (96, 96)
    middle = window.frames[96 * 48 * 3 : 96 * 49 * 3]
    for x, red in ((4, True), (44, True), (52, False), (91, False)):
        pixel = middle[x * 3 : x * 3 + 3]
        assert (pixel[0] > 200, pixel[2] > 200) == (red, not red)


def _colour(matrix: str, tag: str, colour_range: str) -> str:
    return (
        f"scale=out_color_matrix={matrix}:out_range={colour_range},format=yuv420p,"
        f"setparams=colorspace={tag}:range={colour_range}"
    )


@pytest.mark.parametrize(
    ("size", "matrix", "tag", "colour_range"),
    [
        ((320, 480), "bt601", "unknown", "tv"),
        ((1280, 720), "bt709", "unknown", "tv"),
        ((1280, 720), "bt601", "smpte170m", "tv"),
        ((320, 480), "bt709", "bt709", "tv"),
        ((320, 480), "bt601", "unknown", "pc"),
    ],
    ids=["untagged-sd", "untagged-hd", "tagged-601-hd", "tagged-709-sd", "full-range"],
)
def test_colours_follow_the_videos_own_matrix_and_range(
    pair: tuple[Path, Path],
    reader: media.BoundaryExcerptReader,
    tmp_path: Path,
    size: tuple[int, int],
    matrix: str,
    tag: str,
    colour_range: str,
) -> None:
    red = (200, 30, 40)
    source = _clip(
        pair[0],
        tmp_path / "clip.mp4",
        pictures=bytes(red) * (size[0] * size[1] * 40),
        size=size,
        video=("-c:v", "libx264", "-crf", "1"),
        filters=_colour(matrix, tag, colour_range),
    )
    window = _window(reader, source, "start", canvas=(64, 64), bound_width=64, bound_height=64)

    pixel = window.frames[(32 * 64 + 32) * 3 : (32 * 64 + 32) * 3 + 3]
    assert all(abs(got - want) <= 4 for got, want in zip(pixel, red, strict=True)), tuple(pixel)


def test_exactly_39_pictures_are_enough_and_38_are_not(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    enough = _clip(pair[0], tmp_path / "enough.mp4", pictures=_counter_frames(39))
    short = _clip(pair[0], tmp_path / "short.mov", pictures=_counter_frames(38), sound=4.0)

    for edge in ("start", "end"):
        assert _numbers(_window(reader, enough, edge)) == list(range(39))
    # The sound lasts 4 s; the pictures do not reach the window.
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        reader.inspect(short)
    assert refusal.value.code == "opening_source_too_short"


def _sound_start(ffprobe: Path, source: Path) -> Fraction:
    listed = subprocess.run(
        [
            str(ffprobe),
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=start_time",
            "-of",
            "csv=p=0",
            str(source),
        ],
        capture_output=True,
        check=True,
        timeout=60,
    )
    return Fraction(listed.stdout.decode().strip().strip(","))


def _picture_times(ffprobe: Path, source: Path) -> tuple[list[Fraction], Fraction]:
    """The pictures' times and when the last one leaves, read apart from the reader."""

    listed = subprocess.run(
        [
            str(ffprobe),
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "packet=pts_time,duration_time",
            "-of",
            "json",
            str(source),
        ],
        capture_output=True,
        check=True,
        timeout=60,
    )
    rows = sorted(json.loads(listed.stdout)["packets"], key=lambda row: float(row["pts_time"]))
    times = [Fraction(row["pts_time"]) for row in rows]
    last = rows[-1].get("duration_time")
    steps = sorted(after - before for before, after in zip(times, times[1:], strict=False))
    return times, times[-1] + (Fraction(last) if last else steps[len(steps) // 2])


@pytest.mark.parametrize("edge", ["start", "end"])
def test_a_webm_of_exactly_39_pictures_is_read(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path, edge: str
) -> None:
    source = _clip(
        pair[0],
        tmp_path / "clip.webm",
        pictures=_counter_frames(SLOTS),
        sound=SLOTS / 24,
        sound_rate=48_000,
        video=("-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "10", "-pix_fmt", "yuv420p"),
        audio=("-c:a", "libopus", "-b:a", "192k"),
    )
    window = _window(reader, source, edge)

    assert _numbers(window) == list(range(SLOTS))
    times, end = _picture_times(pair[1], source)
    start = times[0] if edge == "start" else end - media.WINDOW_SECONDS
    left, _right = _sides(window)
    assert abs(_lag(left, float(start), 4000)) <= 1
    # Opus starts its first packet before time 0: the window's first 20 ms must still be heard.
    assert max(map(abs, left[:600])) > 0.1


def _refused(reader: media.BoundaryExcerptReader, source: Path) -> str:
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        reader.inspect(source)
    # The code is the whole message: no name or path of the user's file is in it.
    assert str(refusal.value) == refusal.value.code
    return refusal.value.code


@pytest.mark.parametrize(
    ("name", "video", "audio", "code"),
    [
        ("h265.mp4", ("-c:v", "libx265"), ("-c:a", "aac"), "reference_codec_unsupported"),
        ("ac3.mp4", ("-c:v", "libx264"), ("-c:a", "ac3"), "reference_codec_unsupported"),
        ("clip.avi", ("-c:v", "libx264"), ("-c:a", "pcm_s16le"), "reference_container_unsupported"),
    ],
)
def test_a_codec_or_container_that_is_not_read_is_refused(
    pair: tuple[Path, Path],
    reader: media.BoundaryExcerptReader,
    tmp_path: Path,
    name: str,
    video: tuple[str, ...],
    audio: tuple[str, ...],
    code: str,
) -> None:
    source = _clip(
        pair[0],
        tmp_path / name,
        pictures=_counter_frames(48),
        sound=2.0,
        video=(*video, "-pix_fmt", "yuv420p"),
        audio=audio,
    )
    assert _refused(reader, source) == code


@pytest.mark.parametrize(
    "tags",
    ["color_trc=smpte2084", "color_trc=arib-std-b67", "color_primaries=bt2020"],
    ids=["pq", "hlg", "wide-gamut"],
)
def test_hdr_and_wide_gamut_video_is_refused(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path, tags: str
) -> None:
    source = _clip(
        pair[0],
        tmp_path / "clip.mp4",
        pictures=_counter_frames(48),
        filters=f"format=yuv420p,setparams={tags}",
    )
    assert _refused(reader, source) == "opening_source_colour_unsupported"


def test_what_cannot_be_opened_is_refused(
    reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    text = tmp_path / "notes.mp4"
    text.write_bytes(b"this is not a video, whatever its name says")
    assert _refused(reader, text) == "reference_container_unsupported"
    assert _refused(reader, tmp_path / "missing.mp4") == "source_unavailable"
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        _window(reader, text, "middle")
    assert refusal.value.code == "invalid_request"


# --------------------------------------------------------------------------------------------
# The window a generated transition reads: pictures by index, sound by time, an exact size.


class _Probe:
    def __init__(self, cancelled: bool = False) -> None:
        self.cancelled = cancelled

    def is_cancelled(self) -> bool:
        return self.cancelled


def _named(
    reader: media.BoundaryExcerptReader, source: Path, **changes: Any
) -> media.BoundaryWindow:
    options: dict[str, Any] = {
        "pictures": tuple(range(SLOTS)),
        "sound_start": Fraction(0),
        "width": 4,
        "height": 2,
        "deadline": 150.0,
        **changes,
    }
    return reader.read_named_window(source, **options)


def test_a_named_window_runs_on_the_callers_deadline_and_cancellation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools(spend=7.0)
    reader, source = _faked(monkeypatch, tmp_path, tools)
    probe = _Probe()
    window = _named(reader, source, cancellation=probe)

    assert [invocation.timeout_seconds for invocation in tools.invocations] == [50, 43, 36, 29]
    assert tools.probes == [probe] * 4
    assert (window.width, window.height, window.channels) == (4, 2, 2)
    graph = tools.invocations[2].argv[tools.invocations[2].argv.index("-vf") + 1]
    assert "scale=w=4:h=2:" in graph and "crop" not in graph


def test_a_named_window_without_sound_reads_none(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools()
    reader, source = _faked(monkeypatch, tmp_path, tools)
    window = _named(reader, source, sound_start=None)
    assert len(tools.invocations) == 3
    assert (window.pcm, window.channels) == (b"", 0)


def test_a_cancelled_named_window_is_named_so(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools()
    reader, source = _faked(monkeypatch, tmp_path, tools)
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        _named(reader, source, cancellation=_Probe(cancelled=True))
    assert refusal.value.code == "cancelled"
    assert len(tools.invocations) == 1


@pytest.mark.parametrize(
    "changes",
    [
        {"pictures": tuple(range(SLOTS - 1))},
        {"pictures": tuple(range(SLOTS + 1))},
        {"pictures": (1, 0, *range(2, SLOTS))},
        {"pictures": (-1, *range(1, SLOTS))},
        {"pictures": (0.0, *range(1, SLOTS))},
        {"sound_start": 0.5},
        {"width": 1},
        {"height": 2.0},
    ],
)
def test_a_malformed_named_window_starts_no_process(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, changes: dict[str, Any]
) -> None:
    tools = _FakeTools()
    reader, source = _faked(monkeypatch, tmp_path, tools)
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        _named(reader, source, **changes)
    assert refusal.value.code == "invalid_request"
    assert tools.invocations == []


def test_a_picture_the_file_does_not_hold_is_refused_before_decoding(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    tools = _FakeTools(pictures=48)
    reader, source = _faked(monkeypatch, tmp_path, tools)
    with pytest.raises(media.BoundaryExcerptMediaError) as refusal:
        _named(reader, source, pictures=tuple(range(10, 10 + SLOTS)))
    assert refusal.value.code == "decode_failed"
    assert len(tools.invocations) == 2


@pytest.mark.parametrize("rate", [NTSC_FILM, Fraction(30)], ids=["23.976", "30"])
def test_a_named_window_holds_exactly_the_named_pictures_and_their_sound(
    pair: tuple[Path, Path],
    reader: media.BoundaryExcerptReader,
    tmp_path: Path,
    rate: Fraction,
) -> None:
    count = round(4 * rate)
    source = _clip(
        pair[0],
        tmp_path / "clip.mov",
        pictures=_counter_frames(count),
        rate=rate,
        sound=float(Fraction(count) / rate),
    )
    # Repeats and gaps, as a renderer's mapping of 24 output pictures onto the source makes them.
    wanted = tuple(sorted([20, 20, *range(21, 39), 41, 41, *range(43, 60)]))
    assert len(wanted) == SLOTS
    started = Fraction(5, 7)
    window = reader.read_named_window(
        source,
        pictures=wanted,
        sound_start=started,
        width=WIDTH,
        height=HEIGHT,
        deadline=time.monotonic() + 60,
    )
    assert _numbers(window) == list(wanted)
    left, right = _sides(window)
    assert abs(_lag(left, float(started), 0)) <= 1
    assert abs(_lag(left, float(started), SAMPLES - 4000)) <= 1
    assert all(abs(a + b) < 1e-3 for a, b in zip(left[:2000], right[:2000], strict=True))


def test_a_named_window_is_scaled_to_the_exact_size_without_a_crop(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    width, height, mark = 320, 96, 16
    rows = []
    for row in range(height):
        edge = row < mark or row >= height - mark
        line = bytearray(width * 3)
        if edge:
            line[: mark * 3] = b"\xff" * (mark * 3)
            line[-mark * 3 :] = b"\xff" * (mark * 3)
        rows.append(bytes(line))
    source = _clip(
        pair[0], tmp_path / "marks.mov", pictures=b"".join(rows) * 48, size=(width, height)
    )
    window = reader.read_named_window(
        source,
        pictures=tuple(range(SLOTS)),
        sound_start=None,
        width=160,
        height=128,
        deadline=time.monotonic() + 60,
    )
    first = window.frames[: 160 * 128 * 3]
    lit = [first[(y * 160 + x) * 3] > 127 for y, x in ((2, 2), (2, 157), (125, 2), (125, 157))]
    # A cover-and-crop read would have cut the two side marks off a 320x96 picture at 160x128.
    assert lit == [True] * 4
    assert first[(64 * 160 + 80) * 3] < 64


_BT709 = (
    "-c:v",
    "libx264",
    "-bf",
    "0",
    "-crf",
    "10",
    "-pix_fmt",
    "yuv420p",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
)


@pytest.mark.parametrize(
    ("rate", "filters", "output"),
    [
        (Fraction(24), None, ()),
        (NTSC_FILM, None, ()),
        (Fraction(30), None, ()),
        (
            Fraction(24),
            # Uneven picture times: two long intervals, then a short one. The shortest is 1/48 s:
            # the editor's probe takes no picture shorter than 1/60 s.
            "settb=1/90000,setpts='(N+0.25*mod(N,3))/24/TB'",
            (
                "-fps_mode",
                "passthrough",
                "-video_track_timescale",
                "90000",
                "-enc_time_base:v",
                "1/90000",
            ),
        ),
    ],
    ids=["24", "23.976", "30", "variable"],
)
def test_a_picture_named_by_index_is_the_editors_timing_row_of_that_index(
    pair: tuple[Path, Path],
    reader: media.BoundaryExcerptReader,
    tmp_path: Path,
    rate: Fraction,
    filters: str | None,
    output: tuple[str, ...],
) -> None:
    # A transition names pictures by the editor's landmark index; the reader counts its own.
    count = 96
    # The editor's probe refuses a stream without all four colour tags, and the encoder takes them
    # from the pictures, not from the output options of _BT709.
    tags = "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv"
    source = _clip(
        pair[0],
        tmp_path / "indexed.mp4",
        pictures=_counter_frames(count),
        rate=rate,
        video=_BT709,
        filters=tags if filters is None else f"{tags},{filters}",
        output=output,
    )
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=pair[0],
        ffprobe_path=pair[1],
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: int(time.time() * 1000),
    )
    facts = probe_authoring_video_facts(source, adapter, time.monotonic() + 60.0)
    assert [row.frame_index for row in facts.landmarks] == list(range(count))
    if filters is not None:
        rows = facts.landmarks
        steps = {after.pts - before.pts for before, after in zip(rows, rows[1:], strict=False)}
        assert len(steps) > 1

    for named in (
        tuple(range(PIN_FRAMES)),
        tuple(range(count - PIN_FRAMES, count)),
        # A renderer mapping names a picture twice where the source is slower than the output.
        tuple(20 + slot * 4 // 5 for slot in range(PIN_FRAMES)),
    ):
        read = reader.read_named_window(
            source,
            pictures=named,
            sound_start=None,
            width=WIDTH,
            height=HEIGHT,
            deadline=time.monotonic() + 60.0,
        )
        assert _numbers(read) == list(named)


def test_a_converted_videos_pictures_are_named_by_its_own_timing_rows(
    pair: tuple[Path, Path], reader: media.BoundaryExcerptReader, tmp_path: Path
) -> None:
    # A video the editor cannot admit as it is, is worked on as the product's converted copy.
    count = 96
    original = _clip(
        pair[0], tmp_path / "untagged.mp4", pictures=_counter_frames(count), rate=NTSC_FILM
    )
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=pair[0],
        ffprobe_path=pair[1],
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: int(time.time() * 1000),
    )
    output = create_output_lease(adapter._scratch_root, suffix=".mp4")
    try:
        adapter.normalize_generated_authoring_source(
            source_path=original.resolve(),
            output=output,
            deadline=time.monotonic() + 120.0,
            unspecified_colour=frozenset(
                {"color_range", "color_space", "color_primaries", "color_transfer"}
            ),
        )

        facts = probe_authoring_video_facts(output.path, adapter, time.monotonic() + 60.0)

        assert [row.frame_index for row in facts.landmarks] == list(range(count))
        windows = (range(PIN_FRAMES), range(count - PIN_FRAMES, count))
        for named in (tuple(window) for window in windows):
            read = reader.read_named_window(
                output.path,
                pictures=named,
                sound_start=None,
                width=WIDTH,
                height=HEIGHT,
                deadline=time.monotonic() + 60.0,
            )
            assert _numbers(read) == list(named)
    finally:
        output.release()
