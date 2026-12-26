"""Join a film's cut segments without encoding the picture a second time.

Each segment of a native-profile film is already encoded once, by the product's own crop. The
join reads the pictures through a list of the segment files and copies their packets; the sound
is cut to each segment's sample count and encoded once, as before. This module holds the list
text, the command arguments, the reader of the segments' H.264 parameter sets and the rule that
admits the copy. It starts no process and writes no file.

The clip editor's renderer never joins a film, so this module is not part of its qualified sources.
"""

from __future__ import annotations

import os
import re
import struct
from collections.abc import Iterator, Sequence
from fractions import Fraction
from pathlib import Path
from typing import BinaryIO, Final

from ..core.av_reconstruction import (
    AVMediaDescriptor,
    AVRational,
    AVTargetProfile,
    is_native_av_target_profile,
)
from ..core.safe_paths import _native_io_path

# The one command that reads a list has its own closed whitelists. The qualified capability stays as
# it is, so its fingerprint and every stored receipt stay valid.
FILM_LIST_PROTOCOL_WHITELIST: Final = ("file",)
FILM_LIST_FORMAT_WHITELIST: Final = ("concat", "mov")
FILM_LIST_CODEC_WHITELIST: Final = ("h264", "aac")
# The largest index of a segment the reader reads. A ten-minute segment needs well under 1 MiB.
MAX_MOVIE_BOX_BYTES: Final = 16 * 1024 * 1024
_MAX_PARAMETER_SET_BYTES: Final = 64 * 1024
_MAX_BOXES: Final = 4096
_VISUAL_SAMPLE_ENTRY_BYTES: Final = 78

FILM_COPY_REFUSALS: Final = (
    "profile_not_native",
    "segment_facts",
    "parameter_sets_unreadable",
    "parameter_sets_differ",
    "list_name",
    "copy_failed",
    "copy_refused",
    "copy_not_moved",
)

_ENTRY_NAME: Final = re.compile(r"\.\./h3-media-[a-z0-9_]{1,32}/artifact\.media", re.ASCII)


def film_list_entry_name(segment_path: Path, list_path: Path) -> str | None:
    """The list's name of one staged segment, or None when it has no admissible name.

    Both files lie in their own lease below one scratch root, so the name is relative to the list.
    The closed pattern replaces the demuxer's safe mode, which refuses a name that starts with "..".
    """

    if os.path.normcase(str(segment_path.parent.parent)) != os.path.normcase(
        str(list_path.parent.parent)
    ):
        return None
    name = f"../{segment_path.parent.name}/{segment_path.name}"
    return name if _ENTRY_NAME.fullmatch(name) else None


def film_list_text(
    names: Sequence[str], segment_frames: Sequence[int], frame_rate: Fraction
) -> str:
    """The list that gives the joined picture: one entry and one exact duration per segment."""

    # IMPORTANT: declare the video stream only. A list that also exposes the segments' sound
    # starts it 1024 AAC priming samples early; FFmpeg then shifts the whole list input so that
    # its earliest time is zero, the picture starts 32 ms late and the exact-output check refuses
    # the film.
    lines = ["ffconcat version 1.0", "stream", "exact_stream_id 0x1"]
    frames_so_far = 0
    start = 0
    for name, frames in zip(names, segment_frames, strict=True):
        frames_so_far += frames
        # Differences of cumulative starts, so that rounding to a microsecond cannot accumulate.
        end = round(Fraction(frames_so_far * 1_000_000) / frame_rate)
        duration = end - start
        start = end
        lines.append(f"file {name}")
        lines.append(f"duration {duration // 1_000_000}.{duration % 1_000_000:06d}")
    return "".join(f"{line}\n" for line in lines)


def film_join_arguments(
    executable: str,
    inputs: Sequence[Path],
    list_path: Path,
    output_path: Path,
    *,
    segment_samples: Sequence[int],
    target: AVTargetProfile,
) -> tuple[str, ...]:
    """One process: the segments give the sound, the list gives the picture, which is copied."""

    # FFmpeg applies a whitelist to the next input only, so every input carries its own.
    guard: tuple[str, ...] = ("-protocol_whitelist", "file", "-format_whitelist", "mov")
    guard += ("-codec_whitelist", ",".join(FILM_LIST_CODEC_WHITELIST))
    argv = [executable, "-hide_banner", "-loglevel", "error", "-nostdin"]
    for path in inputs:
        argv.extend((*guard, "-i", str(path)))
    argv.extend(
        (
            "-protocol_whitelist",
            ",".join(FILM_LIST_PROTOCOL_WHITELIST),
            "-format_whitelist",
            ",".join(FILM_LIST_FORMAT_WHITELIST),
            "-codec_whitelist",
            ",".join(FILM_LIST_CODEC_WHITELIST),
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(list_path),
        )
    )
    # The sound chain is today's join without its picture part, so the encoded packets are equal.
    prepared = "".join(
        f"[{index}:a:0]atrim=end_sample={samples},asetpts=N/SR/TB[a{index}];"
        for index, samples in zip(range(len(inputs)), segment_samples, strict=True)
    )
    labels = "".join(f"[a{index}]" for index in range(len(inputs)))
    graph = (
        f"{prepared}{labels}concat=n={len(inputs)}:v=0:a=1[concat_a];"
        f"[concat_a]atrim=end_sample={sum(segment_samples)},asetpts=N/SR/TB[a]"
    )
    argv.extend(
        (
            "-filter_complex",
            graph,
            "-map",
            f"{len(inputs)}:v:0",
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
            str(target.video_time_base.denominator),
            "-movflags",
            "+faststart",
            "-threads",
            "1",
            "-f",
            target.container,
            "-n",
            str(output_path),
        )
    )
    return tuple(argv)


