"""Read 39 pictures and their sound from either edge of a video the user already has ( D7).

A longer video can start from the end of such a video, so its last 39 pictures on the 24 fps grid,
and the 1.625 s of sound under them, are read into the shape a generated segment's tail has. The
``start`` edge reads the first ones, for a transition into the video (````).

Every command runs on the exact pinned FFmpeg pair, under the closed input lists of
``core.authoring_reference_input``, with exact byte counts. Pictures and samples stay in memory,
and no name or path of the user's file enters an error.

CRITICAL: the input lists are the reference conversion's own. Never widen
``qualified_ffmpeg_capability()`` for a user's file (its fingerprint keys Production's pins), and
never read a user's file under the qualified lists.
"""

from __future__ import annotations

import json
import math
import time
from array import array
from bisect import bisect_right
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction
from pathlib import Path
from typing import Final, Literal

from ..core.authoring_reference_input import (
    REFERENCE_INPUT_AUDIO_DECODERS,
    REFERENCE_INPUT_DEMUXERS,
    REFERENCE_INPUT_VIDEO_DECODERS,
    REFERENCE_SNIFF_BYTES,
    reference_probe_refusal_code,
)
from ..core.av_reconstruction import qualified_ffmpeg_capability
from ..core.length import FPS
from ..core.safe_paths import UnsafePathError, _native_io_path
from ..core.sequence_continuation import (
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    SAMPLE_RATE,
    TAIL_FRAME_CHANNELS,
)
from .av_reconstruction_media import hdr_or_wide_gamut_source, standard_definition_source
from .executable_admission import ExecutableAdmissionError, pin_exact_executable
from .media_subprocess import (
    CancellationProbe,
    MediaProcessInvocation,
    ProcessStatus,
    SubprocessMediaRunner,
)

#: The window both edges read: the pin of a continuation join, 39 pictures at 24 fps.
WINDOW_SECONDS: Final = Fraction(PIN_FRAMES, FPS)
#: A picture that begins within this much after a slot's time is the one on screen there.
#: CRITICAL: millisecond time bases (WebM, Matroska) need both halves of it. A picture's own time
#: is rounded by up to 0.5 ms, and the window's start by up to about 1.2 ms more, because it is
#: counted back from an end that carries a rounded duration. With 1 ms, a start that came out 1 ms
#: early repeated the picture before and dropped the last one.
_TOLERANCE: Final = Fraction(2, 1000)
#: How far before the first wanted picture the decoder is told to seek.
_SEEK_LEAD: Final = Fraction(1, 2)
_STORED_CHANNELS: Final = 2
#: One limit for a whole call, not one for each process: the browser stops waiting at 60 s.
_FACTS_LIMIT_SECONDS: Final = 20.0
_WINDOW_LIMIT_SECONDS: Final = 30.0
_MAX_FACTS_BYTES: Final = 1024 * 1024
#: One short JSON row per picture: room for several hours of video.
_MAX_PACKET_BYTES: Final = 32 * 1024 * 1024
_MAX_STDERR_BYTES: Final = 256 * 1024
_INPUT_CODECS: Final = tuple(
    dict.fromkeys((*REFERENCE_INPUT_VIDEO_DECODERS, *REFERENCE_INPUT_AUDIO_DECODERS))
)
_INPUT_LISTS: Final = (
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    ",".join(REFERENCE_INPUT_DEMUXERS),
    "-codec_whitelist",
    ",".join(_INPUT_CODECS),
)
#: The stream's matrix tag, as the name the scale filter takes.
_MATRICES: Final = {
    "bt709": "bt709",
    "fcc": "fcc",
    "bt470bg": "bt601",
    "smpte170m": "smpte170m",
    "smpte240m": "smpte240m",
    "bt2020nc": "bt2020",
    "bt2020c": "bt2020",
}

Edge = Literal["start", "end"]


