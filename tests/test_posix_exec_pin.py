"""Native executable identity, descriptor execution and scoped ownership contracts."""

from __future__ import annotations

import errno
import hashlib
import importlib
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any, Literal, NoReturn, cast

import pytest

from comfyui_h3_context.adapters.executable_admission import (
    ExecutableAdmissionError,
    executable_pin_scope,
    pin_exact_executable,
)
from comfyui_h3_context.adapters.media_subprocess import (
    MediaProcessInvocation,
    ProcessStatus,
    SubprocessMediaRunner,
)

pytestmark = pytest.mark.skipif(os.name != "posix", reason="native Linux descriptor semantics")
PosixTool = Callable[[Literal["echo", "true"], str | None], tuple[Path, str]]


def tool(tmp_path: Path, name: str = "tool") -> tuple[Path, str]:
    path = tmp_path / name
    shutil.copyfile("/usr/bin/true", path)
    path.chmod(0o500)
    return path, hashlib.sha256(path.read_bytes()).hexdigest()


def module() -> ModuleType:
    return importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")


def test_admission_does_not_hash_after_a_filesystem_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    native = module()
    path, digest = tool(tmp_path)
    charges: list[int] = []

    def refused(fd: int) -> str:
        os.fstat(fd)
        raise native.PosixPinError("filesystem_unqualified")

    monkeypatch.setattr(native, "_filesystem", refused)
    with pytest.raises(native.PosixPinError) as error:
        with native.pin_posix_executable(path, digest, charge=charges.append):
            pytest.fail("refused filesystem was admitted")
    assert error.value.reason == "filesystem_unqualified" and charges == []


def test_validation_rechecks_the_actual_mount_after_its_metadata_observation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native descriptor mount identity")
    native = module()
    path, digest = tool(tmp_path)
    proc = os.open("/proc/version", os.O_RDONLY | os.O_CLOEXEC)
    target: int | None = None

    class ChangedMount:
        def __getattr__(self, name: str) -> Any:
            return getattr(os, name)

        def stat(self, name: str, *, dir_fd: int, follow_symlinks: bool) -> os.stat_result:
            nonlocal target
            result = os.stat(name, dir_fd=dir_fd, follow_symlinks=follow_symlinks)
            if target is not None and name == path.name:
                os.dup2(proc, target)
                target = None
            return result

    monkeypatch.setattr(native, "os", ChangedMount())
    try:
        with pytest.raises(native.PosixPinError) as error:
            with native.pin_posix_executable(path, digest) as pin:
                target = pin.source_fd
                pin.validate_source()
        assert error.value.reason == "filesystem_unqualified"
    finally:
        os.close(proc)


