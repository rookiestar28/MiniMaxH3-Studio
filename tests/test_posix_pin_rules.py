"""Executable metadata policy also executes on the Windows test lane."""

from __future__ import annotations

import os
import stat
from typing import Any

import pytest

from comfyui_h3_context.adapters.posix_exec_pin import PosixPinError, validate_leaf_metadata


def _metadata(
    mode: int = stat.S_IFREG | 0o500, nlink: int = 1, uid: int = 1000, size: int = 32
) -> os.stat_result:
    return os.stat_result((mode, 1, 1, nlink, uid, 1000, size, 0, 0, 0))


def test_matching_effective_uid_and_root_when_actually_root() -> None:
    validate_leaf_metadata(_metadata(), owner_uid=1000)
    validate_leaf_metadata(_metadata(uid=0), owner_uid=0)


@pytest.mark.parametrize("execute", [0o100, 0o010, 0o001])
def test_metadata_accepts_each_execute_permission_bit(execute: int) -> None:
    validate_leaf_metadata(_metadata(mode=stat.S_IFREG | 0o400 | execute), owner_uid=1000)


@pytest.mark.parametrize(
    "metadata,reason",
    [
        (_metadata(uid=0), "foreign_owner"),
        (_metadata(mode=stat.S_IFREG | 0o507), "unsafe_mode"),
        (_metadata(mode=stat.S_IFREG | 0o400), "unsafe_mode"),
        (_metadata(nlink=2), "multiple_links"),
        (_metadata(mode=stat.S_IFLNK | 0o777), "not_regular"),
        (_metadata(size=0), "size_limit"),
        (_metadata(size=512 * 1024**2 + 1), "size_limit"),
    ],
)
def test_unsafe_metadata_has_its_closed_refusal(metadata: os.stat_result, reason: str) -> None:
    with pytest.raises(PosixPinError) as caught:
        validate_leaf_metadata(metadata, owner_uid=1000)
    assert caught.value.reason == reason


@pytest.mark.parametrize("size", [1, 512 * 1024**2])
def test_metadata_includes_both_legal_size_endpoints(size: int) -> None:
    validate_leaf_metadata(_metadata(size=size), owner_uid=1000)


def test_pin_refusal_preserves_the_closed_public_error_and_reason() -> None:
    refusal = PosixPinError("foreign_owner")
    assert isinstance(refusal, RuntimeError)
    assert str(refusal) == "adapter_capability_changed"
    assert refusal.args == ("adapter_capability_changed",)
    assert refusal.reason == "foreign_owner"


@pytest.mark.parametrize("caller_error", [False, True])
@pytest.mark.parametrize("close_error", [False, True])
def test_descriptor_cleanup_attempts_every_unique_owner_and_preserves_primary_error(
    monkeypatch: pytest.MonkeyPatch, caller_error: bool, close_error: bool
) -> None:
    import importlib
    import sys
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    attempted: list[int] = []
    first = OSError("first owned close failure")
    second = OSError("second owned close failure")
    primary = ValueError("original caller failure")

    def close(fd: int) -> None:
        attempted.append(fd)
        if close_error and fd in {17, 19}:
            raise first if fd == 17 else second

    monkeypatch.setattr(module, "os", SimpleNamespace(close=close))
    assert sys.exc_info()[0] is None
    if caller_error:
        with pytest.raises(ValueError) as caught:
            try:
                raise primary
            finally:
                module._close_descriptors([17, 18, 17, 19, 18])
        assert caught.value is primary
    elif close_error:
        with pytest.raises(OSError) as close_failure:
            module._close_descriptors([17, 18, 17, 19, 18])
        assert close_failure.value is first
    else:
        module._close_descriptors([17, 18, 17, 19, 18])
    assert attempted == [17, 18, 19]


@pytest.mark.parametrize(
    "operation", ["filesystem", "leaf", "directory", "walk", "seals", "admit", "pin"]
)
def test_native_pin_operations_refuse_other_platforms_before_os_access(
    monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    import importlib
    from pathlib import Path
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="win32"))

    class NoOperatingSystem:
        def __getattr__(self, name: str) -> object:
            pytest.fail("native syscall reached on an unsupported platform: " + name)

    monkeypatch.setattr(module, "os", NoOperatingSystem())
    if operation == "walk":
        with pytest.raises(PosixPinError) as caught:
            module._walk(Path("/unopened/tool"))
        assert caught.value.reason == "platform_unavailable"
        return
    with pytest.raises(RuntimeError, match="^native_supervisor_unavailable$"):
        if operation == "filesystem":
            module._filesystem(-1)
        elif operation == "leaf":
            module._leaf_metadata(_metadata())
        elif operation == "directory":
            module._Directory(-1, None, "unopened", _metadata()).validate()
        elif operation == "seals":
            module._required_seals()
        elif operation == "pin":
            module.PosixPinnedExecutable(
                Path("unopened"), "0" * 64, -1, [], (0, 0, 0, 0, 0), -1, "fd_verified"
            ).validate()
        else:
            module._admit(Path("/unopened/tool"), "0" * 64, "fd_verified", None)


