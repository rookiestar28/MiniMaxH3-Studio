"""An x86_64 userspace under an emulator on an ARM64 kernel is not a qualified host.

The emulator changes what `platform.machine()` says; `/proc/sys/kernel/arch` still names the
kernel's own architecture. These rows need no device: the facts are given.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from comfyui_h3_context.adapters import media_runtime_resolution as resolution
from comfyui_h3_context.core import media_host_class
from comfyui_h3_context.core.media_host_class import (
    HostClass,
    host_class_for,
    kernel_machine_for,
)


@pytest.mark.parametrize(
    ("platform_name", "machine", "kernel_machine", "expected"),
    (
        ("linux", "x86_64", "aarch64", None),
        ("linux", "AMD64", "arm64", None),
        ("linux", "aarch64", "x86_64", None),
        ("linux", "aarch64", "aarch64", HostClass.LINUX_ARM64),
        ("linux", "arm64", "AARCH64", HostClass.LINUX_ARM64),
        ("linux", "x86_64", "x86_64", HostClass.LINUX_X86_64),
        ("linux", "AMD64", "x86_64", HostClass.LINUX_X86_64),
        ("linux", "x86_64", None, HostClass.LINUX_X86_64),
        ("linux", "aarch64", None, HostClass.LINUX_ARM64),
        # A kernel that names something outside the userspace's alias set never agrees.
        ("linux", "x86_64", "riscv64", None),
        ("linux", "x86_64", "", None),
        # Windows has no such fact and ignores it.
        ("win32", "AMD64", "aarch64", HostClass.WINDOWS_X86_64),
        ("win32", "ARM64", "x86_64", HostClass.WINDOWS_ARM64),
    ),
)
def test_kernel_architecture_must_agree_on_linux(
    platform_name: str, machine: str, kernel_machine: str | None, expected: HostClass | None
) -> None:
    assert host_class_for(platform_name, machine, 64, kernel_machine) is expected


def test_a_kernel_fact_that_is_not_text_is_refused() -> None:
    assert host_class_for("linux", "x86_64", 64, b"x86_64") is None  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("content", "expected"),
    (
        (b"aarch64\n", "aarch64"),
        (b"x86_64", "x86_64"),
        (b"", None),
        (b"\n", None),
        (b"\xff\xfe", None),
        (b"a" * 100, "a" * 64),
    ),
)
def test_the_kernel_file_is_read_bounded(
    tmp_path: Path, content: bytes, expected: str | None
) -> None:
    source = tmp_path / "arch"
    source.write_bytes(content)
    assert kernel_machine_for("linux", str(source)) == expected


def test_a_missing_kernel_file_and_other_platforms_give_no_fact(tmp_path: Path) -> None:
    present = tmp_path / "arch"
    present.write_bytes(b"aarch64\n")
    assert kernel_machine_for("linux", str(tmp_path / "absent")) is None
    assert kernel_machine_for("win32", str(present)) is None


def test_the_running_class_passes_the_kernel_fact(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(media_host_class, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(media_host_class, "platform", SimpleNamespace(machine=lambda: "x86_64"))
    monkeypatch.setattr(media_host_class, "kernel_machine_for", lambda _platform: "aarch64")
    # The wrapped function: the cached class of this process must stay untouched.
    assert media_host_class.running_host_class.__wrapped__() is None


def test_the_captured_inputs_carry_the_kernel_fact(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(resolution, "kernel_machine_for", lambda name: f"kernel-of-{name}")
    captured = resolution.capture_runtime_inputs({})
    assert captured.kernel_machine == f"kernel-of-{captured.platform}"


class _Untouchable:
    """Any use means the resolver went past the platform gate."""

    def __getattr__(self, name: str) -> object:
        raise AssertionError(f"used past the platform gate: {name}")


def test_the_resolver_refuses_before_it_touches_anything(tmp_path: Path) -> None:
    inputs = resolution.RuntimeInputs(
        platform="linux",
        machine="x86_64",
        pointer_bits=64,
        python_prefix=str(tmp_path / "prefix"),
        path=str(tmp_path),
        legacy=(),
        kernel_machine="aarch64",
    )
    service = resolution.MediaRuntimeResolver(
        host_roots=_Untouchable(),  # type: ignore[arg-type]
        worker=_Untouchable(),  # type: ignore[arg-type]
        package_parent=tmp_path / "package",
        inputs_provider=lambda: inputs,
    )

    result = service.resolve()

    assert result.state is resolution.ResolutionState.UNAVAILABLE
    assert result.reason is resolution.ResolutionReason.UNSUPPORTED_PLATFORM
