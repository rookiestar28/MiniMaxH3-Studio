"""The closed host-class table of the managed media tools."""

from __future__ import annotations

import pytest

from comfyui_h3_context.core.media_host_class import HostClass, host_class_for, running_host_class


@pytest.mark.parametrize(
    ("platform_name", "machine", "bits", "expected"),
    (
        ("win32", "AMD64", 64, HostClass.WINDOWS_X86_64),
        ("win32", "amd64", 64, HostClass.WINDOWS_X86_64),
        ("win32", "x86_64", 64, HostClass.WINDOWS_X86_64),
        ("linux", "x86_64", 64, HostClass.LINUX_X86_64),
        ("linux", "X86_64", 64, HostClass.LINUX_X86_64),
        ("linux", "amd64", 64, HostClass.LINUX_X86_64),
        ("linux", "aarch64", 64, HostClass.LINUX_ARM64),
        ("linux", "arm64", 64, HostClass.LINUX_ARM64),
        ("win32", "ARM64", 64, HostClass.WINDOWS_ARM64),
        # Everything else is outside the closed set.
        ("win32", "IA64", 64, None),
        ("win32", "ARM64", 32, None),
        ("win32", "AMD64", 32, None),
        ("win32", "x86", 32, None),
        ("linux", "armv7l", 64, None),
        ("linux", "aarch64", 32, None),
        ("linux", "i686", 32, None),
        ("linux", "x86_64", 32, None),
        ("linux", "riscv64", 64, None),
        ("linux", "", 64, None),
        ("linux2", "x86_64", 64, None),
        ("cygwin", "x86_64", 64, None),
        ("darwin", "arm64", 64, None),
        ("darwin", "x86_64", 64, None),
        ("freebsd", "amd64", 64, None),
        ("", "", 0, None),
    ),
)
def test_host_class_table(
    platform_name: str, machine: str, bits: int, expected: HostClass | None
) -> None:
    assert host_class_for(platform_name, machine, bits) is expected


@pytest.mark.parametrize(
    ("platform_name", "machine", "bits"),
    (
        (None, "x86_64", 64),
        ("linux", None, 64),
        ("linux", "x86_64", None),
        ("linux", "x86_64", "64"),
        ("linux", "x86_64", True),
        (b"linux", "x86_64", 64),
    ),
)
def test_host_class_refuses_non_exact_types(
    platform_name: object, machine: object, bits: object
) -> None:
    assert host_class_for(platform_name, machine, bits) is None  # type: ignore[arg-type]


def test_host_class_values_are_stable_pin_keys() -> None:
    assert {member.value for member in HostClass} == {
        "windows-x86_64",
        "windows-arm64",
        "linux-x86_64",
        "linux-arm64",
    }


def test_running_host_class_is_read_once() -> None:
    assert running_host_class() is running_host_class()