class BoundaryExcerptMediaError(RuntimeError):
    """A closed code: ``media_tools_unavailable``, ``source_unavailable``,
    ``reference_container_unsupported``, ``reference_codec_unsupported``,
    ``opening_source_colour_unsupported``, ``opening_source_too_short``, ``input_too_large``,
    ``decode_failed``, ``cancelled`` or ``invalid_request``."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True, slots=True)
class BoundaryFacts:
    """What a video looks like as it is shown: square pixels, turned the way the file says."""

    width: int
    height: int
    duration_seconds: float
    has_sound: bool


@dataclass(frozen=True, slots=True)
class BoundaryWindow:
    """The window in the layout the tail store keeps.

    ``frames`` is 39 x height x width x 3 bytes of uint8 RGB. ``pcm`` is fp32 at 32 kHz, one whole
    channel after the other (not interleaved), and is empty with ``channels`` 0 when the video has
    no sound track.
    """

    width: int
    height: int
    frames: bytes
    pcm: bytes
    channels: int
    facts: BoundaryFacts


@dataclass(frozen=True, slots=True)
class _Video:
    index: int
    time_base: Fraction
    display_width: Fraction
    display_height: Fraction
    matrix: str
    colour_range: str
    audio_index: int | None
    audio_channels: int


@dataclass(frozen=True, slots=True)
class _Scan:
    video: _Video
    #: Presentation times of the shown pictures, in the stream's ticks, ascending and distinct.
    ticks: tuple[int, ...]
    #: When the last shown picture leaves the screen, in seconds.
    end: Fraction
    facts: BoundaryFacts


def _require(condition: object, code: str) -> None:
    if not condition:
        raise BoundaryExcerptMediaError(code)


def _ratio(value: object) -> Fraction:
    """``n:d`` or ``n/d`` as a positive ratio; 1 when the file does not say (``0:1``, absent)."""

    parts = str(value).replace(":", "/").split("/")
    if len(parts) == 2 and all(part.isdigit() and int(part) > 0 for part in parts):
        return Fraction(int(parts[0]), int(parts[1]))
    return Fraction(1)


def _quarter_turned(stream: dict[str, object]) -> bool:
    rows = stream.get("side_data_list")
    for row in rows if isinstance(rows, list) else ():
        rotation = row.get("rotation") if isinstance(row, dict) else None
        if isinstance(rotation, (int, float)):
            return round(rotation) % 180 == 90
    return False


def _source_video(payload: bytes) -> _Video:
    """The first real video stream and the first audio stream, refused unless both can be read."""

    streams = json.loads(payload).get("streams", [])
    videos = [
        row
        for row in streams
        if row.get("codec_type") == "video" and not row.get("disposition", {}).get("attached_pic")
    ]
    _require(videos, "reference_codec_unsupported")
    video = videos[0]
    audio = next((row for row in streams if row.get("codec_type") == "audio"), None)
    readable = video.get("codec_name") in REFERENCE_INPUT_VIDEO_DECODERS and (
        audio is None or audio.get("codec_name") in REFERENCE_INPUT_AUDIO_DECODERS
    )
    _require(readable, "reference_codec_unsupported")
    width, height = video.get("width"), video.get("height")
    sized = type(width) is int and type(height) is int and width > 0 and height > 0
    _require(sized, "decode_failed")
    only_video = json.dumps({"streams": [video]}).encode("utf-8")
    _require(not hdr_or_wide_gamut_source(only_video), "opening_source_colour_unsupported")
    matrix = video.get("color_space")
    if matrix in (None, "unknown"):
        # The reading gives untagged material: BT.601 below 720 lines, BT.709 from there.
        matrix = "smpte170m" if standard_definition_source(only_video) else "bt709"
    colour_range = video.get("color_range")
    if colour_range not in ("pc", "tv"):
        colour_range = "pc" if str(video.get("pix_fmt", "")).startswith("yuvj") else "tv"
    display = (Fraction(width) * _ratio(video.get("sample_aspect_ratio")), Fraction(height))
    if _quarter_turned(video):
        display = (display[1], display[0])
    channels = audio.get("channels") if audio is not None else 0
    _require(audio is None or (type(channels) is int and channels > 0), "decode_failed")
    return _Video(
        index=int(video["index"]),
        time_base=_ratio(video.get("time_base")),
        display_width=display[0],
        display_height=display[1],
        matrix=_MATRICES.get(str(matrix), "auto"),
        colour_range=str(colour_range),
        audio_index=None if audio is None else int(audio["index"]),
        audio_channels=int(channels or 0),
    )


def _shown_pictures(payload: bytes, time_base: Fraction) -> tuple[tuple[int, ...], Fraction]:
    """Presentation times of the shown pictures, and when the last one leaves the screen.

    IMPORTANT: the container's duration is never used for this. It is often the sound's, which would
    move the window past the last picture.
    """

    spans: dict[int, int | None] = {}
    for row in json.loads(payload).get("packets", []):
        # A discarded packet (an edit list's lead-in or cut tail) is decoded but never shown.
        if "D" in str(row.get("flags", "")):
            continue
        pts, span = row.get("pts"), row.get("duration")
        _require(type(pts) is int, "decode_failed")
        spans[pts] = span if type(span) is int and span > 0 else None
    _require(spans, "opening_source_too_short")
    ticks = tuple(sorted(spans))
    last = spans[ticks[-1]]
    if last is None:
        # WebM from a browser recorder states no duration: take the usual step between pictures.
        steps = sorted(after - before for before, after in zip(ticks, ticks[1:], strict=False))
        last = steps[len(steps) // 2] if steps else max(1, round(Fraction(1, FPS) / time_base))
    return ticks, (ticks[-1] + last) * time_base


def _slot_pictures(ticks: Sequence[int], time_base: Fraction, start: Fraction) -> tuple[int, ...]:
    """For each of the 39 slots, the index of the picture on screen at ``start + slot / 24``."""

    chosen = []
    for slot in range(PIN_FRAMES):
        latest = math.floor((start + Fraction(slot, FPS) + _TOLERANCE) / time_base)
        chosen.append(max(0, bisect_right(ticks, latest) - 1))
    return tuple(chosen)


def _selection(ticks: Sequence[int], time_base: Fraction, wanted: Sequence[int]) -> str:
    """A ``select`` expression that keeps exactly the pictures at the ``wanted`` indices.

    CRITICAL: pictures are named by their own times, bounded at the midpoints to their neighbours,
    never by a frame count after the seek. A picture the decoder drops then makes the output one
    short and is refused; counted by number, every later picture would silently move up one.
    """

    runs: list[list[int]] = []
    for index in wanted:
        if runs and index == runs[-1][1] + 1:
            runs[-1][1] = index
        else:
            runs.append([index, index])
    terms = []
    for first, last in runs:
        low = (
            Fraction(ticks[first - 1] + ticks[first], 2) * time_base
            if first
            else ticks[first] * time_base - _TOLERANCE
        )
        high = (
            Fraction(ticks[last] + ticks[last + 1], 2) * time_base
            if last + 1 < len(ticks)
            else ticks[last] * time_base + _TOLERANCE
        )
        terms.append(f"between(t,{float(low):.9f},{float(high):.9f})")
    return "+".join(terms)


def _even_down(value: Fraction | float) -> int:
    return max(2, 2 * math.floor(value / 2))


def _even_up(value: Fraction) -> int:
    return max(2, 2 * math.ceil(value / 2))


def _window_size(
    video: _Video, bound_width: int, bound_height: int, canvas: tuple[int, int] | None
) -> tuple[int, int]:
    """The canvas, or else the video's own size; either reduced to the bound's area, edges even."""

    width: Fraction | float = video.display_width if canvas is None else Fraction(canvas[0])
    height: Fraction | float = video.display_height if canvas is None else Fraction(canvas[1])
    area = bound_width * bound_height
    if width * height > area:
        factor = math.sqrt(area / float(width * height))
        width, height = float(width) * factor, float(height) * factor
    return _even_down(width), _even_down(height)


def _cover_size(video: _Video, width: int, height: int) -> tuple[int, int]:
    """The size that covers ``width`` x ``height`` in the video's own shape, before the crop."""

    factor = max(width / video.display_width, height / video.display_height)
    return (
        max(width, _even_up(video.display_width * factor)),
        max(height, _even_up(video.display_height * factor)),
    )


