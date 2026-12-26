"""The reference-input allowlist of a conversion leaves the qualified capability untouched."""

from __future__ import annotations

import time
from pathlib import Path

import pytest

from comfyui_h3_context.adapters.av_reconstruction_media import (
    AVMediaAdapterError,
    QualifiedAVMediaAdapter,
    ReferenceInputWhitelists,
)
from comfyui_h3_context.core import authoring_reference_input as allowlist
from comfyui_h3_context.core.av_reconstruction import qualified_ffmpeg_capability


def _adapter() -> QualifiedAVMediaAdapter:
    adapter = object.__new__(QualifiedAVMediaAdapter)
    adapter._ffprobe_path = Path("C:/media/ffprobe.exe").resolve()
    adapter._ffmpeg_path = Path("C:/media/ffmpeg.exe").resolve()
    return adapter


def _whitelist_of(argv: tuple[str, ...], flag: str) -> tuple[str, ...]:
    return tuple(argv[argv.index(flag) + 1].split(","))


def test_the_qualified_capability_keeps_its_own_lists() -> None:
    # D8: the shared capability keys Production's pins and receipts; stage D never edits it.
    capability = qualified_ffmpeg_capability()

    assert capability.demuxers == ("mov", "wav")
    assert capability.video_decoders == ("h264",)
    assert capability.audio_decoders == ("aac", "pcm_s16le")
    assert capability.input_containers == ("mp4",)


def test_the_reference_input_is_a_separate_closed_list() -> None:
    capability = qualified_ffmpeg_capability()

    assert set(capability.demuxers) - {"wav"} <= set(allowlist.REFERENCE_INPUT_DEMUXERS)
    assert {"matroska", "webm"} <= set(allowlist.REFERENCE_INPUT_DEMUXERS)
    assert set(capability.video_decoders) <= set(allowlist.REFERENCE_INPUT_VIDEO_DECODERS)
    assert set(capability.audio_decoders) <= set(allowlist.REFERENCE_INPUT_AUDIO_DECODERS)
    # Unmeasured or colour-unruled codecs stay out until a measurement admits them.
    for refused in ("hevc", "av1", "prores", "libdav1d", "vp8"):
        assert refused not in allowlist.REFERENCE_INPUT_VIDEO_DECODERS
    assert "vorbis" not in allowlist.REFERENCE_INPUT_AUDIO_DECODERS


def test_a_probe_reads_the_qualified_lists_unless_it_is_given_a_reference_input() -> None:
    capability = qualified_ffmpeg_capability()
    adapter = _adapter()
    deadline = time.monotonic() + 30.0

    plain = adapter._authoring_video_probe_invocation(Path("C:/x/a.mp4"), deadline=deadline)
    widened = adapter._authoring_video_probe_invocation(
        Path("C:/x/a.mp4"),
        deadline=deadline,
        reference_input=ReferenceInputWhitelists(
            demuxers=allowlist.REFERENCE_INPUT_DEMUXERS,
            video_decoders=allowlist.REFERENCE_INPUT_VIDEO_DECODERS,
            audio_decoders=allowlist.REFERENCE_INPUT_AUDIO_DECODERS,
        ),
    )

    assert _whitelist_of(plain.argv, "-format_whitelist") == capability.demuxers
    assert plain.format_whitelist == capability.demuxers
    assert _whitelist_of(plain.argv, "-codec_whitelist") == (
        *capability.video_decoders,
        *capability.audio_decoders,
    )
    assert _whitelist_of(widened.argv, "-format_whitelist") == allowlist.REFERENCE_INPUT_DEMUXERS
    assert widened.format_whitelist == allowlist.REFERENCE_INPUT_DEMUXERS
    assert set(_whitelist_of(widened.argv, "-codec_whitelist")) == {
        *allowlist.REFERENCE_INPUT_VIDEO_DECODERS,
        *allowlist.REFERENCE_INPUT_AUDIO_DECODERS,
    }
    assert capability.demuxers == ("mov", "wav")


@pytest.mark.parametrize(
    "fields",
    [
        {"demuxers": ()},
        {"video_decoders": ("h264", "h264")},
        {"audio_decoders": ("aac,opus",)},
        {"demuxers": ("",)},
    ],
)
def test_a_reference_input_must_be_a_bounded_list_of_plain_names(
    fields: dict[str, tuple[str, ...]],
) -> None:
    base = {"demuxers": ("mov",), "video_decoders": ("h264",), "audio_decoders": ("aac",)}
    with pytest.raises(AVMediaAdapterError):
        ReferenceInputWhitelists(**{**base, **fields})


@pytest.mark.parametrize(
    ("head", "family"),
    [
        (b"\x1a\x45\xdf\xa3\x01\x00\x00\x00", "matroska"),
        (b"\x00\x00\x00\x18ftypmp42", "mov"),
        (b"\x00\x00\x00\x08moov", "mov"),
        (b"RIFF\x00\x00\x00\x00WAVEfmt ", None),
        (b"plain text file", None),
        (b"", None),
    ],
)
def test_the_container_sniff_reads_bytes_and_never_the_name(
    head: bytes, family: str | None
) -> None:
    assert allowlist.reference_container_family(head) == family
