"""The closed set of host classes the managed media tools are qualified for.

A host class is the pair of operating system and architecture, derived once from the facts the media
runtime captures: `sys.platform`, the process machine, the pointer size and, from outside the
process, the machine itself: what the Linux kernel reports, and on Windows the native machine that
the package root's reader returns. Everything keyed by a host class (the pinned tool pair, the
resolver profile, the qualified capability) uses this one function, so the gate and the tables
cannot drift apart.
"""

from __future__ import annotations

import platform
import struct
import sys
import sysconfig
from collections.abc import Callable
from enum import Enum
from functools import lru_cache
from pathlib import Path


class HostClass(str, Enum):
    WINDOWS_X86_64 = "windows-x86_64"
    WINDOWS_ARM64 = "windows-arm64"
    LINUX_X86_64 = "linux-x86_64"
    LINUX_ARM64 = "linux-arm64"


# CRITICAL: the alias sets are closed and compared after `casefold`. Widening one (for example by
# accepting a 32-bit pointer) would let a host the pinned build was never qualified on resolve a
# pair and run media tools. A class is added only together with its pin row; an unknown machine
# must stay unclassified.
_WINDOWS_MACHINES = frozenset({"amd64", "x86_64"})
_WINDOWS_ARM64_MACHINES = frozenset({"arm64"})
_LINUX_MACHINES = frozenset({"x86_64", "amd64"})
_LINUX_ARM64_MACHINES = frozenset({"aarch64", "arm64"})

_KERNEL_ARCH_PATH = "/proc/sys/kernel/arch"
_KERNEL_ARCH_LIMIT = 64

_native_machine_reader: Callable[[], str | None] | None = None


def install_native_machine_reader(reader: Callable[[], str | None]) -> None:
    """Give `core` the Windows native-machine reader; `core` may not import `ctypes` itself.

    The package root calls this before anything is classified.
    """

    global _native_machine_reader
    _native_machine_reader = reader
    running_host_class.cache_clear()


def process_machine(platform_name: str) -> str:
    """The machine this Python was built for. On Windows it comes from the build tag.

    `platform.machine()` is not the process's machine there: x64 Python 3.12 and newer report the
    device's, older ones the process's.
    """

    if platform_name == "win32":
        return sysconfig.get_platform().partition("-")[2]
    return platform.machine()


def kernel_machine_for(platform_name: str, path: str = _KERNEL_ARCH_PATH) -> str | None:
    """The machine the Linux kernel reports for itself, or `None` when it cannot be read.

    Kernels before 6.1 have no such file, and other platforms are never read.
    """

    if platform_name != "linux":
        return None
    # CRITICAL: read through `Path(...).open`, never the builtin `open`. Runtime modules may not
    # call the builtin: the offline security audit (`scripts/security_audit.py`, `FORBIDDEN_CALLS`)
    # refuses it and `test_current_repository_passes_the_offline_audit` goes red. Do not "fix" that
    # with an allow-list entry; the audit stays closed and this is the package's approved pattern.
    try:
        with Path(path).open("rb", buffering=0) as handle:
            value = handle.read(_KERNEL_ARCH_LIMIT).decode("ascii").strip()
    except (OSError, UnicodeDecodeError):
        return None
    return value or None


def host_class_for(
    platform_name: str,
    machine: str,
    pointer_bits: int,
    kernel_machine: str | None = None,
    native_machine: str | None = None,
) -> HostClass | None:
    """Return the host class of these facts, or `None` outside the closed set.

    `machine` is the process's, `native_machine` the Windows device's (`x86_64`, `arm64` or
    `unknown`). `None` means there is no such fact: Linux, or a Windows without the query.
    """

    if (
        type(platform_name) is not str
        or type(machine) is not str
        or type(pointer_bits) is not int
        or pointer_bits != 64
    ):
        return None
    folded = machine.casefold()
    if platform_name == "win32":
        if folded in _WINDOWS_MACHINES:
            process = HostClass.WINDOWS_X86_64
        elif folded in _WINDOWS_ARM64_MACHINES:
            process = HostClass.WINDOWS_ARM64
        else:
            return None
        if native_machine is None:
            return process
        # CRITICAL: the device decides the class, not the Python build. An x64 Python under
        # emulation on ARM64 must get the ARM64 pair and refuse the x64-only features; returning
        # `process` here admits them on a device they were never qualified on. An unreadable
        # machine stays unclassified: do not fall back to the process's answer.
        if native_machine == "arm64":
            return HostClass.WINDOWS_ARM64
        if native_machine == "x86_64" and process is HostClass.WINDOWS_X86_64:
            return HostClass.WINDOWS_X86_64
        return None
    if platform_name == "linux":
        for aliases, host in (
            (_LINUX_MACHINES, HostClass.LINUX_X86_64),
            (_LINUX_ARM64_MACHINES, HostClass.LINUX_ARM64),
        ):
            if folded in aliases:
                # CRITICAL: a user-mode emulator changes what `uname` says but not what the kernel
                # says about itself. Comparing only `machine` admits an x86_64 userspace on an
                # ARM64 kernel as native `linux-x86_64`. Do not replace this with an emulator probe.
                if kernel_machine is not None and (
                    type(kernel_machine) is not str or kernel_machine.casefold() not in aliases
                ):
                    return None
                return host
        return None
    return None


@lru_cache(maxsize=1)
def running_host_class() -> HostClass | None:
    """The class of the running process, read once. Tests pass an explicit class instead."""

    native = None
    if sys.platform == "win32":
        # CRITICAL: no reader means unknown, not "same as the process". A missed installation must
        # show as an unclassified host, never as windows-x86_64 on an ARM64 device.
        native = "unknown" if _native_machine_reader is None else _native_machine_reader()
    return host_class_for(
        sys.platform,
        process_machine(sys.platform),
        struct.calcsize("P") * 8,
        kernel_machine_for(sys.platform),
        native,
    )


__all__ = [
    "HostClass",
    "host_class_for",
    "install_native_machine_reader",
    "kernel_machine_for",
    "process_machine",
    "running_host_class",
]
