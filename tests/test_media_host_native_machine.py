"""Windows classification follows the machine, not the Python build.

An x64 Python 3.10 or 3.11 under emulation on a Windows ARM64 device reports `AMD64`, so classifying
by the process's own answer admits the x64 tool pair and the x64-only features there.
"""

from __future__ import annotations

import sys
import sysconfig
from pathlib import Path

import pytest

import comfyui_h3_context
from comfyui_h3_context.adapters import media_runtime_resolution as resolution
from comfyui_h3_context.adapters import native_machine
from comfyui_h3_context.core import media_host_class
from comfyui_h3_context.core.media_host_class import HostClass, host_class_for


@pytest.mark.parametrize(
    ("machine", "native", "expected"),
    (
        # The regression row: x64 Python 3.10 and 3.11 on an ARM64 device.
        ("amd64", "arm64", HostClass.WINDOWS_ARM64),
        # A native ARM64 build there.
        ("arm64", "arm64", HostClass.WINDOWS_ARM64),
        ("amd64", "x86_64", HostClass.WINDOWS_X86_64),
        # A native machine that cannot be read is refused, never guessed from the process.
        ("amd64", "unknown", None),
        ("arm64", "unknown", None),
        ("amd64", "mips", None),
        # An ARM64 process on an x64 machine does not exist; it is not a class.
        ("arm64", "x86_64", None),
        # A process machine outside the closed set stays out whatever the machine is.
        ("x86", "arm64", None),
        ("", "arm64", None),
    ),
)
def test_windows_class_follows_the_native_machine(
    machine: str, native: str, expected: HostClass | None
) -> None:
    assert host_class_for("win32", machine, 64, None, native) is expected


def test_other_platforms_ignore_the_windows_fact() -> None:
    assert host_class_for("linux", "x86_64", 64, None, "arm64") is HostClass.LINUX_X86_64
    assert host_class_for("linux", "aarch64", 64, "aarch64", "unknown") is HostClass.LINUX_ARM64


def _running_on_windows(
    monkeypatch: pytest.MonkeyPatch, build: str, reader: object
) -> HostClass | None:
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sysconfig, "get_platform", lambda: build)
    monkeypatch.setattr(media_host_class, "_native_machine_reader", reader)
    # The wrapped function: the cached class of this process must stay untouched.
    return media_host_class.running_host_class.__wrapped__()


@pytest.mark.parametrize(
    ("build", "native", "expected"),
    (
        ("win-amd64", "arm64", HostClass.WINDOWS_ARM64),
        ("win-arm64", "arm64", HostClass.WINDOWS_ARM64),
        ("win-amd64", "x86_64", HostClass.WINDOWS_X86_64),
        ("win32", "x86_64", None),
    ),
)
def test_the_running_class_reads_the_build_and_the_machine(
    monkeypatch: pytest.MonkeyPatch, build: str, native: str, expected: HostClass | None
) -> None:
    assert _running_on_windows(monkeypatch, build, lambda: native) is expected


def test_without_a_reader_a_windows_host_is_unclassified(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _running_on_windows(monkeypatch, "win-amd64", None) is None


def test_without_the_query_the_process_decides(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _running_on_windows(monkeypatch, "win-amd64", lambda: None) is HostClass.WINDOWS_X86_64


def test_installing_a_reader_forgets_the_class_read_before_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sysconfig, "get_platform", lambda: "win-amd64")
    monkeypatch.setattr(media_host_class, "_native_machine_reader", None)
    media_host_class.running_host_class.cache_clear()
    try:
        assert media_host_class.running_host_class() is None
        media_host_class.install_native_machine_reader(lambda: "arm64")
        assert media_host_class.running_host_class() is HostClass.WINDOWS_ARM64
    finally:
        media_host_class.running_host_class.cache_clear()


def test_importing_the_package_installs_the_reader() -> None:
    assert comfyui_h3_context is not None
    assert media_host_class._native_machine_reader is native_machine.read_windows_native_machine


def _inputs(native: str, tmp_path: Path) -> resolution.RuntimeInputs:
    return resolution.RuntimeInputs(
        platform="win32",
        machine="amd64",
        pointer_bits=64,
        python_prefix=str(tmp_path),
        path=None,
        legacy=(),
        native_machine=native,
    )


def test_the_resolver_gate_uses_the_same_fact(tmp_path: Path) -> None:
    assert resolution._supported_platform(_inputs("arm64", tmp_path))
    assert resolution._supported_platform(_inputs("x86_64", tmp_path))
    assert not resolution._supported_platform(_inputs("unknown", tmp_path))


@pytest.mark.skipif(sys.platform != "win32", reason="the Windows capture")
def test_the_captured_inputs_carry_the_machine(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(resolution, "read_windows_native_machine", lambda: "arm64")
    captured = resolution.capture_runtime_inputs({})
    assert captured.native_machine == "arm64"
    assert captured.machine in {"amd64", "arm64"}