def test_mount_policy_uses_the_open_descriptor_mount_and_noexec_flag(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))
    noexec = getattr(os, "ST_NOEXEC", 8)
    state: dict[str, Any] = dict(kind="ext4", flags=0, mount_id="42")

    class ProcPath:
        def __init__(self, name: str) -> None:
            assert name in {"/proc/self/fdinfo/71", "/proc/self/mountinfo"}
            self.name = name

        def read_text(self, *, encoding: str) -> str:
            if self.name.endswith("fdinfo/71"):
                payload = f"pos:\t0\nmnt_id:\t{state['mount_id']}\n"
                return payload.encode("ascii").decode(encoding)
            payload = (
                "7 0 0:7 / /other rw - nfs none rw\n"
                f"42 0 0:42 / /admitted rw - {state['kind']} none rw\n"
            )
            return payload.encode("utf-8").decode(encoding)

    def filesystem(fd: int) -> SimpleNamespace:
        assert fd == 71
        return SimpleNamespace(f_flag=state["flags"])

    monkeypatch.setattr(module, "Path", ProcPath)
    monkeypatch.setattr(module, "os", SimpleNamespace(fstatvfs=filesystem, ST_NOEXEC=noexec))
    for kind in ("ext4", "xfs", "btrfs", "f2fs", "tmpfs", "overlay"):
        state.update(kind=kind, flags=0, mount_id="42")
        assert module._filesystem(71) == kind
    for kind in ("ntfs", "9p", "nfs", "fuseblk"):
        state.update(kind=kind, flags=0, mount_id="42")
        with pytest.raises(PosixPinError) as caught:
            module._filesystem(71)
        assert caught.value.reason == "filesystem_unqualified"
    for kind in ("ext4", "tmpfs"):
        state.update(kind=kind, flags=noexec, mount_id="42")
        with pytest.raises(PosixPinError) as caught:
            module._filesystem(71)
        assert caught.value.reason == "filesystem_noexec"
    state.update(kind="ext4", flags=0, mount_id="999")
    with pytest.raises(PosixPinError) as caught:
        module._filesystem(71)
    assert caught.value.reason == "filesystem_unqualified"


def test_non_posix_dispatch_never_enters_native_pin_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib
    from pathlib import Path
    from types import SimpleNamespace

    admission = importlib.import_module("comfyui_h3_context.adapters.executable_admission")
    native = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("non-POSIX dispatch entered the native pin implementation")

    monkeypatch.setattr(native, "posix_pin_scope", forbidden)
    monkeypatch.setattr(native, "active_pin", forbidden)
    monkeypatch.setattr(admission, "os", SimpleNamespace(name="unsupported"))
    with admission.executable_pin_scope():
        with admission.executable_pin_scope():
            with pytest.raises(admission.ExecutableAdmissionError, match="^adapter_unavailable$"):
                with admission.pin_exact_executable(Path("unopened-tool"), "0" * 64):
                    pytest.fail("unsupported executable admitted")


@pytest.mark.parametrize("mode", ["fd_verified", "sealed_memfd"])
def test_unadmitted_carrier_never_reaches_descriptor_operations(
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
) -> None:
    import importlib
    from pathlib import Path
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))

    class NoOperatingSystem:
        def __getattr__(self, name: str) -> object:
            pytest.fail("unadmitted carrier reached an operating system call: " + name)

    monkeypatch.setattr(module, "os", NoOperatingSystem())
    pin = module.PosixPinnedExecutable(
        Path("unopened"), "0" * 64, -1, [], (0, 0, 0, 0, 0), -1, mode
    )
    for validate in (pin.validate, pin.validate_source):
        with pytest.raises(PosixPinError) as caught:
            validate()
        assert caught.value.reason == "pin_closed"


