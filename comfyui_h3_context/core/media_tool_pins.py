"""One exact pinned media-tool pair per host class, as data.

Each row names the single build the product qualifies on that host class: the digests of the two
executables, the archive the user downloads, and when the build was made. The qualified FFmpeg
capability, the manual-setup block of the Media tools card and the resolver profile all read their
identity from the row, so a re-pin of one row is one edit here and never moves another row.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from .media_host_class import HostClass, running_host_class

# SECURITY: the executable digests are the admission gate. Neither a name, a directory nor a
# version string admits a pair; a row is only ever replaced by a re-pin that carries fresh
# evidence for that host class.


@dataclass(frozen=True, slots=True)
class MediaToolPin:
    host: HostClass
    profile_component: str
    distribution: str
    build_version: str
    license_expression: str
    ffmpeg_sha256: str
    ffprobe_sha256: str
    #: The upstream build date taken from the release tag (`YYYY-MM-DD`), for the age rule.
    pinned_build_date: str
    source_label: str
    release_page_url: str
    archive_filename: str
    archive_bytes: int
    archive_sha256: str
    #: The release host's own per-asset digest, recorded as independent confirmation.
    github_asset_digest: str
    ffmpeg_name: str
    ffprobe_name: str
    #: Members of the archive worth naming to the user: (published name, is an executable).
    retained_members: tuple[tuple[str, bool], ...]


_WINDOWS_TAG: Final = "autobuild-2026-11-30-12-45"
_WINDOWS_ARCHIVE_SHA256: Final = (
    "69f58130894c67902d03a475cc3faec8"  # pragma: allowlist secret
    "ed621118f803b32a954d430035762264"  # pragma: allowlist secret
)

_LINUX_TAG: Final = "autobuild-2026-11-30-12-45"
_LINUX_ARCHIVE_SHA256: Final = (
    "3bd3f0fbc19de29dc1ab395ca8539cd4"  # pragma: allowlist secret
    "f202d6a95be6a7ff7a8e2ddb966f92da"  # pragma: allowlist secret
)

_ARM64_TAG: Final = "autobuild-2026-11-30-12-45"
_WINDOWS_ARM64_ARCHIVE_SHA256: Final = (
    "2c33782b84f6f6693a6a850a0905cfe5"  # pragma: allowlist secret
    "70cc49016514c72c4c20b71ae52bfdd8"  # pragma: allowlist secret
)
_LINUX_ARM64_ARCHIVE_SHA256: Final = (
    "ecc3b94e08441bbb1d1ed4e1d27c6000"  # pragma: allowlist secret
    "d8f8e7069a74661db639b8228fce6fdd"  # pragma: allowlist secret
)

MEDIA_TOOL_PINS: Final[dict[HostClass, MediaToolPin]] = {
    HostClass.WINDOWS_X86_64: MediaToolPin(
        host=HostClass.WINDOWS_X86_64,
        profile_component=f"btbn-gpl-win64-{_WINDOWS_TAG}",
        distribution="btbn-win64-gpl",
        build_version=_WINDOWS_TAG,
        license_expression="GPL-3.0-or-later",
        ffmpeg_sha256=(
            "C093E1393774BB68B78C03FD719E63F5"  # pragma: allowlist secret
            "832AA2CBF3908889A45AB7336858095E"  # pragma: allowlist secret
        ),
        ffprobe_sha256=(
            "A12A8FB843B78C80D9E431C550FCDDED"  # pragma: allowlist secret
            "DE6AF5F022944E2B580C408153FA4059"  # pragma: allowlist secret
        ),
        pinned_build_date="2026-11-30",
        source_label="BtbN FFmpeg-Builds win64 GPL build",
        release_page_url=f"https://github.com/BtbN/FFmpeg-Builds/releases/tag/{_WINDOWS_TAG}",
        archive_filename="ffmpeg-n8.1.3-1018-g945159fc5b-win64-gpl-8.1.zip",
        archive_bytes=197_534_738,
        archive_sha256=_WINDOWS_ARCHIVE_SHA256,
        github_asset_digest=f"sha256:{_WINDOWS_ARCHIVE_SHA256}",
        ffmpeg_name="ffmpeg.exe",
        ffprobe_name="ffprobe.exe",
        retained_members=(
            ("bin/ffmpeg.exe", True),
            ("bin/ffprobe.exe", True),
            ("LICENSE.txt", False),
        ),
    ),
    HostClass.LINUX_X86_64: MediaToolPin(
        host=HostClass.LINUX_X86_64,
        profile_component=f"btbn-gpl-{_LINUX_TAG}",
        distribution="btbn-linux64-gpl",
        build_version=_LINUX_TAG,
        license_expression="GPL-3.0-or-later",
        ffmpeg_sha256=(
            "080f4ec79a5f2a28e59cbacb4be1319d"  # pragma: allowlist secret
            "befb7cf31fd5656418a9429c1b553e51"  # pragma: allowlist secret
        ),
        ffprobe_sha256=(
            "06c42aceb3540ac7d536c1e8ce865259"  # pragma: allowlist secret
            "e3f39df211c6acb53c48606ef54fdea2"  # pragma: allowlist secret
        ),
        pinned_build_date="2026-11-30",
        source_label="BtbN FFmpeg-Builds linux64 GPL build",
        release_page_url=f"https://github.com/BtbN/FFmpeg-Builds/releases/tag/{_LINUX_TAG}",
        archive_filename="ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz",
        archive_bytes=62_407_624,
        archive_sha256=_LINUX_ARCHIVE_SHA256,
        github_asset_digest=f"sha256:{_LINUX_ARCHIVE_SHA256}",
        ffmpeg_name="ffmpeg",
        ffprobe_name="ffprobe",
        retained_members=(
            ("bin/ffmpeg", True),
            ("bin/ffprobe", True),
            ("LICENSE.txt", False),
        ),
    ),
    HostClass.WINDOWS_ARM64: MediaToolPin(
        host=HostClass.WINDOWS_ARM64,
        profile_component=f"btbn-gpl-winarm64-{_ARM64_TAG}",
        distribution="btbn-winarm64-gpl",
        build_version=_ARM64_TAG,
        license_expression="GPL-3.0-or-later",
        ffmpeg_sha256=(
            "8c120809b48d85842bcb3cefbe830d5f"  # pragma: allowlist secret
            "31c9b3adadf5364098d4082ef4d796f4"  # pragma: allowlist secret
        ),
        ffprobe_sha256=(
            "b149f494bdac50453240bef693a8bfba"  # pragma: allowlist secret
            "45cc94d75603b54c0df4735eb8291c8a"  # pragma: allowlist secret
        ),
        pinned_build_date="2026-11-30",
        source_label="BtbN FFmpeg-Builds winarm64 GPL build",
        release_page_url=f"https://github.com/BtbN/FFmpeg-Builds/releases/tag/{_ARM64_TAG}",
        archive_filename="ffmpeg-n8.1.3-1018-g945159fc5b-winarm64-gpl-8.1.zip",
        archive_bytes=137_950_684,
        archive_sha256=_WINDOWS_ARM64_ARCHIVE_SHA256,
        github_asset_digest=f"sha256:{_WINDOWS_ARM64_ARCHIVE_SHA256}",
        ffmpeg_name="ffmpeg.exe",
        ffprobe_name="ffprobe.exe",
        retained_members=(
            ("bin/ffmpeg.exe", True),
            ("bin/ffprobe.exe", True),
            ("LICENSE.txt", False),
        ),
    ),
    HostClass.LINUX_ARM64: MediaToolPin(
        host=HostClass.LINUX_ARM64,
        profile_component=f"btbn-gpl-linuxarm64-{_ARM64_TAG}",
        distribution="btbn-linuxarm64-gpl",
        build_version=_ARM64_TAG,
        license_expression="GPL-3.0-or-later",
        ffmpeg_sha256=(
            "7516fb98c569f5d3a606f2048ee3b6f6"  # pragma: allowlist secret
            "ef33e1abeaa359378038e54c5fffc394"  # pragma: allowlist secret
        ),
        ffprobe_sha256=(
            "05eeb62a1e32dd51d95073e7c81767f2"  # pragma: allowlist secret
            "cce2705ea4c5c8a9d693aaf608f4e68a"  # pragma: allowlist secret
        ),
        pinned_build_date="2026-11-30",
        source_label="BtbN FFmpeg-Builds linuxarm64 GPL build",
        release_page_url=f"https://github.com/BtbN/FFmpeg-Builds/releases/tag/{_ARM64_TAG}",
        archive_filename="ffmpeg-n8.1.3-1018-g945159fc5b-linuxarm64-gpl-8.1.tar.xz",
        archive_bytes=52_312_220,
        archive_sha256=_LINUX_ARM64_ARCHIVE_SHA256,
        github_asset_digest=f"sha256:{_LINUX_ARM64_ARCHIVE_SHA256}",
        ffmpeg_name="ffmpeg",
        ffprobe_name="ffprobe",
        retained_members=(
            ("bin/ffmpeg", True),
            ("bin/ffprobe", True),
            ("LICENSE.txt", False),
        ),
    ),
}


def media_tool_pin(host: HostClass | None = None) -> MediaToolPin:
    """The pin of `host`, or of the running host class.

    A host with no class, or a class with no pin row yet, gets the Windows row. That keeps every
    caller on a host the resolver refuses (`unsupported_platform`) exactly as before, because the
    resolver never reaches a tool there; it is not a statement that the pair runs on that host.
    """

    chosen = running_host_class() if host is None else host
    if chosen is None or chosen not in MEDIA_TOOL_PINS:
        return MEDIA_TOOL_PINS[HostClass.WINDOWS_X86_64]
    return MEDIA_TOOL_PINS[chosen]


def pinned_host_class(host: HostClass | None) -> HostClass | None:
    """`host` only when it has a pin row, so a class without a measured pair stays unsupported."""

    return host if host is not None and host in MEDIA_TOOL_PINS else None


__all__ = ["MEDIA_TOOL_PINS", "MediaToolPin", "media_tool_pin", "pinned_host_class"]
