"""Finite header refusals leave unknown media decoding to the native video loader."""

import importlib
from types import ModuleType

import pytest


def _recognition() -> ModuleType:
    return importlib.import_module("comfyui_h3_context.core.video_container_recognition")


def _ftyp(major: bytes, *compatible: bytes) -> bytes:
    payload = major + bytes(4) + b"".join(compatible)
    return (len(payload) + 8).to_bytes(4, "big") + b"ftyp" + payload


@pytest.mark.parametrize(
    "header",
    (
        pytest.param(b"RIFF" + bytes(4) + b"WAVE", id="wave"),
        pytest.param(b"fLaC", id="flac"),
        pytest.param(b"ID3", id="id3"),
        pytest.param(bytes.fromhex("fffb9064"), id="mpeg-audio"),
        pytest.param(_ftyp(b"M4A "), id="m4a-major"),
        pytest.param(_ftyp(b"M4B ", b"M4A "), id="m4b-audio-compatible"),
        pytest.param(_ftyp(b"M4P ", b"M4B ", b"M4A "), id="m4p-audio-compatible"),
    ),
)
def test_definite_audio_headers_are_classified_without_decoding(header: bytes) -> None:
    assert _recognition().classify_video_header(header) == "audio_only"


@pytest.mark.parametrize(
    "header",
    (
        pytest.param(
            bytes.fromhex("89504e470d0a1a0a"),  # pragma: allowlist secret (public PNG)
            id="png",
        ),
        pytest.param(bytes.fromhex("ffd8ff"), id="jpeg"),
        pytest.param(b"BM", id="bmp"),
        pytest.param(bytes.fromhex("504b0304"), id="zip-local"),
        pytest.param(bytes.fromhex("504b0506"), id="zip-empty"),
        pytest.param(bytes.fromhex("504b0708"), id="zip-spanned"),
        pytest.param(bytes.fromhex("1f8b"), id="gzip"),
        pytest.param(bytes.fromhex("377abcaf271c"), id="7zip"),
        pytest.param(bytes.fromhex("526172211a07"), id="rar"),
        pytest.param(b"MZ", id="pe"),
        pytest.param(bytes.fromhex("7f454c46"), id="elf"),
        pytest.param(b"%PDF-", id="pdf"),
        pytest.param(b"{\\rtf", id="rtf"),
        pytest.param(bytes.fromhex("d0cf11e0a1b11ae1"), id="ole"),
    ),
)
def test_only_listed_non_media_signatures_refuse(header: bytes) -> None:
    assert _recognition().classify_video_header(header) == "non_media"


@pytest.mark.parametrize(
    "header",
    (
        pytest.param(b"", id="empty"),
        pytest.param(b"RIF", id="truncated-wave"),
        pytest.param(b"RIFF" + bytes(4) + b"AVI ", id="avi"),
        pytest.param(b"fLa", id="truncated-flac"),
        pytest.param(b"ID", id="truncated-id3"),
        pytest.param(bytes.fromhex("fffb90"), id="truncated-mpeg"),
        pytest.param(bytes.fromhex("ffe89064"), id="reserved-mpeg-version"),
        pytest.param(bytes.fromhex("fff15080"), id="aac-sync-is-ambiguous"),
        pytest.param(bytes.fromhex("fffb0064"), id="free-bitrate-is-ambiguous"),
        pytest.param(bytes.fromhex("fffbf064"), id="reserved-bitrate"),
        pytest.param(bytes.fromhex("fffb9c64"), id="reserved-sample-rate"),
        pytest.param(b"OggS" + bytes(24), id="ogg-can-contain-theora"),
        pytest.param(b"GIF89a" + bytes(8), id="gif-can-be-animated"),
        pytest.param(b"RIFF" + bytes(4) + b"WEBP", id="webp-can-be-animated"),
        pytest.param(bytes.fromhex("1a45dfa3") + bytes(16), id="ebml"),
        pytest.param(_ftyp(b"isom", b"avc1"), id="video-brands"),
        pytest.param(_ftyp(b"M4A ", b"avc1"), id="audio-major-video-compatible"),
        pytest.param(_ftyp(b"avc1", b"M4A "), id="video-major-audio-compatible"),
        pytest.param(_ftyp(b"M4A ", b"isom"), id="audio-major-ambiguous-compatible"),
        pytest.param(_ftyp(b"M4A ", b"M4B ")[:-1], id="truncated-brand-box"),
        pytest.param(bytes.fromhex("00000001") + b"ftypM4A ", id="extended-size"),
        pytest.param(bytes.fromhex("00000000") + b"ftypM4A ", id="open-size"),
        pytest.param(bytes.fromhex("00000011") + b"ftypM4A " + bytes(5), id="partial-brand"),
        pytest.param(bytes(64) + b"ID3", id="refusal-past-header-cap"),
        pytest.param(b"new-native-format" + bytes(16), id="unknown-native-format"),
    ),
)
def test_ambiguous_unknown_and_short_headers_pass_to_native(header: bytes) -> None:
    assert _recognition().classify_video_header(header) == "native"


def test_header_cap_and_full_box_required_for_audio_only_brand_proof() -> None:
    recognition = _recognition()
    assert recognition.MAX_VIDEO_HEADER_BYTES == 64
    assert recognition.classify_video_header(_ftyp(b"M4A ", *([b"M4B "] * 12))) == "audio_only"
    # A video-compatible brand beyond the cap makes this whole box unproved, never audio-only.
    oversized_box = _ftyp(b"M4A ", *([b"M4B "] * 12), b"avc1")
    assert recognition.classify_video_header(oversized_box) == "native"


def test_minor_version_is_not_a_compatible_brand() -> None:
    header = _ftyp(b"M4A ", b"M4B ")
    assert _recognition().classify_video_header(header[:12] + b"avc1" + header[16:]) == "audio_only"
