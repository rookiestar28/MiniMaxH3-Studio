"""The closed input allowlist of a reference-video conversion (stage D of the limits repair).

A reference video is converted into the qualified H.264/AAC profile before the editor uses it. The
shared qualified capability (`av_reconstruction.qualified_ffmpeg_capability`) lists only what
Production's reconstruction reads, and its fingerprint keys Production's pins and stored receipts.
This module therefore holds a separate, closed list of what a *conversion* may read as its input.

CRITICAL: never widen the qualified capability to admit a reference input, and never use these
lists for Production. A name added here changes what a user's own file may be decoded by, so each
one needs a measured decoder in the pinned build and, for a wide-gamut or HDR codec, a colour
ruling; an unmeasured pair stays out and is refused with a closed code.
"""

from __future__ import annotations

from typing import Final

#: Demuxer names. `mov` is the MP4 and QuickTime family; `matroska` and `webm` are one demuxer.
REFERENCE_INPUT_DEMUXERS: Final[tuple[str, ...]] = ("mov", "matroska", "webm")
#: Video decoders measured in the pinned build. HEVC, AV1 and ProRes wait for a colour ruling.
REFERENCE_INPUT_VIDEO_DECODERS: Final[tuple[str, ...]] = ("h264", "vp9")
#: Audio decoders measured in the pinned build.
REFERENCE_INPUT_AUDIO_DECODERS: Final[tuple[str, ...]] = ("aac", "pcm_s16le", "opus")

_EBML_MAGIC: Final = b"\x1a\x45\xdf\xa3"
_ISO_BOX_TYPES: Final = frozenset({b"ftyp", b"moov", b"mdat", b"free", b"wide", b"skip"})
#: Bytes a sniff reads; the file name is never consulted.
REFERENCE_SNIFF_BYTES: Final = 16


def reference_container_family(head: bytes) -> str | None:
    """Name the container family the first bytes show, or `None` when it is not one we read.

    This only tells a *codec* the pinned build does not decode inside a container we read from a
    container we do not read at all, so the refusal names the right cause. It decides nothing
    about admission: the probe does, under the whitelists above.
    """

    if type(head) is not bytes:
        return None
    if head.startswith(_EBML_MAGIC):
        return "matroska"
    if len(head) >= 8 and head[4:8] in _ISO_BOX_TYPES:
        return "mov"
    return None


def reference_probe_refusal_code(head: bytes) -> str:
    """The closed code of a reference video whose probe ran under the whitelists and failed.

    A container we read whose streams the probe still refused holds a codec this build does not
    decode; bytes of no container we read are a container we do not read, whatever the file's name
    says. A damaged file of a container we read is therefore called a codec refusal as well.

    IMPORTANT: capture (at selection) and `initialize` (at the claim) both call this one function,
    so a file the editor refuses to offer and a file `initialize` refuses name the same cause. It
    lives here, with the sniff it uses, because both adapters import this module and neither may
    import the other.
    """

    if reference_container_family(head) is not None:
        return "reference_codec_unsupported"
    return "reference_container_unsupported"
