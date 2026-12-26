"""The per-host media tool pin table, and the Windows capability fingerprint it must not move."""

from __future__ import annotations

import re
from datetime import date

import pytest

from comfyui_h3_context.adapters.media_runtime_pin import media_runtime_pin
from comfyui_h3_context.core.av_reconstruction import qualified_ffmpeg_capability
from comfyui_h3_context.core.media_host_class import HostClass, running_host_class
from comfyui_h3_context.core.media_tool_pins import (
    MEDIA_TOOL_PINS,
    media_tool_pin,
    pinned_host_class,
)

# The Windows capability the renderer qualification binds. A change here is a change to a bound
# renderer input and needs its own plan.
WINDOWS_CAPABILITY_FINGERPRINT = (
    "sha256:189f0fafb79161c75b06bb422f0e06a2afcf234d348358cb48dec7b561a6a1f6"
)


def test_windows_capability_fingerprint_is_unchanged() -> None:
    assert (
        qualified_ffmpeg_capability(HostClass.WINDOWS_X86_64).fingerprint
        == WINDOWS_CAPABILITY_FINGERPRINT
    )
    # IMPORTANT: ask the host class, not `os.name`: Windows on ARM64 is `nt` too, with its own pair.
    if running_host_class() is HostClass.WINDOWS_X86_64:
        # The zero-argument call follows the running host, so it is this value only there.
        assert qualified_ffmpeg_capability().fingerprint == WINDOWS_CAPABILITY_FINGERPRINT


def test_zero_argument_capability_is_the_cached_running_host_value() -> None:
    assert qualified_ffmpeg_capability() is qualified_ffmpeg_capability()


def _by_value(host: HostClass) -> str:
    return host.value


_PINNED_HOSTS: list[HostClass] = sorted(MEDIA_TOOL_PINS, key=_by_value)


@pytest.mark.parametrize("host", _PINNED_HOSTS)
def test_every_pin_row_is_complete_and_self_consistent(host: HostClass) -> None:
    row = MEDIA_TOOL_PINS[host]
    assert row.host is host
    assert re.fullmatch(r"[0-9A-Fa-f]{64}", row.ffmpeg_sha256)
    assert re.fullmatch(r"[0-9A-Fa-f]{64}", row.ffprobe_sha256)
    assert re.fullmatch(r"[0-9a-f]{64}", row.archive_sha256)
    assert row.github_asset_digest == f"sha256:{row.archive_sha256}"
    assert row.archive_bytes > 0
    assert row.release_page_url.startswith("https://github.com/")
    assert row.release_page_url.endswith("/" + row.build_version)
    assert row.profile_component.endswith(row.build_version)
    assert row.ffmpeg_name != row.ffprobe_name
    # The age rule reads this date; it must parse and must not lie in the future.
    assert date.fromisoformat(row.pinned_build_date) <= date.today()
    names = {name.rsplit("/", 1)[-1] for name, executable in row.retained_members if executable}
    assert names == {row.ffmpeg_name, row.ffprobe_name}


def test_pin_rows_never_share_a_profile_or_digest() -> None:
    rows = list(MEDIA_TOOL_PINS.values())
    assert len({row.profile_component for row in rows}) == len(rows)
    assert len({row.ffmpeg_sha256.casefold() for row in rows}) == len(rows)
    assert len({row.ffprobe_sha256.casefold() for row in rows}) == len(rows)


def test_every_host_class_is_pinned_and_a_missing_class_is_not() -> None:
    assert pinned_host_class(None) is None
    for host in HostClass:
        assert pinned_host_class(host) is host
    assert set(MEDIA_TOOL_PINS) == set(HostClass)


def test_the_linux_row_names_the_derived_build() -> None:
    row = MEDIA_TOOL_PINS[HostClass.LINUX_X86_64]
    assert row.build_version == "autobuild-2026-11-30-12-45"
    assert row.release_page_url == (
        "https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45"
    )
    assert row.archive_filename.endswith("-linux64-gpl-8.1.tar.xz")
    assert row.archive_bytes == 62_407_624
    assert row.pinned_build_date == "2026-11-30"
    assert (row.ffmpeg_name, row.ffprobe_name) == ("ffmpeg", "ffprobe")
    assert [name for name, _ in row.retained_members] == [
        "bin/ffmpeg",
        "bin/ffprobe",
        "LICENSE.txt",
    ]
    assert row.profile_component == "btbn-gpl-autobuild-2026-11-30-12-45"