@pytest.mark.parametrize(
    "case,reason",
    [
        ("owned", None),
        ("sticky", None),
        ("sticky_mode", "unsafe_sticky_boundary"),
        ("sticky_owner", "unsafe_sticky_boundary"),
        ("sticky_end", "unsafe_sticky_boundary"),
        ("root_writable", "writable_parent"),
        ("foreign_sticky", "writable_parent"),
        ("root_after_owned", "foreign_parent"),
        ("sticky_after_owned", "writable_parent"),
        ("foreign", "foreign_parent"),
        ("owned_writable", "writable_parent"),
        ("not_directory", "unsafe_parent"),
        ("entry_changed", "ancestor_changed"),
        ("held_changed", "ancestor_changed"),
        ("relative", "unsafe_locator"),
        ("traversal", "unsafe_locator"),
        ("abort", "abort"),
    ],
)
def test_directory_walk_policy_checks_each_boundary_and_releases_failed_walks(
    monkeypatch: pytest.MonkeyPatch, case: str, reason: str | None
) -> None:
    import importlib
    import sys
    from pathlib import PurePosixPath
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux", exc_info=sys.exc_info))
    owners = [(0, 0o755), (1000, 0o700), (1000, 0o750)]
    if case.startswith("sticky") and case != "sticky_after_owned":
        owners = [(0, 0o1777), (1000, 0o700), (1000, 0o750)]
    if case == "sticky_mode":
        owners[1] = (1000, 0o750)
    elif case == "sticky_owner":
        owners[1] = (2000, 0o700)
    elif case == "sticky_end":
        owners = [(0, 0o755), (0, 0o1777)]
    elif case == "root_writable":
        owners[1] = (0, 0o777)
    elif case == "foreign_sticky":
        owners[1] = (2000, 0o1777)
    elif case == "root_after_owned":
        owners[2] = (0, 0o755)
    elif case == "sticky_after_owned":
        owners += [(1000, 0o700)]
        owners[2] = (0, 0o1777)
    elif case == "foreign":
        owners[1] = (2000, 0o755)
    elif case == "owned_writable":
        owners[2] = (1000, 0o775)
    names = ["/", "first", "second", "third"][: len(owners)]
    path = PurePosixPath(*names, "tool")
    if case == "relative":
        path = PurePosixPath("first/tool")
    elif case == "traversal":
        path = PurePosixPath("/first/../tool")
    opened: dict[int, os.stat_result] = {}
    entries: dict[tuple[int | None, str], int] = {}
    closed: list[int] = []
    reads: dict[int, int] = {}

    class CallerAbort(BaseException):
        pass

    class Directories:
        O_RDONLY = 0
        O_DIRECTORY = 65536
        O_NOFOLLOW = 131072
        O_CLOEXEC = 524288

        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def geteuid(self) -> int:
            return 1000

        def open(self, name: str, flags: int, *, dir_fd: int | None = None) -> int:
            if case == "abort" and len(opened) == 2:
                raise CallerAbort
            assert name == names[len(opened)]
            assert flags & self.O_DIRECTORY and flags & self.O_NOFOLLOW
            owner, mode = owners[len(opened)]
            kind = stat.S_IFREG if case == "not_directory" and len(opened) == 1 else stat.S_IFDIR
            fd = 100 + len(opened)
            opened[fd] = os.stat_result((kind | mode, fd, 1, 1, owner, 1000, 0, 0, 0, 0))
            entries[dir_fd, name] = fd
            return fd

        def fstat(self, fd: int) -> os.stat_result:
            reads[fd] = reads.get(fd, 0) + 1
            value = opened[fd]
            if case == "held_changed" and fd == 101 and reads[fd] > 1:
                return os.stat_result((value.st_mode, 999, *value[2:]))
            return value

        def stat(self, name: str, *, dir_fd: int, follow_symlinks: bool) -> os.stat_result:
            value = opened[entries[dir_fd, name]]
            if case == "entry_changed" and name == "first":
                return os.stat_result((value.st_mode, 999, *value[2:]))
            return value

        def close(self, fd: int) -> None:
            assert fd in opened and fd not in closed
            closed.append(fd)

    monkeypatch.setattr(module, "os", Directories())
    if reason == "abort":
        with pytest.raises(CallerAbort):
            module._walk(path)
    elif reason is not None:
        with pytest.raises(PosixPinError) as caught:
            module._walk(path)
        assert caught.value.reason == reason
    else:
        chain = module._walk(path)
        assert len(chain) == len(owners)
        module._close_descriptors(directory.fd for directory in reversed(chain))
    assert set(closed) == set(opened)
