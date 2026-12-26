"""The native-machine reader behind the compatibility observation: injected probes, no real host."""

from __future__ import annotations

import ctypes
import sys

import pytest

from comfyui_h3_context.adapters import native_machine
from comfyui_h3_context.adapters.native_machine import native_architecture
from comfyui_h3_context.core import ArchitectureFamily


def _unused() -> int:
    raise AssertionError("the other system's probe was called")


def _unused_text() -> str:
    raise AssertionError("the other system's probe was called")


@pytest.mark.parametrize(
    ("machine", "expected"),
    [
        (0x8664, ArchitectureFamily.X86_64),
        (0xAA64, ArchitectureFamily.ARM64),
        # IMAGE_FILE_MACHINE_I386 and IMAGE_FILE_MACHINE_UNKNOWN: outside the closed set.
        (0x014C, ArchitectureFamily.UNKNOWN),
        (0, ArchitectureFamily.UNKNOWN),
    ],
)
def test_windows_reports_the_native_machine(machine: int, expected: ArchitectureFamily) -> None:
    found = native_architecture(
        "win32", windows_machine=lambda: machine, linux_machine=_unused_text
    )
    assert found is expected


@pytest.mark.parametrize(
    ("machine", "expected"),
    [
        ("x86_64", ArchitectureFamily.X86_64),
        ("AMD64", ArchitectureFamily.X86_64),
        ("aarch64", ArchitectureFamily.ARM64),
        ("arm64", ArchitectureFamily.ARM64),
        ("armv7l", ArchitectureFamily.UNKNOWN),
        ("i686", ArchitectureFamily.UNKNOWN),
        ("", ArchitectureFamily.UNKNOWN),
    ],
)
def test_linux_reports_the_normalized_uname_machine(
    machine: str, expected: ArchitectureFamily
) -> None:
    # No kernel fact: a real Linux host's own file must not answer for an injected machine.
    found = native_architecture(
        "linux", windows_machine=_unused, linux_machine=lambda: machine, kernel_machine=lambda: None
    )
    assert found is expected


@pytest.mark.parametrize(
    "failure", [OSError("refused"), AttributeError("missing"), ValueError("bad")]
)
def test_an_unreadable_machine_is_unknown(failure: Exception) -> None:
    def windows() -> int:
        raise failure

    def linux() -> str:
        raise failure

    for system in ("win32", "linux"):
        found = native_architecture(
            system, windows_machine=windows, linux_machine=linux, kernel_machine=lambda: None
        )
        assert found is ArchitectureFamily.UNKNOWN


def test_another_system_is_unknown_without_a_probe() -> None:
    found = native_architecture("darwin", windows_machine=_unused, linux_machine=_unused_text)
    assert found is ArchitectureFamily.UNKNOWN


@pytest.mark.skipif(sys.platform not in {"win32", "linux"}, reason="a probe exists for these two")
def test_the_real_probe_of_this_host_names_a_machine() -> None:
    assert native_architecture() in {ArchitectureFamily.X86_64, ArchitectureFamily.ARM64}


@pytest.mark.parametrize(
    ("machine", "kernel", "expected"),
    [
        ("x86_64", "aarch64", ArchitectureFamily.UNKNOWN),
        ("aarch64", "x86_64", ArchitectureFamily.UNKNOWN),
        ("x86_64", "riscv64", ArchitectureFamily.UNKNOWN),
        ("x86_64", "", ArchitectureFamily.UNKNOWN),
        ("armv7l", "aarch64", ArchitectureFamily.UNKNOWN),
        ("x86_64", "x86_64", ArchitectureFamily.X86_64),
        ("aarch64", "arm64", ArchitectureFamily.ARM64),
    ],
)
def test_linux_refuses_a_userspace_its_kernel_does_not_name(
    machine: str, kernel: str, expected: ArchitectureFamily
) -> None:
    found = native_architecture(
        "linux",
        windows_machine=_unused,
        linux_machine=lambda: machine,
        kernel_machine=lambda: kernel,
    )
    assert found is expected


def test_the_kernel_fact_is_the_one_reader_of_the_host_class_module(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asked: list[str] = []

    def answer(platform_name: str) -> str:
        asked.append(platform_name)
        return "aarch64"

    monkeypatch.setattr(native_machine, "kernel_machine_for", answer)

    found = native_architecture("linux", windows_machine=_unused, linux_machine=lambda: "x86_64")

    assert found is ArchitectureFamily.UNKNOWN and asked == ["linux"]


def test_windows_never_asks_for_a_kernel_fact() -> None:
    def refused() -> str | None:
        raise AssertionError("the Linux kernel was asked on Windows")

    found = native_architecture("win32", windows_machine=lambda: 0xAA64, kernel_machine=refused)

    assert found is ArchitectureFamily.ARM64


@pytest.mark.parametrize(
    ("code", "expected"),
    [(0x8664, "x86_64"), (0xAA64, "arm64"), (0x014C, "unknown"), (0, "unknown")],
)
def test_the_class_entry_names_only_the_two_machines(code: int, expected: str) -> None:
    assert native_machine.read_windows_native_machine(lambda: code) == expected


@pytest.mark.parametrize("failure", [OSError("call failed"), ValueError("bad")])
def test_a_failed_query_is_unknown_to_the_class_entry(failure: Exception) -> None:
    def probe() -> int:
        raise failure

    assert native_machine.read_windows_native_machine(probe) == "unknown"


class _Export:
    """One ``kernel32`` function: ``argtypes`` and ``restype`` are set on it before the call."""

    def __init__(self, result: int) -> None:
        self.result = result

    def __call__(self, *arguments: object) -> int:
        return self.result


class _Kernel32:
    def __init__(self, **exports: _Export) -> None:
        self.__dict__.update(exports)


def _with_kernel32(monkeypatch: pytest.MonkeyPatch, kernel32: _Kernel32) -> None:
    monkeypatch.setattr(ctypes, "WinDLL", lambda *arguments, **options: kernel32, raising=False)


@pytest.mark.skipif(sys.platform != "win32", reason="the Windows call")
def test_a_windows_without_the_query_gives_the_class_entry_no_fact(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Windows before 10 1709: the export does not exist, and neither does x64 emulation on ARM64.
    _with_kernel32(monkeypatch, _Kernel32(GetCurrentProcess=_Export(-1)))

    assert native_machine.read_windows_native_machine() is None
    # The observation reader keeps its own answer for the same host.
    assert native_architecture("win32") is ArchitectureFamily.UNKNOWN


@pytest.mark.skipif(sys.platform != "win32", reason="the Windows call")
def test_a_query_that_returns_failure_is_unknown(monkeypatch: pytest.MonkeyPatch) -> None:
    _with_kernel32(
        monkeypatch, _Kernel32(GetCurrentProcess=_Export(-1), IsWow64Process2=_Export(0))
    )

    assert native_machine.read_windows_native_machine() == "unknown"


@pytest.mark.skipif(sys.platform != "win32", reason="the Windows call")
def test_the_real_class_entry_of_this_windows_host_names_a_machine() -> None:
    assert native_machine.read_windows_native_machine() in {"x86_64", "arm64"}