def test_the_linux_arm64_row_names_the_arm64_asset_of_the_same_build() -> None:
    row = MEDIA_TOOL_PINS[HostClass.LINUX_ARM64]
    x86 = MEDIA_TOOL_PINS[HostClass.LINUX_X86_64]
    assert (row.build_version, row.release_page_url) == (x86.build_version, x86.release_page_url)
    assert row.archive_filename == x86.archive_filename.replace("-linux64-", "-linuxarm64-")
    assert row.archive_bytes == 52_312_220
    assert row.pinned_build_date == "2026-11-30"
    assert (row.ffmpeg_name, row.ffprobe_name) == ("ffmpeg", "ffprobe")
    assert row.retained_members == x86.retained_members
    assert row.profile_component == "btbn-gpl-linuxarm64-autobuild-2026-11-30-12-45"
    arm64 = qualified_ffmpeg_capability(HostClass.LINUX_ARM64)
    assert arm64.fingerprint != qualified_ffmpeg_capability(HostClass.LINUX_X86_64).fingerprint
    assert arm64.ffprobe_sha256.casefold() == row.ffprobe_sha256.casefold()
    assert media_tool_pin(HostClass.LINUX_ARM64) is row


def test_the_windows_arm64_row_names_the_arm64_asset_of_the_same_build() -> None:
    row = MEDIA_TOOL_PINS[HostClass.WINDOWS_ARM64]
    linux = MEDIA_TOOL_PINS[HostClass.LINUX_ARM64]
    windows = MEDIA_TOOL_PINS[HostClass.WINDOWS_X86_64]
    assert (row.build_version, row.release_page_url) == (
        linux.build_version,
        linux.release_page_url,
    )
    assert row.archive_filename == "ffmpeg-n8.1.3-1018-g945159fc5b-winarm64-gpl-8.1.zip"
    assert row.archive_bytes == 137_950_684
    assert row.pinned_build_date == "2026-11-30"
    assert (row.ffmpeg_name, row.ffprobe_name) == (windows.ffmpeg_name, windows.ffprobe_name)
    assert [name for name, _ in row.retained_members] == [
        "bin/ffmpeg.exe",
        "bin/ffprobe.exe",
        "LICENSE.txt",
    ]
    assert row.profile_component == "btbn-gpl-winarm64-autobuild-2026-11-30-12-45"
    arm64 = qualified_ffmpeg_capability(HostClass.WINDOWS_ARM64)
    assert arm64.fingerprint != qualified_ffmpeg_capability(HostClass.WINDOWS_X86_64).fingerprint
    assert media_tool_pin(HostClass.WINDOWS_ARM64) is row


def test_the_windows_row_names_the_x64_asset_of_the_same_build() -> None:
    row = MEDIA_TOOL_PINS[HostClass.WINDOWS_X86_64]
    arm64 = MEDIA_TOOL_PINS[HostClass.WINDOWS_ARM64]
    assert (row.build_version, row.release_page_url) == (
        arm64.build_version,
        arm64.release_page_url,
    )
    assert row.archive_filename == arm64.archive_filename.replace("-winarm64-", "-win64-")
    assert row.archive_bytes == 197_534_738
    assert row.pinned_build_date == "2026-11-30"
    assert row.retained_members == arm64.retained_members
    assert row.profile_component == "btbn-gpl-win64-autobuild-2026-11-30-12-45"
    assert media_tool_pin(HostClass.WINDOWS_X86_64) is row


def test_each_host_class_has_its_own_capability_fingerprint() -> None:
    windows = qualified_ffmpeg_capability(HostClass.WINDOWS_X86_64)
    linux = qualified_ffmpeg_capability(HostClass.LINUX_X86_64)
    assert windows.fingerprint == WINDOWS_CAPABILITY_FINGERPRINT
    assert linux.fingerprint != windows.fingerprint
    assert linux.ffmpeg_sha256.casefold() == (
        MEDIA_TOOL_PINS[HostClass.LINUX_X86_64].ffmpeg_sha256.casefold()
    )
    assert media_tool_pin(HostClass.LINUX_X86_64) is MEDIA_TOOL_PINS[HostClass.LINUX_X86_64]


def test_setup_pin_follows_the_table_row() -> None:
    for host, row in MEDIA_TOOL_PINS.items():
        pin = media_runtime_pin(host)
        assert pin.profile_component == row.profile_component
        assert pin.archive_filename == row.archive_filename
        assert pin.archive_bytes == row.archive_bytes
        assert pin.archive_sha256 == row.archive_sha256
        executables = {
            member.published_name: member for member in pin.retained if member.executable
        }
        assert {name.rsplit("/", 1)[-1] for name in executables} == {
            row.ffmpeg_name,
            row.ffprobe_name,
        }
        for name, member in executables.items():
            leaf = name.rsplit("/", 1)[-1]
            expected = row.ffmpeg_sha256 if leaf == row.ffmpeg_name else row.ffprobe_sha256
            assert member.sha256 == expected.casefold()
