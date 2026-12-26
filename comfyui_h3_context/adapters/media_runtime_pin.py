"""Data-only display and recovery pins for the supported user-provided media tools."""

from __future__ import annotations

from dataclasses import dataclass

from ..core.media_host_class import HostClass
from ..core.media_tool_pins import MediaToolPin, media_tool_pin

# The release tag, the archive facts and the executable digests live in `core.media_tool_pins`, one
# row per host class; this module only shapes a row for the setup card and the recovery code.


@dataclass(frozen=True, slots=True)
class RuntimeMember:
    published_name: str
    sha256: str
    executable: bool


@dataclass(frozen=True, slots=True)
class MediaRuntimePin:
    profile_component: str
    release_page_url: str
    source_label: str
    license_name: str
    archive_filename: str
    archive_bytes: int
    archive_sha256: str
    retained: tuple[RuntimeMember, ...]


def _member(row: MediaToolPin, published_name: str, executable: bool) -> RuntimeMember:
    digest = ""
    if executable:
        leaf = published_name.rsplit("/", 1)[-1]
        digest = (row.ffmpeg_sha256 if leaf == row.ffmpeg_name else row.ffprobe_sha256).casefold()
    return RuntimeMember(published_name, digest, executable)


def media_runtime_pin(host: HostClass | None = None) -> MediaRuntimePin:
    row = media_tool_pin(host)
    return MediaRuntimePin(
        row.profile_component,
        row.release_page_url,
        row.source_label,
        row.license_expression,
        row.archive_filename,
        row.archive_bytes,
        row.archive_sha256,
        tuple(_member(row, name, executable) for name, executable in row.retained_members),
    )