def test_system_helper_refuses_an_actual_early_eof_before_admission(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if sys.platform != "linux" or not Path("/usr/bin/systemctl").is_file():
        pytest.skip("native root-owned system helper")
    native = module()
    advanced = False

    class EarlyEOF:
        def __getattr__(self, name: str) -> Any:
            return getattr(os, name)

        def read(self, fd: int, count: int) -> bytes:
            nonlocal advanced
            if not advanced:
                advanced = True
                assert os.lseek(fd, 0, os.SEEK_END) > 0
            return os.read(fd, count)

    monkeypatch.setattr(native, "os", EarlyEOF())
    with pytest.raises(native.PosixPinError) as error:
        with native.pin_system_helper("systemctl"):
            pytest.fail("an incomplete helper read was admitted")
    assert advanced and error.value.reason == "digest_mismatch"


def test_denied_exec_latch_survives_a_reported_descriptor_close_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    native = module()
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    path, digest = tool(tmp_path)
    target: int | None = None
    failure = OSError("sealed descriptor closed but reported failure")

    class FailedClose:
        def __getattr__(self, name: str) -> Any:
            return getattr(os, name)

        def close(self, fd: int) -> None:
            nonlocal target
            os.close(fd)
            if fd == target:
                target = None
                raise failure

    monkeypatch.setattr(native, "os", FailedClose())
    with pytest.raises(OSError) as error:
        with native.pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
            assert pin.mode == "sealed_memfd"
            target = pin.fd
            pin.fallback_after_denied_exec()
    assert error.value is failure
    with native.pin_posix_executable(path, digest, prefer="sealed_memfd") as future:
        assert future.mode == "fd_verified" and future.fallback_reason == "sealed_exec_denied"


def test_directory_identity_refuses_a_reused_held_fd_even_when_its_entry_matches(
    tmp_path: Path,
) -> None:
    if sys.platform != "linux":
        pytest.skip("native held directory identity")
    native = module()
    entry = tmp_path / "entry"
    entry.mkdir(mode=0o700)
    parent = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    held = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        directory = native._Directory(held, parent, entry.name, os.fstat(held))
        entry.rename(tmp_path / "old-entry")
        entry.mkdir(mode=0o700)
        replacement = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            os.dup2(replacement, held)
        finally:
            os.close(replacement)
        assert os.fstat(held).st_ino == entry.stat().st_ino != directory.identity.st_ino
        with pytest.raises(native.PosixPinError) as error:
            directory.validate()
        assert error.value.reason == "ancestor_changed"
    finally:
        os.close(held)
        os.close(parent)


@pytest.mark.parametrize("change", ["mode", "replacement", "symlink"])
def test_locator_metadata_is_validated_after_the_held_observation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native locator metadata")
    native = module()
    path, digest = tool(tmp_path)
    armed = False
    changed = False

    class ChangingEntry:
        def __getattr__(self, name: str) -> Any:
            return getattr(os, name)

        def stat(self, name: str, *, dir_fd: int, follow_symlinks: bool) -> os.stat_result:
            nonlocal changed
            if armed and not changed and name == path.name:
                changed = True
                if change == "mode":
                    path.chmod(0o707)
                else:
                    retained = path.with_name("retained")
                    path.rename(retained)
                    if change == "replacement":
                        shutil.copyfile(retained, path)
                        path.chmod(0o500)
                    else:
                        path.symlink_to(retained)
            return os.stat(name, dir_fd=dir_fd, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(native, "os", ChangingEntry())
    pin = native._admit(path, digest, "fd_verified", None)
    try:
        armed = True
        # Observe this call alone: context-exit validation sees a later filesystem state.
        with pytest.raises(native.PosixPinError) as error:
            pin.validate_source()
        assert (
            error.value.reason
            == {
                "mode": "unsafe_mode",
                "replacement": "identity_changed",
                "symlink": "not_regular",
            }[change]
        )
    finally:
        pin.close()


def test_sealed_admission_checks_the_actual_descriptor_after_the_seal_operation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native memfd admission boundary")
    native = module()
    path, digest = tool(tmp_path)
    replacement = os.memfd_create("owned-unsealed-replacement", os.MFD_CLOEXEC)
    os.ftruncate(replacement, path.stat().st_size)
    changed = False

    class ReplacedAfterSealing:
        def __getattr__(self, name: str) -> Any:
            return getattr(os, name)

        def lseek(self, fd: int, offset: int, whence: int) -> int:
            nonlocal changed
            assert not changed and offset == 0 and whence == os.SEEK_SET
            changed = True
            os.dup2(replacement, fd, inheritable=False)
            return os.lseek(fd, offset, whence)

    monkeypatch.setattr(native, "os", ReplacedAfterSealing())
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    try:
        with pytest.raises(native.PosixPinError) as error:
            with native.pin_posix_executable(path, digest, prefer="sealed_memfd"):
                pytest.fail("the substituted unsealed descriptor was admitted")
        assert changed and error.value.reason == "sealed_pin_changed"
    finally:
        os.close(replacement)


def test_reported_close_failure_cannot_reopen_pin_ownership_after_fd_reuse(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native descriptor reuse after close")
    native = module()
    path, digest = tool(tmp_path)
    owned: set[int] = set()
    reported = False
    sentinel = -1

    class CloseReport:
        def __getattr__(self, name: str) -> Any:
            return getattr(os, name)

        def close(self, fd: int) -> None:
            nonlocal reported
            os.close(fd)
            if fd in owned and not reported:
                reported = True
                raise OSError("close completed but reported an error")

    monkeypatch.setattr(native, "os", CloseReport())
    try:
        with pytest.raises(native.PosixPinError) as error:
            with native.pin_posix_executable(path, digest) as pin:
                owned.update((pin.fd, pin.source_fd, *(entry.fd for entry in pin.directories)))
                with pytest.raises(OSError, match="close completed but reported an error"):
                    pin.close()
                sentinel = os.open("/dev/null", os.O_RDONLY | os.O_CLOEXEC)
                assert sentinel in owned
                pin.close()
                os.fstat(sentinel)
        assert error.value.reason == "pin_closed"
        os.fstat(sentinel)
    finally:
        if sentinel >= 0:
            try:
                os.close(sentinel)
            except OSError:
                pass


@pytest.mark.parametrize("name", ["systemd-run", "systemctl"])
def test_system_helper_exit_rechecks_its_actual_retained_descriptor(
    tmp_path: Path, name: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native retained system helper")
    if not Path("/usr/bin", name).is_file():
        pytest.skip("system helper unavailable")
    native = module()
    path, _ = tool(tmp_path)
    descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    try:
        reason = "foreign_owner" if os.geteuid() != 0 else "identity_changed"
        with pytest.raises(native.PosixPinError) as error:
            with native.pin_system_helper(name) as pin:
                os.dup2(descriptor, pin.fd)
        assert error.value.reason == reason
    finally:
        os.close(descriptor)


def test_nested_active_pins_restore_outer_capability_and_release_each_owner(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native active descriptor ownership")
    native = module()
    first, digest = tool(tmp_path, "outer")
    second, other_digest = tool(tmp_path, "inner")
    assert native.active_spawn_pin(str(first)) is None
    with native.active_pin(first, digest) as outer:
        assert native.active_spawn_pin(str(first)) is outer
        with native.active_pin(second, other_digest) as inner:
            descriptors = {inner.source_fd, *(entry.fd for entry in inner.directories)}
            assert native.active_spawn_pin(str(second)) is inner
            assert native.active_spawn_pin(str(first)) is outer
        for fd in descriptors:
            with pytest.raises(OSError):
                os.fstat(fd)
        assert native.active_spawn_pin(str(second)) is None
        assert native.active_spawn_pin(str(first)) is outer
        descriptors = {outer.source_fd, *(entry.fd for entry in outer.directories)}
    for fd in descriptors:
        with pytest.raises(OSError):
            os.fstat(fd)
    assert native.active_spawn_pin(str(first)) is None


def test_directory_entry_symlink_cannot_replace_an_unchanged_held_directory(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native no-follow directory identity")
    native = module()
    entry = tmp_path / "entry"
    entry.mkdir(mode=0o700)
    parent = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    held = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        directory = native._Directory(held, parent, entry.name, os.fstat(held))
        directory.validate()
        entry.rename(tmp_path / "held")
        entry.symlink_to(tmp_path / "held", target_is_directory=True)
        with pytest.raises(native.PosixPinError) as caught:
            directory.validate()
        assert caught.value.reason == "ancestor_changed"
    finally:
        os.close(held)
        os.close(parent)


def test_symlinked_executable_leaf_is_not_regular_and_releases_directories(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native no-follow executable admission")
    native = module()
    target, digest = tool(tmp_path)
    leaf = tmp_path / "symlink"
    leaf.symlink_to(target.name)
    descriptors: list[int] = []

    class ObservedOpens:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def open(self, *args: Any, **kwargs: Any) -> int:
            fd = os.open(*args, **kwargs)
            descriptors.append(fd)
            return fd

    monkeypatch.setattr(native, "os", ObservedOpens())
    with pytest.raises(native.PosixPinError) as caught:
        with native.pin_posix_executable(leaf, digest):
            pytest.fail("symlinked executable leaf was admitted")

    assert caught.value.reason == "not_regular"
    assert descriptors
    for fd in descriptors:
        with pytest.raises(OSError) as closed:
            os.fstat(fd)
        assert closed.value.errno == errno.EBADF


@pytest.mark.parametrize("progress", [0, -1])
def test_sealed_copy_refuses_the_first_nonprogress_write_and_releases_owners(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, progress: int
) -> None:
    if sys.platform != "linux":
        pytest.skip("native anonymous executable copy")
    native = module()
    path, digest = tool(tmp_path)
    writes = 0
    descriptors: set[int] = set()

    class Nonprogress:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def open(self, *args: Any, **kwargs: Any) -> int:
            fd = os.open(*args, **kwargs)
            descriptors.add(fd)
            return fd

        def memfd_create(self, *args: Any, **kwargs: Any) -> int:
            fd = os.memfd_create(*args, **kwargs)
            descriptors.add(fd)
            return fd

        def write(self, fd: int, data: bytes | memoryview) -> int:
            nonlocal writes
            os.fstat(fd)
            assert data and writes == 0, "sealed copy retried after nonprogress"
            writes += 1
            return progress

    monkeypatch.setattr(native, "os", Nonprogress())
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    with pytest.raises(native.PosixPinError) as caught:
        with native.pin_posix_executable(path, digest, prefer="sealed_memfd"):
            pytest.fail("nonprogress copy was admitted")
    assert caught.value.reason == "short_sealed_write" and writes == 1
    assert descriptors
    for fd in descriptors:
        with pytest.raises(OSError):
            os.fstat(fd)


@pytest.mark.parametrize("caller_failed", [False, True])
def test_descriptor_cleanup_releases_all_owners_and_preserves_the_first_error(
    monkeypatch: pytest.MonkeyPatch, caller_failed: bool
) -> None:
    if sys.platform != "linux":
        pytest.skip("native descriptor cleanup errors")
    native = module()
    descriptors = os.pipe()
    errors = [OSError("first close report"), OSError("second close report")]
    closed: list[int] = []

    class Closing:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def close(self, fd: int) -> None:
            os.close(fd)
            closed.append(fd)
            raise errors[descriptors.index(fd)]

    monkeypatch.setattr(native, "os", Closing())
    failure = RuntimeError("caller failed before cleanup")
    try:
        if caller_failed:
            with pytest.raises(RuntimeError) as caught:
                try:
                    raise failure
                finally:
                    native._close_descriptors((*descriptors, descriptors[0]))
            assert caught.value is failure
        else:
            with pytest.raises(OSError) as close_error:
                native._close_descriptors((*descriptors, descriptors[0]))
            assert close_error.value is errors[0]
        assert closed == list(descriptors)
        for fd in descriptors:
            with pytest.raises(OSError):
                os.fstat(fd)
    finally:
        for fd in descriptors:
            try:
                os.close(fd)
            except OSError:
                pass


@pytest.mark.parametrize("mode", ["fd_verified", "sealed_memfd"])
@pytest.mark.parametrize("operation", ["validate", "validate_source"])
def test_closed_pin_stays_closed_when_os_reuses_all_its_descriptor_numbers(
    tmp_path: Path, mode: str, operation: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native descriptor-number reuse")
    import fcntl

    native = module()
    path, digest = tool(tmp_path)
    pin = native._admit(path, digest, mode, None)
    descriptors = {pin.fd, pin.source_fd, *(directory.fd for directory in pin.directories)}
    retained: dict[int, int] = {}
    restored: set[int] = set()
    try:
        for fd in descriptors:
            retained[fd] = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, max(descriptors) + 1)
        pin.close()
        # Real descriptor-number reuse must not revive a closed admission capability.
        for fd, duplicate in retained.items():
            os.dup2(duplicate, fd, inheritable=False)
            restored.add(fd)
        with pytest.raises(native.PosixPinError) as caught:
            getattr(pin, operation)()
        assert caught.value.reason == "pin_closed"
    finally:
        pin.close()
        for fd in restored:
            os.close(fd)
        for fd in retained.values():
            os.close(fd)


@pytest.mark.parametrize("missing", ["write", "grow", "shrink", "seal", "all", "size"])
def test_sealed_pin_rechecks_actual_reused_descriptor_size_and_each_required_seal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native memfd seal boundary")
    import fcntl

    native = module()
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    path, digest = tool(tmp_path)
    pin = native._admit(path, digest, "sealed_memfd", None)
    replacement = os.memfd_create("owned-replacement", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    seals = dict(
        write=fcntl.F_SEAL_WRITE,
        grow=fcntl.F_SEAL_GROW,
        shrink=fcntl.F_SEAL_SHRINK,
        seal=fcntl.F_SEAL_SEAL,
    )
    try:
        assert pin.mode == "sealed_memfd"
        os.ftruncate(replacement, path.stat().st_size - (1 if missing == "size" else 0))
        selected = 0
        for name, value in seals.items():
            if missing not in {name, "all"}:
                selected |= value
        fcntl.fcntl(replacement, fcntl.F_ADD_SEALS, selected)
        # Rebind the real OS resource; keep the carrier's private state untouched.
        os.dup2(replacement, pin.fd, inheritable=False)
        with pytest.raises(native.PosixPinError) as caught:
            pin.validate()
        assert caught.value.reason == "sealed_pin_changed"
    finally:
        pin.close()
        os.close(replacement)


def test_verified_pin_checks_reused_source_descriptor_independently_of_unchanged_locator(
    tmp_path: Path,
) -> None:
    path, digest = tool(tmp_path)
    other, _ = tool(tmp_path, "different-inode")
    native = module()
    pin = native._admit(path, digest, "fd_verified", None)
    replacement = os.open(other, os.O_RDONLY)
    try:
        os.dup2(replacement, pin.source_fd, inheritable=False)
        with pytest.raises(native.PosixPinError) as caught:
            pin.validate_source()
        assert caught.value.reason == "identity_changed"
    finally:
        pin.close()
        os.close(replacement)


def invoke(path: str) -> MediaProcessInvocation:
    from decimal import Decimal

    return MediaProcessInvocation(
        tool="ffmpeg",
        executable=path,
        argv=(path,),
        timeout_seconds=Decimal("2"),
        protocol_whitelist=("file",),
        format_whitelist=("mp4",),
        codec_whitelist=("h264",),
        max_stdout_bytes=4096,
        max_stderr_bytes=4096,
    )


def test_default_public_pin_runs_native_descriptor_and_keeps_four_field_identity(
    posix_tool: PosixTool,
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = posix_tool("true", "tool")
    with pin_exact_executable(path, digest) as identity:
        assert len(identity) == 4
        carrier = module().active_spawn_pin(str(path))
        assert carrier is not None and carrier.mode == "fd_verified"
        assert carrier.fallback_reason is None
        assert carrier.exec_path.startswith("/proc/self/fd/")
        capture = SubprocessMediaRunner().run(invoke(str(path)))
        assert capture.status is ProcessStatus.SUCCEEDED
        assert capture.exit_code == 0


def test_media_runner_keeps_pinned_bytes_and_argument_tail_when_locator_changes_at_spawn(
    posix_tool: PosixTool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from dataclasses import replace

    runner_module = importlib.import_module("comfyui_h3_context.adapters.media_subprocess")
    path, digest = posix_tool("echo", "echo-tool")
    replacement, _ = posix_tool("true", "replacement")
    calls = 0

    class Spawn:
        def __getattr__(self, name: str) -> object:
            return getattr(subprocess, name)

        def Popen(self, argv: tuple[str, ...], **kwargs: Any) -> subprocess.Popen[bytes]:
            nonlocal calls
            calls += 1
            assert calls == 1
            pin = module().active_spawn_pin(str(path))
            assert pin is not None
            assert kwargs == dict(
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                shell=False,
                start_new_session=True,
                close_fds=True,
                pass_fds=(pin.fd,),
                env={"LC_ALL": "C", "TMPDIR": tempfile.gettempdir(), "AV_LOG_FORCE_NOCOLOR": "1"},
            )
            os.replace(replacement, path)
            return cast(subprocess.Popen[bytes], subprocess.Popen(argv, **kwargs))

    monkeypatch.setattr(runner_module, "subprocess", Spawn())
    with pytest.raises(ExecutableAdmissionError, match="^adapter_capability_changed$"):
        with pin_exact_executable(path, digest):
            capture = SubprocessMediaRunner().run(
                replace(invoke(str(path)), argv=(str(path), "first-argument", "second argument"))
            )
            assert capture.status is ProcessStatus.SUCCEEDED and capture.exit_code == 0
            assert capture.stdout == b"first-argument second argument\n"
    assert calls == 1


@pytest.mark.parametrize("change", ["mode", "replace"])
def test_runner_translates_active_native_admission_failure_before_spawn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    native = module()
    path, digest = tool(tmp_path)
    runner = importlib.import_module("comfyui_h3_context.adapters.media_subprocess")

    class ExpectedRunnerTranslation(Exception):
        pass

    class NoSpawn:
        def __getattr__(self, name: str) -> object:
            if name == "Popen":
                pytest.fail("changed native capability reached spawn")
            return getattr(subprocess, name)

    monkeypatch.setattr(runner, "subprocess", NoSpawn())
    with pytest.raises(ExpectedRunnerTranslation), native.active_pin(path, digest):
        if change == "mode":
            path.chmod(0o777)
        else:
            replacement, _ = tool(tmp_path, "changed-tool")
            os.replace(replacement, path)
        with pytest.raises(ExecutableAdmissionError) as caught:
            SubprocessMediaRunner().run(invoke(str(path)))
        assert str(caught.value) == "adapter_capability_changed"
        assert isinstance(caught.value.__cause__, native.PosixPinError)
        # Leave through the caller-error path, so no public wrapper can translate
        # the runner's own error for it or hide a wrong diagnostic.
        with pytest.raises(native.PosixPinError):
            native.active_spawn_pin(str(path))
        raise ExpectedRunnerTranslation()


@pytest.mark.parametrize("pinned", [False, True])
def test_media_runner_never_retries_permission_denial_without_a_sealed_pin(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    pinned: bool,
) -> None:
    from contextlib import nullcontext

    runner_module = importlib.import_module("comfyui_h3_context.adapters.media_subprocess")
    path, digest = tool(tmp_path)
    calls = 0

    class Denied:
        def __getattr__(self, name: str) -> object:
            return getattr(subprocess, name)

        def Popen(self, *args: object, **kwargs: object) -> NoReturn:
            nonlocal calls
            calls += 1
            raise PermissionError("injected execution denial")

    monkeypatch.setattr(runner_module, "subprocess", Denied())
    with pin_exact_executable(path, digest) if pinned else nullcontext():
        capture = SubprocessMediaRunner().run(invoke(str(path)))
    assert capture.status is ProcessStatus.SPAWN_FAILED and capture.exit_code is None
    assert capture.cleanup_succeeded and capture.stdout == capture.stderr == b""
    assert calls == 1


def test_sealed_exec_survives_substitution_and_context_exit_but_new_pin_refuses(
    posix_tool: PosixTool,
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = posix_tool("true", "tool")
    replacement, _ = posix_tool("echo", "replacement")
    import fcntl

    with module().pin_posix_executable(path, digest, prefer="sealed_memfd") as pinned:
        assert pinned.mode == "sealed_memfd"
        assert fcntl.fcntl(pinned.fd, fcntl.F_GET_SEALS) & fcntl.F_SEAL_WRITE
        with pytest.raises(OSError) as error:
            os.write(pinned.fd, b"changed")
        import errno

        assert error.value.errno == errno.EPERM
        os.replace(replacement, path)
        result = subprocess.run(
            [pinned.exec_path], pass_fds=(pinned.fd,), timeout=2, capture_output=True
        )
        assert result.returncode == 0
        assert result.stdout == result.stderr == b""
        pinned.validate()
    with pytest.raises(ExecutableAdmissionError, match="adapter_capability_changed"):
        with pin_exact_executable(path, digest):
            pytest.fail("a new pin must re-admit the substituted path")


@pytest.mark.parametrize("change", ["replace", "inplace", "mode", "links"])
def test_fallback_drift_refuses_at_actual_spawn_before_tool_runs(
    tmp_path: Path, change: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = tool(tmp_path)
    with pytest.raises(ExecutableAdmissionError, match="adapter_capability_changed"):
        with pin_exact_executable(path, digest):
            if change == "replace":
                other, _ = tool(tmp_path, "other")
                os.replace(other, path)
            elif change == "inplace":
                path.chmod(0o700)
                with path.open("r+b") as output:
                    output.write(b"broken")
            elif change == "mode":
                path.chmod(0o777)
            else:
                os.link(path, tmp_path / "alias")
            SubprocessMediaRunner().run(invoke(str(path)))
            pytest.fail("invalid active pin reached spawn")


@pytest.mark.parametrize(
    "change", ["digest", "symlink", "ancestor_link", "links", "writable", "parent"]
)
def test_native_admission_negatives(tmp_path: Path, change: str) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    base = tmp_path / "private"
    base.mkdir(mode=0o700)
    path, digest = tool(base)
    if change == "digest":
        digest = "0" * 64
    elif change == "symlink":
        alias = base / "alias"
        alias.symlink_to(path)
        path = alias
    elif change == "ancestor_link":
        alias = tmp_path / "alias"
        alias.symlink_to(base, target_is_directory=True)
        path = alias / path.name
    elif change == "links":
        os.link(path, base / "alias")
    elif change == "writable":
        path.chmod(0o707)
    else:
        base.chmod(0o777)

    def charge(count: int) -> None:
        assert change == "digest", "unsafe executable was read before metadata admission"

    with pytest.raises(ExecutableAdmissionError, match="adapter_capability_changed") as refused:
        with pin_exact_executable(path, digest, charge=charge):
            pytest.fail("unsafe executable admitted")
    if change == "digest":
        assert isinstance(refused.value.__cause__, module().PosixPinError)
        assert refused.value.__cause__.reason == "digest_mismatch"


def test_native_foreign_owner_is_the_actual_rejection_predicate(posix_tool: PosixTool) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    if os.geteuid() == 0:
        pytest.skip("requires a real foreign root-owned executable")
    path, digest = posix_tool("true", None)
    with pytest.raises(module().PosixPinError) as error:
        with module().pin_posix_executable(path, digest):
            pytest.fail("foreign media owner admitted")
    assert error.value.reason == "foreign_owner"


def test_scope_reuses_hash_but_only_active_thread_context_can_spawn(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = tool(tmp_path)
    charged: list[int] = []
    with executable_pin_scope():
        with pin_exact_executable(path, digest, charge=charged.append):
            pinned = module().active_spawn_pin(str(path))
            fd = pinned.fd
            other_thread: list[object] = []
            worker = threading.Thread(
                target=lambda: other_thread.append(module().active_spawn_pin(str(path)))
            )
            worker.start()
            worker.join(timeout=2)
            assert not worker.is_alive() and other_thread == [None]
        assert module().active_spawn_pin(str(path)) is None
        os.fstat(fd)
        with pin_exact_executable(path, digest, charge=charged.append):
            assert module().active_spawn_pin(str(path)).fd == fd
    with pytest.raises(OSError):
        os.fstat(fd)
    assert sum(charged) == path.stat().st_size


def test_default_never_allocates_memfd_and_caller_exception_is_preserved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = tool(tmp_path)

    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("default allocated a sealed copy")

    monkeypatch.setattr(os, "memfd_create", forbidden)

    class CallerFailure(RuntimeError):
        pass

    failure = CallerFailure("closed caller failure")
    with pytest.raises(CallerFailure) as caught:
        with pin_exact_executable(path, digest, passthrough=(CallerFailure,)):
            raise failure
    assert caught.value is failure


@pytest.mark.parametrize("caller_error", [False, True])
def test_scope_closes_every_owned_pin_after_a_close_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caller_error: bool
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    first, first_digest = tool(tmp_path, "first")
    second, second_digest = tool(tmp_path, "second")
    descriptors: set[int] = set()
    original_close = os.close
    failures: list[OSError] = []

    class CallerFailure(RuntimeError):
        pass

    caller = CallerFailure("preserve this failure")

    def reported_close_failure(fd: int) -> None:
        original_close(fd)
        if fd in descriptors:
            failure = OSError("injected close report after actual release")
            failures.append(failure)
            raise failure

    monkeypatch.setattr(os, "close", reported_close_failure)
    with pytest.raises(CallerFailure if caller_error else OSError) as caught:
        with executable_pin_scope():
            for path, digest in ((first, first_digest), (second, second_digest)):
                with pin_exact_executable(path, digest):
                    carrier = module().active_spawn_pin(str(path))
                    descriptors.update([carrier.source_fd, carrier.fd])
                    descriptors.update(directory.fd for directory in carrier.directories)
            if caller_error:
                raise caller
    assert failures
    assert caught.value is (caller if caller_error else failures[0])
    for fd in descriptors:
        with pytest.raises(OSError):
            os.fstat(fd)


def test_hash_budget_failure_releases_admission_descriptors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = tool(tmp_path)
    opened: list[int] = []
    original_open = os.open

    def observed_open(
        path: str | bytes | os.PathLike[str] | os.PathLike[bytes],
        flags: int,
        mode: int = 0o777,
        *,
        dir_fd: int | None = None,
    ) -> int:
        fd = original_open(path, flags, mode, dir_fd=dir_fd)
        opened.append(fd)
        return fd

    class BudgetExceeded(BaseException):
        pass

    def charge(count: int) -> None:
        raise BudgetExceeded("bounded hash budget")

    monkeypatch.setattr(os, "open", observed_open)
    with pytest.raises(BudgetExceeded):
        with pin_exact_executable(path, digest, charge=charge, passthrough=(BudgetExceeded,)):
            pytest.fail("budget refusal admitted a pin")
    assert opened
    for fd in opened:
        with pytest.raises(OSError):
            os.fstat(fd)


def test_real_drvfs_descriptor_is_not_a_qualified_local_mount() -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    if not str(Path(__file__).absolute()).startswith("/mnt/"):
        pytest.skip("requires this WSL mounted workspace")
    fd = os.open(__file__, os.O_RDONLY | os.O_CLOEXEC)
    try:
        with pytest.raises(module().PosixPinError) as error:
            module()._filesystem(fd)
        assert error.value.reason == "filesystem_unqualified"
    finally:
        os.close(fd)


def test_denied_sealed_creation_uses_only_the_verified_source_descriptor(
    posix_tool: PosixTool, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    import errno

    path, digest = posix_tool("true", "tool")

    def denied(name: str, flags: int) -> int:
        raise PermissionError(errno.EACCES, "injected sealed creation denial")

    monkeypatch.setattr(os, "memfd_create", denied)
    with module().pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
        assert pin.mode == "fd_verified" and pin.fd == pin.source_fd
        assert pin.fallback_reason == "sealed_creation_unavailable"
        result = subprocess.run([pin.exec_path], pass_fds=(pin.fd,), timeout=2)
        assert result.returncode == 0


@pytest.mark.parametrize("write_size", [4096, 1024 * 1024])
def test_sealed_copy_preserves_every_byte_with_bounded_partial_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, write_size: int
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux descriptor semantics")
    import errno
    import fcntl

    payload = Path("/usr/bin/true").read_bytes()
    payload += bytes(1024 * 1024 + 17 - len(payload))
    path = tmp_path / "bounded-copy"
    path.write_bytes(payload)
    path.chmod(0o500)
    expected = hashlib.sha256(payload).hexdigest()
    original_os = os
    copied = 0

    class PartialWrites:
        def __getattr__(self, name: str) -> object:
            return getattr(original_os, name)

        def write(self, fd: int, data: bytes | memoryview) -> int:
            nonlocal copied
            count = 1 if copied == 0 else min(len(data), write_size)
            # Keep this budget independent of admission progress: a broken retry must
            # fail before repeated writes can grow an anonymous executable without bound.
            assert copied + count <= len(payload), "sealed copy repeated source bytes"
            written = original_os.write(fd, data[:count])
            copied += written
            return written

    pin_module = module()
    monkeypatch.setattr(pin_module, "os", PartialWrites())
    monkeypatch.setattr(pin_module, "_SEALED_EXEC_DISABLED", False)
    charges: list[int] = []
    with pin_module.pin_posix_executable(
        path, expected, prefer="sealed_memfd", charge=charges.append
    ) as pin:
        assert pin.mode == "sealed_memfd"
        assert copied == len(payload) == sum(charges)
        assert charges and max(charges) <= 1024 * 1024
        assert os.fstat(pin.fd).st_size == len(payload)
        assert os.pread(pin.fd, len(payload), 0) == payload
        assert pin.digest == expected
        required = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
        assert fcntl.fcntl(pin.fd, fcntl.F_GET_SEALS) & required == required
        descriptors = {pin.fd, pin.source_fd, *(directory.fd for directory in pin.directories)}
    for descriptor in descriptors:
        with pytest.raises(OSError) as error:
            os.fstat(descriptor)
        assert error.value.errno == errno.EBADF


@pytest.mark.parametrize(
    "kind", ["closed", "passthrough", "unmatched_passthrough", "value", "base", "runtime", "os"]
)
def test_public_pin_preserves_caller_error_identity_and_closed_translation(
    tmp_path: Path, kind: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux descriptor semantics")
    path, digest = tool(tmp_path)

    class CallerAbort(BaseException):
        pass

    errors = {
        "closed": ExecutableAdmissionError("adapter_unavailable"),
        "passthrough": RuntimeError("explicitly passed caller error"),
        "unmatched_passthrough": RuntimeError("different from the permitted caller error"),
        "value": ValueError("unexpected caller value"),
        "base": CallerAbort("caller abort"),
        "runtime": RuntimeError("unlisted runtime failure"),
        "os": OSError("unlisted operating system failure"),
    }
    failure = errors[kind]
    translated = kind in {"runtime", "os", "unmatched_passthrough"}
    expected = ExecutableAdmissionError if translated else type(failure)
    passthrough = (
        (RuntimeError,)
        if kind == "passthrough"
        else (ValueError,)
        if kind == "unmatched_passthrough"
        else ()
    )
    with pytest.raises(expected) as caught:
        with pin_exact_executable(path, digest, passthrough=passthrough):
            raise failure
    if translated:
        assert str(caught.value) == "adapter_capability_changed"
        assert caught.value.__cause__ is failure
    else:
        assert caught.value is failure
    assert module().active_spawn_pin(str(path)) is None


def test_ancestor_replacement_invalidates_a_retained_descriptor(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux directory descriptors")
    original = tmp_path / "owned"
    original.mkdir(mode=0o700)
    path, digest = tool(original)
    with pytest.raises(module().PosixPinError) as caught:
        with module().pin_posix_executable(path, digest) as pin:
            original.rename(tmp_path / "retained-original")
            original.mkdir(mode=0o700)
            tool(original)
            pin.validate()
    assert caught.value.reason == "ancestor_changed"
    with pytest.raises(OSError):
        os.fstat(pin.fd)


def test_denied_sealed_exec_latches_verified_fallback_for_later_admissions(
    posix_tool: PosixTool, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux sealed descriptor semantics")
    pin_module = module()
    monkeypatch.setattr(pin_module, "_SEALED_EXEC_DISABLED", False)
    path, digest = posix_tool("true", "tool")
    calls: list[int] = []
    real_create = os.memfd_create

    class Creates:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def memfd_create(self, name: str, flags: int) -> int:
            descriptor = real_create(name, flags)
            calls.append(descriptor)
            return descriptor

    monkeypatch.setattr(pin_module, "os", Creates())
    with pin_module.pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
        assert pin.mode == "sealed_memfd" and pin.fallback_reason is None
        sealed = pin.fd
        pin.fallback_after_denied_exec()
        assert pin.mode == "fd_verified" and pin.fd == pin.source_fd
        assert pin.fallback_reason == "sealed_exec_denied"
        with pytest.raises(OSError):
            os.fstat(sealed)
        assert subprocess.run([pin.exec_path], pass_fds=(pin.fd,), timeout=2).returncode == 0
        with pytest.raises(pin_module.PosixPinError) as caught:
            pin.fallback_after_denied_exec()
        assert caught.value.reason == "invalid_fallback"
    assert len(calls) == 1
    with pin_module.pin_posix_executable(path, digest, prefer="sealed_memfd") as later:
        assert later.mode == "fd_verified" and later.fd == later.source_fd
        assert later.fallback_reason == "sealed_exec_denied"
        assert len(calls) == 1


@pytest.mark.parametrize("close_errno", [errno.EIO, errno.EINTR])
def test_denied_sealed_exec_close_error_does_not_close_reused_descriptor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, close_errno: int
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux close releases the descriptor before reporting an error")
    pin_module = module()
    monkeypatch.setattr(pin_module, "_SEALED_EXEC_DISABLED", False)
    path, digest = tool(tmp_path)
    real_close = os.close
    reused: list[int] = []
    attempts: list[int] = []
    close_error = OSError(close_errno, "sealed descriptor close reported an error")
    sealed = -1

    class ReleasesThenRaises:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def close(self, fd: int) -> None:
            attempts.append(fd)
            real_close(fd)
            if fd == sealed and not reused:
                replacement = os.open("/dev/null", os.O_RDONLY | os.O_CLOEXEC)
                if replacement != fd:
                    os.dup2(replacement, fd, inheritable=False)
                    real_close(replacement)
                reused.append(fd)
                raise close_error

    monkeypatch.setattr(pin_module, "os", ReleasesThenRaises())
    try:
        with pytest.raises(OSError) as caught:
            with pin_module.pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
                assert pin.mode == "sealed_memfd"
                sealed = pin.fd
                owned = [pin.source_fd, *(directory.fd for directory in pin.directories)]
                pin.fallback_after_denied_exec()
        assert caught.value is close_error
        assert reused == [sealed]
        os.fstat(sealed)
        assert attempts.count(sealed) == 1
        for fd in owned:
            with pytest.raises(OSError):
                os.fstat(fd)
    finally:
        for fd in reused:
            try:
                real_close(fd)
            except OSError:
                pass


def test_closed_pin_is_idempotent_and_never_validates_after_release(tmp_path: Path) -> None:
    path, digest = tool(tmp_path)
    with pytest.raises(module().PosixPinError) as exit_error:
        with module().pin_posix_executable(path, digest) as pin:
            pin.close()
            pin.close()
            for validate in (pin.validate, pin.validate_source):
                with pytest.raises(module().PosixPinError) as caught:
                    validate()
                assert caught.value.reason == "pin_closed"
    # Context exit must also refuse the released authority.
    assert exit_error.value.reason == "pin_closed"


def test_uppercase_digest_reuses_the_same_scoped_pin_and_rejects_other_locator(
    tmp_path: Path,
) -> None:
    path, digest = tool(tmp_path)
    charges: list[int] = []
    with executable_pin_scope():
        with pin_exact_executable(path, digest.upper(), charge=charges.append):
            first = module().active_spawn_pin(str(path))
            assert first is not None
            assert module().active_spawn_pin(str(tmp_path / "other")) is None
            descriptor = first.fd
        with pin_exact_executable(path, digest, charge=charges.append):
            assert module().active_spawn_pin(str(path)).fd == descriptor
    assert sum(charges) == path.stat().st_size


@pytest.mark.parametrize("name", ["systemctl", "systemd-run"])
def test_system_helper_pin_uses_the_separate_root_owner_policy(name: str) -> None:
    path = Path("/usr/bin") / name
    if not path.is_file():
        pytest.skip("optional systemd executable is absent")
    with module().pin_system_helper(name) as pin:
        assert pin.path == path and pin.trusted_system is True
        assert pin.mode == "fd_verified" and pin.fd == pin.source_fd
        assert pin.digest == hashlib.sha256(path.read_bytes()).hexdigest()
        pin.validate()
        descriptor = pin.fd
    with pytest.raises(OSError):
        os.fstat(descriptor)
    for invalid in ("", "other", "/usr/bin/" + name, "../" + name):
        with pytest.raises(module().PosixPinError) as caught:
            with module().pin_system_helper(invalid):
                pytest.fail("unapproved root-owned helper admitted")
        assert caught.value.reason == "invalid_system_helper"


@pytest.mark.parametrize("change", ["replace", "mode", "links"])
def test_sealed_fallback_revalidates_source_before_changing_pin_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    pin_module = module()
    monkeypatch.setattr(pin_module, "_SEALED_EXEC_DISABLED", False)
    path, digest = tool(tmp_path)
    with pin_module.pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
        if change == "replace":
            replacement, _ = tool(tmp_path, "replacement")
            os.replace(replacement, path)
            # The retained source is now unlinked: metadata rejects st_nlink=0
            # before the later pathname/descriptor fingerprint comparison.
            reason = "multiple_links"
        elif change == "mode":
            path.chmod(0o707)
            reason = "unsafe_mode"
        else:
            os.link(path, tmp_path / "alias")
            reason = "multiple_links"
        with pytest.raises(pin_module.PosixPinError) as caught:
            pin.fallback_after_denied_exec()
        assert caught.value.reason == reason
        assert pin.mode == "sealed_memfd" and pin.fd != pin.source_fd
        assert pin.fallback_reason is None
        pin.validate()
        future_path, future_digest = tool(tmp_path, "future")
        with pin_module.pin_posix_executable(
            future_path, future_digest, prefer="sealed_memfd"
        ) as future:
            assert future.mode == "sealed_memfd"


def test_pin_request_refuses_unknown_modes_and_malformed_digests(tmp_path: Path) -> None:
    path, digest = tool(tmp_path)
    cases = [
        (digest, ""),
        (digest, "unknown"),
        ("", "fd_verified"),
        ("a" * 63, "fd_verified"),
        ("a" * 65, "fd_verified"),
        ("g" * 64, "fd_verified"),
        (" " + digest, "fd_verified"),
    ]
    for claimed, mode in cases:
        with pytest.raises(module().PosixPinError) as caught:
            with module().pin_posix_executable(path, claimed, prefer=mode):
                pytest.fail("invalid pin request admitted")
        assert caught.value.reason == "invalid_pin_request"


@pytest.mark.parametrize("code", ["ENOSYS", "EACCES", "EPERM", "EIO"])
def test_sealed_creation_falls_back_only_for_supported_refusals_and_closes_fds(
    posix_tool: PosixTool, monkeypatch: pytest.MonkeyPatch, code: str
) -> None:
    import errno

    pin_module = module()
    monkeypatch.setattr(pin_module, "_SEALED_EXEC_DISABLED", False)
    path, digest = posix_tool("true", "tool")
    failure = OSError(getattr(errno, code), "injected sealed creation failure")
    opened: list[int] = []

    class Opens:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def open(self, *args: Any, **kwargs: Any) -> int:
            descriptor = os.open(*args, **kwargs)
            opened.append(descriptor)
            return descriptor

        def memfd_create(self, name: str, flags: int) -> int:
            raise failure

    monkeypatch.setattr(pin_module, "os", Opens())
    if code == "EIO":
        with pytest.raises(OSError) as caught:
            with pin_module.pin_posix_executable(path, digest, prefer="sealed_memfd"):
                pytest.fail("unexpected allocation failure was suppressed")
        assert caught.value is failure
    else:
        with pin_module.pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
            assert pin.mode == "fd_verified" and pin.fd == pin.source_fd
            assert pin.fallback_reason == "sealed_creation_unavailable"
            assert subprocess.run([pin.exec_path], pass_fds=(pin.fd,), timeout=2).returncode == 0
    assert opened
    for descriptor in opened:
        with pytest.raises(OSError):
            os.fstat(descriptor)


def test_locator_walk_accepts_the_root_boundary_and_refuses_relative_or_parent_parts() -> None:
    pin_module = module()
    directories = pin_module._walk(Path("/unopened-tool"))
    try:
        assert len(directories) == 1
        assert directories[0].name == "/" and directories[0].parent is None
        directories[0].validate()
    finally:
        for directory in directories:
            os.close(directory.fd)
    for invalid in (Path("tool"), Path("/"), Path("/parent/../tool")):
        with pytest.raises(pin_module.PosixPinError) as caught:
            pin_module._walk(invalid)
        assert caught.value.reason == "unsafe_locator"


def test_descriptor_drain_keeps_an_active_abort_and_releases_later_fds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import errno
    import importlib
    import os as real_os
    import sys

    if sys.platform != "linux":
        pytest.skip("native descriptor cleanup")
    pin_module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    primary = Abort("primary interrupt before descriptor cleanup")
    secondary = Abort("secondary interrupt inside descriptor cleanup")
    later = OSError(errno.EIO, "late released descriptor")
    # Windows stubs omit this Linux-only flag; retain the dynamic lookup.
    flags = real_os.O_RDONLY | getattr(real_os, "O_CLOEXEC")  # noqa: B009
    fds = [real_os.open("/dev/null", flags) for _ in range(2)]
    attempts: list[int] = []

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempts.append(fd)
            real_os.close(fd)
            if fd == fds[0]:
                raise secondary
            raise later

    monkeypatch.setattr(pin_module, "os", ClosingOS())
    try:
        with pytest.raises(Abort) as caught:
            try:
                raise primary
            except BaseException:
                pin_module._close_descriptors(fds)
                raise
        assert caught.value is primary
        assert attempts == fds
        for fd in fds:
            with pytest.raises(OSError):
                real_os.fstat(fd)
    finally:
        for fd in fds:
            if fd not in attempts:
                real_os.close(fd)


def test_descriptor_drain_preserves_first_abort_and_closes_every_snapshot_fd(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import errno
    import importlib
    import os as real_os
    import sys

    if sys.platform != "linux":
        pytest.skip("native descriptor release and reuse")
    pin_module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    first_abort = Abort("first cleanup interrupt")
    later_abort = Abort("later cleanup interrupt")
    later_oserror = OSError(errno.EIO, "later released descriptor")
    # Windows stubs omit this Linux-only flag; retain the dynamic lookup.
    flags = real_os.O_RDONLY | getattr(real_os, "O_CLOEXEC")  # noqa: B009
    fds = [real_os.open("/dev/null", flags) for _ in range(3)]
    attempts: list[int] = []
    reused: list[int] = []

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempts.append(fd)
            real_os.close(fd)
            if fd == fds[0] and not reused:
                replacement = real_os.open("/dev/null", flags)
                if replacement != fd:
                    real_os.dup2(replacement, fd, inheritable=False)
                    real_os.close(replacement)
                reused.append(fd)
                raise first_abort
            if fd == fds[1]:
                raise later_oserror
            if fd == fds[2]:
                raise later_abort

    monkeypatch.setattr(pin_module, "os", ClosingOS())
    try:
        with pytest.raises(Abort) as caught:
            pin_module._close_descriptors((fds[0], fds[1], fds[0], fds[2]))
        assert caught.value is first_abort
        assert attempts == fds
        assert reused == [fds[0]]
        real_os.fstat(reused[0])
        for fd in fds[1:]:
            with pytest.raises(OSError):
                real_os.fstat(fd)
    finally:
        # Only unseen originals and the explicitly owned replacement remain ours.
        for fd in fds:
            if fd not in attempts:
                real_os.close(fd)
        for fd in reused:
            real_os.close(fd)


def test_closing_retained_scope_generator_drains_pins_without_replacing_generator_exit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import hashlib
    import importlib
    import os as real_os
    import shutil
    import sys

    if sys.platform != "linux":
        pytest.skip("native retained scope generator cleanup")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    scope = module.posix_pin_scope()
    scope.__enter__()
    admitted: list[Any] = []
    fds: list[int] = []
    attempted: list[int] = []

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            real_os.close(fd)
            if fd in {pin.source_fd for pin in admitted}:
                raise Abort("subordinate retained pin cleanup interrupt")

    try:
        for name in ("first-tool", "second-tool"):
            path = tmp_path / name
            shutil.copyfile("/usr/bin/true", path)
            path.chmod(0o500)
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            with module.active_pin(path, digest) as pin:
                admitted.append(pin)
        fds = list(
            dict.fromkeys(
                fd
                for pin in admitted
                for fd in (
                    pin.source_fd,
                    pin.fd,
                    *(entry.fd for entry in reversed(pin.directories)),
                )
            )
        )
        with monkeypatch.context() as patch:
            patch.setattr(module, "os", ClosingOS())
            # close() injects a real GeneratorExit into this suspended contextmanager.
            assert scope.gen.close() is None
        assert attempted == fds and all(pin._closed for pin in admitted)
        assert getattr(module._STATE, "retained", None) is None
        for fd in fds:
            with pytest.raises(OSError):
                real_os.fstat(fd)
    finally:
        # A failed admission leaves the generator active; restore OS before closing it.
        if getattr(module._STATE, "retained", None) is not None:
            scope.gen.close()
        for fd in fds:
            if fd not in attempted:
                real_os.close(fd)


def test_retained_sealed_runner_retry_uses_verified_source_and_keeps_complete_argv(
    posix_tool: PosixTool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib
    import os as real_os
    import subprocess as real_subprocess
    import sys
    from dataclasses import replace

    if sys.platform != "linux":
        pytest.skip("native retained sealed runner integration")
    native = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    runner = importlib.import_module("comfyui_h3_context.adapters.media_subprocess")
    source, digest = posix_tool("echo", "retained-echo")
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    pin = native._admit(source, digest, "sealed_memfd", None)
    retired = pin.fd
    assert pin.mode == "sealed_memfd" and retired != pin.source_fd
    calls: list[tuple[str, ...]] = []
    processes: list[Any] = []
    arguments = ("first-argument", "second argument")

    def retained_pin(executable: str) -> object:
        assert executable == str(source)
        pin.validate()
        return pin

    class Spawn:
        def __getattr__(self, name: str) -> object:
            return getattr(real_subprocess, name)

        def Popen(self, argv: tuple[str, ...], **kwargs: Any) -> Any:
            calls.append(argv)
            assert len(calls) <= 2
            assert argv == (pin.exec_path, *arguments)
            assert kwargs == dict(
                stdin=real_subprocess.DEVNULL,
                stdout=real_subprocess.PIPE,
                stderr=real_subprocess.PIPE,
                shell=False,
                start_new_session=True,
                close_fds=True,
                pass_fds=(pin.fd,),
                env={"LC_ALL": "C", "TMPDIR": tempfile.gettempdir(), "AV_LOG_FORCE_NOCOLOR": "1"},
            )
            if len(calls) == 1:
                assert pin.mode == "sealed_memfd" and pin.fd == retired
                raise PermissionError("one denied sealed execution")
            assert pin.mode == "fd_verified" and pin.fd == pin.source_fd
            assert pin.fallback_reason == "sealed_exec_denied"
            with pytest.raises(OSError):
                real_os.fstat(retired)
            process = real_subprocess.Popen(argv, **kwargs)
            processes.append(process)
            return process

    monkeypatch.setattr(native, "active_spawn_pin", retained_pin)
    monkeypatch.setattr(runner, "subprocess", Spawn())
    try:
        invocation = replace(invoke(str(source)), argv=(str(source), *arguments))
        capture = runner.SubprocessMediaRunner().run(invocation)
        assert capture.status is runner.ProcessStatus.SUCCEEDED and capture.exit_code == 0
        assert capture.stdout == b"first-argument second argument\n" and capture.stderr == b""
        assert capture.cleanup_succeeded and len(calls) == 2 and len(processes) == 1
        assert processes[0].returncode == 0
        assert calls[0] == (f"/proc/self/fd/{retired}", *arguments)
        assert calls[1] == (f"/proc/self/fd/{pin.source_fd}", *arguments)
        pin.validate()
    finally:
        for process in processes:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=3)
        pin.close()


@pytest.mark.parametrize("failure_kind", ["source_drift", "released_close_error"])
def test_retained_sealed_runner_translates_fallback_failure_and_never_retries(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure_kind: str,
) -> None:
    import errno
    import hashlib
    import importlib
    import os as real_os
    import shutil
    import subprocess as real_subprocess
    import sys

    if sys.platform != "linux":
        pytest.skip("native retained sealed fallback refusal")
    native = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    runner = importlib.import_module("comfyui_h3_context.adapters.media_subprocess")
    admission = importlib.import_module("comfyui_h3_context.adapters.executable_admission")
    source = tmp_path / "retained-tool"
    shutil.copyfile("/usr/bin/true", source)
    source.chmod(0o500)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    pin = native._admit(source, digest, "sealed_memfd", None)
    retired = pin.fd
    assert pin.mode == "sealed_memfd" and retired != pin.source_fd
    owned = [pin.source_fd, retired, *(entry.fd for entry in reversed(pin.directories))]
    close_attempts: list[int] = []
    fallback_errors: list[BaseException] = []
    launches: list[tuple[str, ...]] = []
    close_error = OSError(errno.EIO, "sealed descriptor close failed after release")
    original_fallback = pin.fallback_after_denied_exec

    def retained_pin(executable: str) -> object:
        assert executable == str(source)
        pin.validate()
        return pin

    def fallback() -> None:
        try:
            original_fallback()
        except BaseException as error:
            fallback_errors.append(error)
            raise

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            close_attempts.append(fd)
            real_os.close(fd)
            if fd == retired and failure_kind == "released_close_error":
                raise close_error

    class Denied:
        def __getattr__(self, name: str) -> object:
            return getattr(real_subprocess, name)

        def Popen(self, argv: tuple[str, ...], **kwargs: Any) -> Any:
            launches.append(argv)
            assert len(launches) == 1, "refused fallback attempted a second spawn"
            assert pin.mode == "sealed_memfd"
            if failure_kind == "source_drift":
                source.chmod(0o777)
            raise PermissionError("sealed execution denied before fallback refusal")

    try:
        with monkeypatch.context() as patch:
            patch.setattr(native, "active_spawn_pin", retained_pin)
            patch.setattr(native, "os", ClosingOS())
            patch.setattr(pin, "fallback_after_denied_exec", fallback)
            patch.setattr(runner, "subprocess", Denied())
            try:
                with pytest.raises(admission.ExecutableAdmissionError) as caught:
                    runner.SubprocessMediaRunner().run(invoke(str(source)))
                assert str(caught.value) == "adapter_capability_changed"
                assert len(fallback_errors) == 1 and caught.value.__cause__ is fallback_errors[0]
                if failure_kind == "source_drift":
                    assert isinstance(fallback_errors[0], native.PosixPinError)
                    assert fallback_errors[0].reason == "unsafe_mode"
                else:
                    assert fallback_errors[0] is close_error
                assert len(launches) == 1
            finally:
                pin.close()
        assert len(close_attempts) == len(set(close_attempts)) == len(owned)
        assert set(close_attempts) == set(owned)
        for fd in owned:
            with pytest.raises(OSError):
                real_os.fstat(fd)
    finally:
        pin.close()


@pytest.mark.parametrize("later_interrupt", [False, True])
def test_descriptor_drain_preserves_ordinary_error_order_until_a_true_interrupt(
    monkeypatch: pytest.MonkeyPatch,
    later_interrupt: bool,
) -> None:
    import errno
    import importlib
    import os as real_os
    import sys

    if sys.platform != "linux":
        pytest.skip("native descriptor cleanup")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    primary = ValueError("ordinary caller error")
    ordinary = RuntimeError("first ordinary close error")
    interrupt = Abort("later true interrupt")
    fds = [real_os.open("/dev/null", real_os.O_RDONLY) for _ in range(3)]
    attempted: list[int] = []

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            real_os.close(fd)
            if fd == fds[0]:
                raise ordinary
            if fd == fds[1]:
                raise OSError(errno.EIO, "later ordinary released close error")
            if later_interrupt:
                raise interrupt

    monkeypatch.setattr(module, "os", ClosingOS())
    try:
        expected = interrupt if later_interrupt else ordinary
        with pytest.raises(type(expected)) as caught:
            try:
                raise primary
            except Exception:
                module._close_descriptors(fds)
                raise
        assert caught.value is expected
        assert attempted == fds
        for fd in fds:
            with pytest.raises(OSError):
                real_os.fstat(fd)
    finally:
        for fd in fds:
            if fd not in attempted:
                real_os.close(fd)


@pytest.mark.parametrize("grow", [False, True])
def test_pin_stream_cap_accepts_exact_size_and_refuses_post_stat_growth_before_charge(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    grow: bool,
) -> None:
    import hashlib
    import importlib
    import os as real_os
    import sys

    if sys.platform != "linux":
        pytest.skip("native descriptor stream")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    path = tmp_path / "bounded-stream"
    payload = b"bounded executable byte stream!!"
    path.write_bytes(payload)
    path.chmod(0o500)
    cap = len(payload)
    digest = hashlib.sha256(payload).hexdigest()
    acquired: list[int] = []
    attempts: list[int] = []
    consumed = 0
    grown = False
    charged: list[int] = []

    class StreamOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def open(self, *args: Any, **kwargs: Any) -> int:
            fd = real_os.open(*args, **kwargs)
            acquired.append(fd)
            return fd

        def read(self, fd: int, count: int) -> bytes:
            nonlocal consumed, grown
            if grow and consumed == cap and not grown:
                # Metadata and the original byte stream were actually read before growth.
                path.chmod(0o700)
                with path.open("ab") as writer:
                    writer.write(b"++")
                path.chmod(0o500)
                grown = True
            part = real_os.read(fd, min(count, 7))
            consumed += len(part)
            return part

        def close(self, fd: int) -> None:
            attempts.append(fd)
            real_os.close(fd)

    monkeypatch.setattr(module, "MAX_EXECUTABLE_BYTES", cap)
    monkeypatch.setattr(module, "os", StreamOS())
    try:
        if grow:
            with pytest.raises(module.PosixPinError) as caught:
                with module.pin_posix_executable(path, digest, charge=charged.append):
                    pytest.fail("grew beyond the admitted stream limit")
            assert caught.value.reason == "size_limit"
            assert grown and consumed == cap + 2
        else:
            with module.pin_posix_executable(path, digest, charge=charged.append) as pin:
                assert pin.digest == digest and pin.fingerprint[2] == cap
            assert consumed == cap
        assert sum(charged) == cap
        assert len(attempts) == len(set(attempts)) == len(acquired)
        assert set(attempts) == set(acquired)
        for fd in acquired:
            with pytest.raises(OSError):
                real_os.fstat(fd)
    finally:
        for fd in acquired:
            if fd not in attempts:
                real_os.close(fd)


def test_untrusted_native_admission_refuses_missing_digest_before_any_directory_open(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib
    import sys

    if sys.platform != "linux":
        pytest.skip("native admission guard")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    walked: list[Path] = []

    def forbidden_walk(path: Path) -> object:
        walked.append(path)
        pytest.fail("missing digest reached directory admission")

    monkeypatch.setattr(module, "_walk", forbidden_walk)
    with pytest.raises(module.PosixPinError) as caught:
        module._admit(tmp_path / "unused", None, "fd_verified", None)
    assert caught.value.reason == "invalid_pin_request" and walked == []


def test_denied_sealed_exec_records_complete_carrier_transition_before_late_close_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import errno
    import hashlib
    import importlib
    import os as real_os
    import shutil
    import sys

    if sys.platform != "linux":
        pytest.skip("native sealed carrier transition")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    path = tmp_path / "tool"
    shutil.copyfile("/usr/bin/true", path)
    path.chmod(0o500)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    failure = OSError(errno.EIO, "sealed close failed after release")
    replaced: list[int] = []
    attempts: list[int] = []
    monkeypatch.setattr(module, "_SEALED_EXEC_DISABLED", False)
    pin = module._admit(path, digest, "sealed_memfd", None)
    try:
        assert pin.mode == "sealed_memfd" and pin.fd != pin.source_fd
        retired = pin.fd

        class ReleasingOS:
            def __getattr__(self, name: str) -> object:
                return getattr(real_os, name)

            def close(self, fd: int) -> None:
                attempts.append(fd)
                real_os.close(fd)
                if fd == retired and not replaced:
                    replacement = real_os.open("/dev/null", real_os.O_RDONLY)
                    if replacement != fd:
                        real_os.dup2(replacement, fd, inheritable=False)
                        real_os.close(replacement)
                    replaced.append(fd)
                    raise failure

        try:
            with monkeypatch.context() as patch:
                patch.setattr(module, "os", ReleasingOS())
                with pytest.raises(OSError) as caught:
                    pin.fallback_after_denied_exec()
                assert caught.value is failure
                assert pin.fd == pin.source_fd and pin.mode == "fd_verified"
                assert pin.fallback_reason == "sealed_exec_denied"
                assert module._SEALED_EXEC_DISABLED
                pin.validate()
                pin.close()
                assert attempts.count(retired) == 1
                real_os.fstat(retired)
        finally:
            for fd in replaced:
                real_os.close(fd)
    finally:
        pin.close()


@pytest.mark.parametrize("primary_abort", [False, True])
def test_retained_pin_scope_drains_every_pin_after_cleanup_interrupt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    primary_abort: bool,
) -> None:
    import hashlib
    import importlib
    import os as real_os
    import shutil
    import sys

    if sys.platform != "linux":
        pytest.skip("native admitted pin cleanup")
    pin_module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    primary = Abort("primary operation interrupt")
    first = Abort("first retained-pin cleanup interrupt")
    later = Abort("later retained-pin cleanup interrupt")
    admitted: list[Any] = []
    owned_fds: list[int] = []
    attempted: list[int] = []
    reused: list[int] = []

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            real_os.close(fd)
            if fd == admitted[0].source_fd and not reused:
                replacement = real_os.open("/dev/null", real_os.O_RDONLY)
                if replacement != fd:
                    real_os.dup2(replacement, fd, inheritable=False)
                    real_os.close(replacement)
                reused.append(fd)
                raise first
            if fd == admitted[1].source_fd:
                raise later

    try:
        with pytest.raises(Abort) as caught:
            with pin_module.posix_pin_scope():
                for name in ("first-tool", "second-tool"):
                    source = tmp_path / name
                    shutil.copyfile("/usr/bin/true", source)
                    source.chmod(0o500)
                    digest = hashlib.sha256(source.read_bytes()).hexdigest()
                    with pin_module.active_pin(source, digest) as pin:
                        admitted.append(pin)
                owned_fds = list(
                    dict.fromkeys(
                        fd
                        for pin in admitted
                        for fd in (
                            pin.source_fd,
                            pin.fd,
                            *(directory.fd for directory in reversed(pin.directories)),
                        )
                    )
                )
                monkeypatch.setattr(pin_module, "os", ClosingOS())
                if primary_abort:
                    raise primary
        assert caught.value is (primary if primary_abort else first)
        assert attempted == owned_fds
        assert all(pin._closed for pin in admitted)
        assert getattr(pin_module._STATE, "retained", None) is None
        real_os.fstat(reused[0])
        for fd in owned_fds:
            if fd not in reused:
                with pytest.raises(OSError):
                    real_os.fstat(fd)
    finally:
        for fd in owned_fds:
            if fd not in attempted:
                real_os.close(fd)
        for fd in reused:
            real_os.close(fd)


def test_walk_releases_a_directory_when_its_first_fstat_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import errno
    import importlib
    import os as real_os
    import sys

    if sys.platform != "linux":
        pytest.skip("native directory ownership")
    pin_module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    failure = OSError(errno.EIO, "directory metadata unavailable after open")
    opened: list[int] = []
    closed: list[int] = []

    class DirectoryOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def open(self, path: str, flags: int, *, dir_fd: int | None = None) -> int:
            fd = real_os.open(path, flags, dir_fd=dir_fd)
            opened.append(fd)
            return fd

        def fstat(self, fd: int) -> object:
            assert opened == [fd]
            raise failure

        def close(self, fd: int) -> None:
            closed.append(fd)
            real_os.close(fd)

    monkeypatch.setattr(pin_module, "os", DirectoryOS())
    try:
        with pytest.raises(OSError) as caught:
            pin_module._walk(tmp_path / "unopened-leaf")
        assert caught.value is failure
        assert len(opened) == 1
        assert closed == opened
        with pytest.raises(OSError):
            real_os.fstat(opened[0])
    finally:
        for fd in opened:
            if fd not in closed:
                real_os.close(fd)


@pytest.mark.parametrize("missing", ["memfd_create", "MFD_ALLOW_SEALING", "F_ADD_SEALS"])
def test_a_python_without_sealed_memfd_falls_back_to_the_verified_descriptor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    import fcntl

    native = module()
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    path, digest = tool(tmp_path)
    monkeypatch.delattr(fcntl if missing.startswith("F_") else os, missing)
    # A missing name alone is served by libc's function; without that too, nothing can seal a copy.
    monkeypatch.setattr(supervisor, "libc_memfd_create", lambda: None)
    with native.pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
        assert pin.mode == "fd_verified"
        assert pin.fallback_reason == "sealed_creation_unavailable"
        pin.validate()


@pytest.mark.parametrize("missing", ["memfd_create", "MFD_ALLOW_SEALING", "F_ADD_SEALS"])
def test_libcs_function_makes_the_sealed_copy_where_a_name_is_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    import fcntl

    native = module()
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    path, digest = tool(tmp_path)
    monkeypatch.delattr(fcntl if missing.startswith("F_") else os, missing)
    with native.pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
        assert pin.mode == "sealed_memfd" and pin.fallback_reason is None
        required = supervisor.required_seals(fcntl)
        held = cast(Any, fcntl).fcntl(pin.fd, supervisor.seal_value(fcntl, "F_GET_SEALS"))
        assert held & required == required
        pin.validate()