def _planar_stereo(body: bytes, channels: int) -> bytes:
    """Interleaved fp32 as the store keeps it: 52,000 left samples, then 52,000 right samples.

    A short read is padded with silence: a sound track may end before the pictures do.
    """

    samples = array("f")
    samples.frombytes(body)
    sides = (samples, samples) if channels == 1 else (samples[0::2], samples[1::2])
    silence = bytes(PIN_SAMPLES * PCM_BYTES_PER_SAMPLE)
    return b"".join((side.tobytes() + silence)[: len(silence)] for side in sides)


class BoundaryExcerptReader:
    """Read a video's facts, or the 39-picture window at one of its edges, on the pinned pair."""

    def __init__(
        self,
        ffmpeg_path: Path,
        ffprobe_path: Path,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._clock = clock
        capability = qualified_ffmpeg_capability()
        self._tools = {
            "ffmpeg": (ffmpeg_path, capability.ffmpeg_sha256.lower()),
            "ffprobe": (ffprobe_path, capability.ffprobe_sha256.lower()),
        }
        for path, digest in self._tools.values():
            _require(isinstance(path, Path) and path.is_absolute(), "media_tools_unavailable")
            try:
                with pin_exact_executable(path, digest):
                    pass
            except (ExecutableAdmissionError, OSError):
                raise BoundaryExcerptMediaError("media_tools_unavailable") from None
        self._runner = SubprocessMediaRunner()

    def inspect(self, source: Path) -> BoundaryFacts:
        """The video's facts, refused here when its window could not be read later."""

        return self._scan(source, self._clock() + _FACTS_LIMIT_SECONDS).facts

    def read_boundary_window(
        self,
        source: Path,
        *,
        edge: Edge,
        bound_width: int,
        bound_height: int,
        canvas: tuple[int, int] | None = None,
    ) -> BoundaryWindow:
        """The 39 pictures and the sound at one edge of ``source``.

        With a ``canvas`` the pictures fill it, centre-cropped; without one they keep the video's
        own shape. Either size is reduced to the area of ``bound_width`` x ``bound_height``.
        """

        _require(edge in ("start", "end"), "invalid_request")
        sizes = (bound_width, bound_height, *(canvas or ()))
        _require(all(type(value) is int and value >= 2 for value in sizes), "invalid_request")
        deadline = self._clock() + _WINDOW_LIMIT_SECONDS
        scan = self._scan(source, deadline)
        video = scan.video
        start = scan.ticks[0] * video.time_base if edge == "start" else scan.end - WINDOW_SECONDS
        width, height = _window_size(video, bound_width, bound_height, canvas)
        slots = _slot_pictures(scan.ticks, video.time_base, start)
        cover_width, cover_height = _cover_size(video, width, height)
        frames = self._pictures(
            source,
            scan,
            slots,
            (cover_width, cover_height),
            f",crop=w={width}:h={height}",
            (width, height),
            deadline,
        )
        pcm = self._sound(source, video, start, deadline)
        return BoundaryWindow(
            width=width,
            height=height,
            frames=frames,
            pcm=pcm,
            channels=_STORED_CHANNELS if pcm else 0,
            facts=scan.facts,
        )

    def read_named_window(
        self,
        source: Path,
        *,
        pictures: Sequence[int],
        sound_start: Fraction | None,
        width: int,
        height: int,
        deadline: float,
        cancellation: CancellationProbe | None = None,
    ) -> BoundaryWindow:
        """The 39 pictures the caller names by index, and the sound from ``sound_start``.

        ``pictures`` are indices into the video's shown pictures in time order, as the editor's
        landmarks count them; a picture may be named twice. They are scaled to exactly ``width`` x
        ``height``, each edge on its own, with no crop. ``sound_start`` is in the file's own
        seconds; ``None`` reads no sound. ``deadline`` is on this reader's clock and covers the
        whole call.
        """

        _require(
            isinstance(pictures, Sequence)
            and len(pictures) == PIN_FRAMES
            and all(type(index) is int and index >= 0 for index in pictures)
            and all(before <= after for before, after in zip(pictures, pictures[1:], strict=False)),
            "invalid_request",
        )
        _require(
            all(type(value) is int and value >= 2 for value in (width, height))
            and (sound_start is None or isinstance(sound_start, Fraction)),
            "invalid_request",
        )
        scan = self._scan(source, deadline, cancellation)
        # An index past the file's own pictures means the caller counted another file.
        _require(pictures[-1] < len(scan.ticks), "decode_failed")
        frames = self._pictures(
            source,
            scan,
            tuple(pictures),
            (width, height),
            "",
            (width, height),
            deadline,
            cancellation,
        )
        pcm = (
            b""
            if sound_start is None
            else self._sound(source, scan.video, sound_start, deadline, cancellation)
        )
        return BoundaryWindow(
            width=width,
            height=height,
            frames=frames,
            pcm=pcm,
            channels=_STORED_CHANNELS if pcm else 0,
            facts=scan.facts,
        )

    def _scan(
        self, source: Path, deadline: float, cancellation: CancellationProbe | None = None
    ) -> _Scan:
        try:
            present = (
                isinstance(source, Path)
                and source.is_absolute()
                and _native_io_path(source).is_file()
            )
        except (OSError, UnsafePathError):
            present = False
        _require(present, "source_unavailable")
        described = self._run(
            "ffprobe",
            (
                *_INPUT_LISTS,
                "-show_entries",
                "stream=index,codec_type,codec_name,width,height,pix_fmt,sample_aspect_ratio,"
                "color_range,color_space,color_primaries,color_transfer,time_base,channels:"
                "stream_disposition=attached_pic:stream_side_data=rotation",
                "-of",
                "json",
                "-i",
                str(source),
            ),
            _MAX_FACTS_BYTES,
            deadline,
            cancellation=cancellation,
        )
        if described is None:
            raise BoundaryExcerptMediaError(self._unreadable(source))
        video = _source_video(described)
        listed = self._run(
            "ffprobe",
            (
                *_INPUT_LISTS,
                "-select_streams",
                str(video.index),
                "-show_entries",
                "packet=pts,duration,flags",
                "-of",
                "json=compact=1",
                "-i",
                str(source),
            ),
            _MAX_PACKET_BYTES,
            deadline,
            overflow="input_too_large",
            cancellation=cancellation,
        )
        if listed is None:
            raise BoundaryExcerptMediaError("decode_failed")
        ticks, end = _shown_pictures(listed, video.time_base)
        length = end - ticks[0] * video.time_base
        _require(length >= WINDOW_SECONDS - _TOLERANCE, "opening_source_too_short")
        facts = BoundaryFacts(
            width=round(video.display_width),
            height=round(video.display_height),
            duration_seconds=float(length),
            has_sound=video.audio_index is not None,
        )
        return _Scan(video=video, ticks=ticks, end=end, facts=facts)

    def _unreadable(self, source: Path) -> str:
        try:
            with _native_io_path(source).open("rb") as handle:
                head = handle.read(REFERENCE_SNIFF_BYTES)
        except (OSError, UnsafePathError):
            return "source_unavailable"
        return reference_probe_refusal_code(head)

    def _pictures(
        self,
        source: Path,
        scan: _Scan,
        slots: tuple[int, ...],
        scaled: tuple[int, int],
        crop: str,
        size: tuple[int, int],
        deadline: float,
        cancellation: CancellationProbe | None = None,
    ) -> bytes:
        """The pictures at ``slots``, scaled to ``scaled``, then ``crop``; each is ``size``."""

        video = scan.video
        wanted = sorted(set(slots))
        width, height = size
        graph = (
            f"select='{_selection(scan.ticks, video.time_base, wanted)}',"
            f"scale=w={scaled[0]}:h={scaled[1]}:in_color_matrix={video.matrix}"
            f":in_range={video.colour_range}:flags=bicubic,"
            f"format=rgb24{crop}"
        )
        # CRITICAL: `-copyts` with `-noaccurate_seek` keeps the file's own times on every picture,
        # which the selection names. Without either one the times restart at the seek point and the
        # expression picks other pictures, or none.
        seek: tuple[str, ...] = ()
        lead = scan.ticks[wanted[0]] * video.time_base - _SEEK_LEAD
        if lead > scan.ticks[0] * video.time_base:
            seek = ("-noaccurate_seek", "-seek_timestamp", "1", "-ss", f"{float(lead):.6f}")
        frame_bytes = width * height * TAIL_FRAME_CHANNELS
        expected = frame_bytes * len(wanted)
        body = self._run(
            "ffmpeg",
            (
                "-nostdin",
                "-copyts",
                *seek,
                *_INPUT_LISTS,
                "-i",
                str(source),
                "-map",
                f"0:{video.index}",
                "-an",
                "-sn",
                "-dn",
                "-vf",
                graph,
                "-fps_mode",
                "passthrough",
                "-frames:v",
                str(len(wanted)),
                "-c:v",
                "rawvideo",
                "-f",
                "rawvideo",
                "pipe:1",
            ),
            expected,
            deadline,
            cancellation=cancellation,
        )
        # IMPORTANT: an exact length. A missing picture would shift the ones after it.
        if body is None or len(body) != expected:
            raise BoundaryExcerptMediaError("decode_failed")
        if len(wanted) == PIN_FRAMES and tuple(wanted) == slots:
            return body
        position = {index: number for number, index in enumerate(wanted)}
        view = memoryview(body)
        return b"".join(
            view[position[index] * frame_bytes : (position[index] + 1) * frame_bytes]
            for index in slots
        )

    def _sound(
        self,
        source: Path,
        video: _Video,
        start: Fraction,
        deadline: float,
        cancellation: CancellationProbe | None = None,
    ) -> bytes:
        """The window's sound as the store keeps it, or nothing when there is no sound track."""

        if video.audio_index is None:
            return b""
        # A mono track is decoded as it is and doubled here, so that its level is not changed.
        channels = 1 if video.audio_channels == 1 else _STORED_CHANNELS
        # Sample 0 is the file's time 0, so the window is a range of sample numbers. A window that
        # starts before time 0 (a rounded picture end can) begins with that much silence.
        first = round(start * SAMPLE_RATE)
        silent, skip = max(0, -first), max(0, first)
        wanted = PIN_SAMPLES - silent
        expected = wanted * channels * PCM_BYTES_PER_SAMPLE
        # CRITICAL: never seek for the sound. A seek drops a packet that starts before time 0, which
        # every Opus track has (its pre-skip): the first 20 ms came out silent, and the rest was
        # restamped to the container's milliseconds. The track is decoded from its beginning under
        # `-copyts`; `first_pts=0` pads a late start and trims what lies before time 0.
        body = self._run(
            "ffmpeg",
            (
                "-nostdin",
                "-copyts",
                *_INPUT_LISTS,
                "-i",
                str(source),
                "-map",
                f"0:{video.audio_index}",
                "-vn",
                "-sn",
                "-dn",
                "-af",
                f"aresample={SAMPLE_RATE}:async=1:first_pts=0,"
                f"aformat=sample_fmts=flt:channel_layouts={'mono' if channels == 1 else 'stereo'},"
                f"atrim=start_sample={skip}:end_sample={skip + wanted}",
                "-c:a",
                "pcm_f32le",
                "-f",
                "f32le",
                "pipe:1",
            ),
            expected,
            deadline,
            cancellation=cancellation,
        )
        if (
            body is None
            or len(body) > expected
            or len(body) % (channels * PCM_BYTES_PER_SAMPLE) != 0
        ):
            raise BoundaryExcerptMediaError("decode_failed")
        return _planar_stereo(bytes(silent * channels * PCM_BYTES_PER_SAMPLE) + body, channels)

    def _run(
        self,
        tool: Literal["ffmpeg", "ffprobe"],
        arguments: tuple[str, ...],
        max_bytes: int,
        deadline: float,
        *,
        overflow: str = "decode_failed",
        cancellation: CancellationProbe | None = None,
    ) -> bytes | None:
        """The process's standard output, or ``None`` when the tool itself refused its input.

        The process gets what is left of the call's time; with none left it is not started.
        """

        path, digest = self._tools[tool]
        try:
            # CRITICAL: the pin re-codes any RuntimeError raised inside it as a changed binary
            # unless the type is passed through; without this, running out of time would be
            # answered as `media_tools_unavailable`.
            with pin_exact_executable(path, digest, passthrough=(BoundaryExcerptMediaError,)):
                # Read after the digest check, which takes time of its own.
                remaining = deadline - self._clock()
                _require(remaining > 0, "decode_failed")
                invocation = MediaProcessInvocation(
                    tool=tool,
                    executable=str(path),
                    argv=(str(path), "-hide_banner", "-loglevel", "error", *arguments),
                    protocol_whitelist=("file",),
                    format_whitelist=REFERENCE_INPUT_DEMUXERS,
                    codec_whitelist=_INPUT_CODECS,
                    timeout_seconds=Decimal(str(remaining)),
                    max_stdout_bytes=max_bytes,
                    max_stderr_bytes=_MAX_STDERR_BYTES,
                )
                capture = self._runner.run(invocation, cancellation)
        except (ExecutableAdmissionError, OSError):
            raise BoundaryExcerptMediaError("media_tools_unavailable") from None
        if capture.status is ProcessStatus.OUTPUT_LIMIT:
            raise BoundaryExcerptMediaError(overflow)
        if capture.status is ProcessStatus.CANCELLED:
            raise BoundaryExcerptMediaError("cancelled")
        # IMPORTANT: only a tool that ran and refused its input answers `None`. A time-out or a
        # start failure says nothing about the file, so it must not be named as its codec.
        if capture.status is ProcessStatus.SPAWN_FAILED:
            raise BoundaryExcerptMediaError("media_tools_unavailable")
        if capture.status is ProcessStatus.FAILED and capture.cleanup_succeeded:
            return None
        if capture.status is not ProcessStatus.SUCCEEDED or not capture.cleanup_succeeded:
            raise BoundaryExcerptMediaError("decode_failed")
        return capture.stdout


__all__ = [
    "WINDOW_SECONDS",
    "BoundaryExcerptMediaError",
    "BoundaryExcerptReader",
    "BoundaryFacts",
    "BoundaryWindow",
    "Edge",
]
