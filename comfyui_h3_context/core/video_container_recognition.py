"""Finite identity-only refusals; native video loading owns stream recognition and decoding."""

from typing import Literal

MAX_VIDEO_HEADER_BYTES = 64

_AUDIO_BRANDS = frozenset((b"M4A ", b"M4B ", b"M4P "))
_NON_MEDIA_SIGNATURES = (
    bytes.fromhex("89504e470d0a1a0a"),  # pragma: allowlist secret (public PNG)
    bytes.fromhex("ffd8ff"),
    b"BM",
    bytes.fromhex("504b0304"),
    bytes.fromhex("504b0506"),
    bytes.fromhex("504b0708"),
    bytes.fromhex("1f8b"),
    bytes.fromhex("377abcaf271c"),
    bytes.fromhex("526172211a07"),
    b"MZ",
    bytes.fromhex("7f454c46"),
    b"%PDF-",
    b"{\\rtf",
    bytes.fromhex("d0cf11e0a1b11ae1"),
)


def classify_video_header(header: bytes) -> Literal["audio_only", "non_media", "native"]:
    # CRITICAL: this is a finite refusal proof, not a video allowlist. Unknown, mixed or
    # incomplete containers must reach native; searching beyond the cap can reject valid media.
    prefix = header[:MAX_VIDEO_HEADER_BYTES]
    if (
        len(prefix) >= 12 and prefix[:4] == b"RIFF" and prefix[8:12] == b"WAVE"
    ) or prefix.startswith((b"fLaC", b"ID3")):
        return "audio_only"
    if (
        len(prefix) >= 4
        and prefix[0] == 0xFF
        and prefix[1] & 0xE0 == 0xE0
        and (prefix[1] >> 3) & 3 != 1
        and (prefix[1] >> 1) & 3 != 0
        and 1 <= prefix[2] >> 4 <= 14
        and (prefix[2] >> 2) & 3 != 3
    ):
        return "audio_only"
    if len(prefix) >= 16 and prefix[4:8] == b"ftyp":
        size = int.from_bytes(prefix[:4], "big")
        if 16 <= size <= len(prefix) and (size - 16) % 4 == 0:
            brands = (prefix[8:12], *(prefix[i : i + 4] for i in range(16, size, 4)))
            if all(brand in _AUDIO_BRANDS for brand in brands):
                return "audio_only"
    if prefix.startswith(_NON_MEDIA_SIGNATURES):
        return "non_media"
    return "native"
