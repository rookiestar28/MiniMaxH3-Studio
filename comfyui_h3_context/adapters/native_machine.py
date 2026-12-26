"""The architecture of the machine this host runs on, not of the Python process.

An x64 Python under emulation on a Windows ARM64 host reports ``AMD64`` from ``platform.machine()``.
The compatibility observation needs the machine, so this reader asks the operating system for it.

It is the one module that asks Windows for that fact. ``core/media_host_class.py`` keys the media
tools and may not import ``ctypes``, so the package root hands it ``read_windows_native_machine``:
the tools are separate programs, which an ARM64 device runs natively even for an emulated
interpreter, so the Windows class follows the device. On Linux the two stay apart: the class is that
of the Python process, and feeding it the machine would let an emulated userspace resolve tools
built for a machine it does not run as. Both read the one pure fact the Linux kernel states about
itself, through ``kernel_machine_for``.
"""

from __future__ import annotations

import ctypes
import os
import sys
from collections.abc import Callable
from typing import TYPE_CHECKING

from ..core.media_host_class import kernel_machine_for

if TYPE_CHECKING:
    from ..core.compatibility import ArchitectureFamily

# CRITICAL: the package root imports this module to hand its reader to the media host class, so a
# module-level import of ``core.compatibility`` here loads that module on every start, which the
# cold-import admission forbids. The tables hold plain names for that reason, and
# ``native_architecture`` imports the enum when it is asked.
# IMAGE_FILE_MACHINE_AMD64 and IMAGE_FILE_MACHINE_ARM64, under the names the host classifier
# compares with: the two machines a pinned tool pair exists for.
_WINDOWS_MACHINES = {0x8664: "x86_64", 0xAA64: "arm64"}
# Machine names are normalized here, once.
_LINUX_MACHINES = {
    "x86_64": "x86_64",
    "amd64": "x86_64",
    "aarch64": "arm64",
    "arm64": "arm64",
}


def _windows_native_machine() -> int:
    """``IsWow64Process2``'s native machine, which emulation does not change."""

    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined,unused-ignore]
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.IsWow64Process2.argtypes = (
        wintypes.HANDLE,
        ctypes.POINTER(wintypes.USHORT),
        ctypes.POINTER(wintypes.USHORT),
    )
    kernel32.IsWow64Process2.restype = wintypes.BOOL
    process_machine = wintypes.USHORT()
    native_machine = wintypes.USHORT()
    if not kernel32.IsWow64Process2(
        kernel32.GetCurrentProcess(),
        ctypes.byref(process_machine),
        ctypes.byref(native_machine),
    ):
        raise OSError("IsWow64Process2 failed")
    return int(native_machine.value)


def _linux_machine() -> str:
    return str(os.uname().machine)  # type: ignore[attr-defined,unused-ignore]


def _linux_kernel_machine() -> str | None:
    return kernel_machine_for("linux")


def native_architecture(
    platform_name: str | None = None,
    *,
    windows_machine: Callable[[], int] = _windows_native_machine,
    linux_machine: Callable[[], str] = _linux_machine,
    kernel_machine: Callable[[], str | None] = _linux_kernel_machine,
) -> ArchitectureFamily:
    """Return the host's native architecture, or ``UNKNOWN`` when it cannot be read.

    Never returns ``ANY``, and never guesses: a system other than Windows or Linux, a missing
    function, an unlisted machine or a Linux userspace that names another architecture than its
    kernel is ``UNKNOWN``.
    """

    from ..core.compatibility import ArchitectureFamily

    families = {"x86_64": ArchitectureFamily.X86_64, "arm64": ArchitectureFamily.ARM64}
    unknown = ArchitectureFamily.UNKNOWN
    name = sys.platform if platform_name is None else platform_name
    try:
        if name == "win32":
            return families.get(_WINDOWS_MACHINES.get(windows_machine(), ""), unknown)
        if name == "linux":
            found = families.get(_LINUX_MACHINES.get(linux_machine().casefold(), ""), unknown)
            # CRITICAL: under a user-mode emulator ``uname`` names the userspace's machine and only
            # the kernel names itself. Trusting ``uname`` alone reports an ARM64 host as x86_64.
            kernel = kernel_machine()
            named = None if kernel is None else _LINUX_MACHINES.get(kernel.casefold(), "")
            if named is not None and families.get(named) is not found:
                return unknown
            return found
    except (AttributeError, OSError, ValueError):
        return unknown
    return unknown


def read_windows_native_machine(
    windows_machine: Callable[[], int] = _windows_native_machine,
) -> str | None:
    """The device's machine, as the Windows host class reads it.

    One of ``x86_64``, ``arm64``, ``unknown`` or ``None``. ``None`` means this Windows has no such
    query, so the process's own answer stands. ``unknown`` means the query failed or named another
    machine. It never raises.
    """

    try:
        code = windows_machine()
    except AttributeError:
        # CRITICAL: only a missing export means "no such fact". Windows before 10 1709 has neither
        # this query nor x64 emulation on ARM64, so the process's machine is the answer there. A
        # call that exists and fails must stay ``unknown``, or an emulated x64 process is admitted.
        return None
    except (OSError, ValueError):
        return "unknown"
    return _WINDOWS_MACHINES.get(code, "unknown")


__all__ = ["native_architecture", "read_windows_native_machine"]