def film_copy_refusal(
    target: AVTargetProfile,
    descriptors: Sequence[AVMediaDescriptor],
    emitted_frames: Sequence[int],
    parameter_sets: Sequence[bytes | None],
) -> str | None:
    """None when the segments' pictures may be copied into one track, else a closed reason code."""

    if not is_native_av_target_profile(target):
        return "profile_not_native"
    if not descriptors or not len(descriptors) == len(emitted_frames) == len(parameter_sets):
        return "segment_facts"
    for descriptor, frames in zip(descriptors, emitted_frames, strict=True):
        video = descriptor.video
        if video is None or not (
            video.codec == target.video_codec
            and video.width == target.width
            and video.height == target.height
            and video.pixel_format == target.pixel_format
            and video.color_range == target.color_range
            and video.color_space == target.color_space
            and video.color_primaries == target.color_primaries
            and video.color_transfer == target.color_transfer
            and video.rotation_degrees == target.rotation_degrees
            and video.frame_rate == target.frame_rate
            and video.time_base == target.video_time_base
            and video.start_time == AVRational(0, 1)
            and video.decoded_frame_count == frames
        ):
            return "segment_facts"
    if any(value is None for value in parameter_sets):
        return "parameter_sets_unreadable"
    # One track has one set of parameters. Segments of another encoder build could decode wrongly
    # without a wrong frame count, so a difference of one byte refuses the copy.
    if len(set(parameter_sets)) != 1:
        return "parameter_sets_differ"
    return None


class _Unreadable(Exception):
    """The file is not the plain layout this reader vouches for."""


def _boxes(payload: bytes) -> Iterator[tuple[bytes, bytes]]:
    """The boxes that fill ``payload`` exactly."""

    offset = 0
    count = 0
    while offset < len(payload):
        count += 1
        if count > _MAX_BOXES or len(payload) - offset < 8:
            raise _Unreadable
        size, kind = struct.unpack_from(">I4s", payload, offset)
        header = 8
        if size == 1:
            if len(payload) - offset < 16:
                raise _Unreadable
            size = struct.unpack_from(">Q", payload, offset + 8)[0]
            header = 16
        elif size == 0:
            size = len(payload) - offset
        if size < header or size > len(payload) - offset:
            raise _Unreadable
        yield kind, payload[offset + header : offset + size]
        offset += size


def _only(payload: bytes, wanted: bytes) -> bytes:
    found = [body for kind, body in _boxes(payload) if kind == wanted]
    if len(found) != 1:
        raise _Unreadable
    return found[0]


def _movie_box(stream: BinaryIO, length: int) -> bytes:
    """The body of the file's one movie box, found without reading the media data."""

    movie: bytes | None = None
    offset = 0
    count = 0
    while offset < length:
        count += 1
        if count > _MAX_BOXES:
            raise _Unreadable
        stream.seek(offset)
        head = stream.read(16)
        if len(head) < 8:
            raise _Unreadable
        size, kind = struct.unpack_from(">I4s", head, 0)
        header = 8
        if size == 1:
            if len(head) < 16:
                raise _Unreadable
            size = struct.unpack_from(">Q", head, 8)[0]
            header = 16
        elif size == 0:
            size = length - offset
        if size < header or size > length - offset:
            raise _Unreadable
        if kind == b"moov":
            if movie is not None or size - header > MAX_MOVIE_BOX_BYTES:
                raise _Unreadable
            stream.seek(offset + header)
            movie = stream.read(size - header)
            if len(movie) != size - header:
                raise _Unreadable
        offset += size
    if movie is None:
        raise _Unreadable
    return movie


def _video_parameter_sets(movie: bytes) -> bytes:
    media_boxes = [_only(body, b"mdia") for kind, body in _boxes(movie) if kind == b"trak"]
    video = [media for media in media_boxes if _only(media, b"hdlr")[8:12] == b"vide"]
    if len(video) != 1:
        raise _Unreadable
    description = _only(_only(_only(video[0], b"minf"), b"stbl"), b"stsd")
    # A full-box header, then the number of sample entries, then the entries.
    if len(description) < 8 or struct.unpack_from(">I", description, 4)[0] != 1:
        raise _Unreadable
    entry = _only(description[8:], b"avc1")
    parameter_sets = _only(entry[_VISUAL_SAMPLE_ENTRY_BYTES:], b"avcC")
    if not 0 < len(parameter_sets) <= _MAX_PARAMETER_SET_BYTES:
        raise _Unreadable
    return parameter_sets


def read_h264_parameter_sets(path: Path) -> bytes | None:
    """The bytes of the video track's ``avcC`` box, or None for a file this reader cannot read.

    Reading is bounded: top-level boxes are walked by their headers, and only the movie box is read
    whole. None never fails a film; it only means that the pictures are encoded as before.
    """

    try:
        native = _native_io_path(path)
        with native.open("rb") as stream:
            length = stream.seek(0, os.SEEK_END)
            return _video_parameter_sets(_movie_box(stream, length))
    except (_Unreadable, OSError, ValueError, struct.error):
        return None
