"""Linux descriptor execution within the trusted host, not same-user attacker isolation.

fd_verified retains a hash-verified read descriptor, not a write-denying lock. A same-user
in-place write between final identity validation and exec remains possible. Explicit sealed pins
make their copied executable immutable; neither mode pins the host's dynamic libraries.
"""

from __future__ import annotations

import errno
import hashlib
import os
import re
import stat
import sys
import threading
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import cast

MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024
_CHUNK = 1024 * 1024
_LOCAL_FILESYSTEMS = frozenset({"ext4", "xfs", "btrfs", "f2fs", "tmpfs", "overlay"})
_STATE = threading.local()
_SEALED_EXEC_DISABLED = False
_ADMITTED = object()


class PosixPinError(RuntimeError):
    """Closed content-free refusal, preserving its diagnostic predicate."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__("adapter_capability_changed")


def _close_descriptors(descriptors: Iterable[int]) -> None:
    # CRITICAL: drain the whole snapshot once, even after an interrupt (BaseException outside
    # Exception). Never retry a failed close: Linux may already have reused that fd number.
    # An active interrupt stays primary; otherwise the first cleanup interrupt wins. Snapshot
    # acquisition and loop bytecodes still have interrupt windows; this is not signal-atomic.
    primary_error = sys.exc_info()[1]
    owned = tuple(dict.fromkeys(descriptors))
    first_interrupt: BaseException | None = None
    first_error: Exception | None = None
    first_oserror: OSError | None = None
    for fd in owned:
        try:
            os.close(fd)
        except BaseException as exc:
            if not isinstance(exc, Exception):
                if first_interrupt is None:
                    first_interrupt = exc
            elif isinstance(exc, OSError):
                if first_oserror is None:
                    first_oserror = exc
            elif first_error is None:
                first_error = exc
    if primary_error is not None and not isinstance(primary_error, Exception):
        return
    if first_interrupt is not None:
        raise first_interrupt
    if first_error is not None:
        raise first_error
    if first_oserror is not None and primary_error is None:
        raise first_oserror


def _fingerprint(value: os.stat_result) -> tuple[int, int, int, int, int]:
    return value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns


def _same_entry(a: os.stat_result, b: os.stat_result) -> bool:
    return (a.st_dev, a.st_ino, a.st_mode, a.st_uid) == (b.st_dev, b.st_ino, b.st_mode, b.st_uid)


def _leaf_metadata(value: os.stat_result, *, trusted_system: bool = False) -> None:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    validate_leaf_metadata(value, owner_uid=0 if trusted_system else os.geteuid())


def validate_leaf_metadata(value: os.stat_result, *, owner_uid: int) -> None:
    """Platform-neutral metadata policy; native admission supplies the actual effective uid."""
    if not stat.S_ISREG(value.st_mode):
        raise PosixPinError("not_regular")
    if value.st_nlink != 1:
        raise PosixPinError("multiple_links")
    if value.st_mode & 0o022 or not value.st_mode & 0o111:
        raise PosixPinError("unsafe_mode")
    if value.st_uid != owner_uid:
        raise PosixPinError("foreign_owner")
    if not 0 < value.st_size <= MAX_EXECUTABLE_BYTES:
        raise PosixPinError("size_limit")


def _filesystem(fd: int) -> str:
    # fdinfo's mount id binds the mountinfo row to this open file, not a lexical path prefix.
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    info = Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="ascii")
    mount_id = next(
        (row.split()[1] for row in info.splitlines() if row.startswith("mnt_id:")), None
    )
    for row in Path("/proc/self/mountinfo").read_text(encoding="utf-8").splitlines():
        if row.split(" ", 1)[0] == mount_id:
            kind = row.split(" - ", 1)[1].split(" ", 1)[0]
            if kind not in _LOCAL_FILESYSTEMS:
                raise PosixPinError("filesystem_unqualified")
            if os.fstatvfs(fd).f_flag & os.ST_NOEXEC:
                raise PosixPinError("filesystem_noexec")
            return kind
    raise PosixPinError("filesystem_unqualified")


@dataclass
class _Directory:
    fd: int
    parent: int | None
    name: str
    identity: os.stat_result

    def validate(self) -> None:
        if sys.platform != "linux":
            raise RuntimeError("native_supervisor_unavailable")
        current = os.fstat(self.fd)
        if not _same_entry(current, self.identity):
            raise PosixPinError("ancestor_changed")
        if self.parent is not None and not _same_entry(
            os.stat(self.name, dir_fd=self.parent, follow_symlinks=False), current
        ):
            raise PosixPinError("ancestor_changed")


def _walk(path: Path) -> list[_Directory]:
    if sys.platform != "linux":
        raise PosixPinError("platform_unavailable")
    if not path.is_absolute() or ".." in path.parts or len(path.parts) < 2:
        raise PosixPinError("unsafe_locator")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    owned_tree = False
    sticky_parent = False
    chain: list[_Directory] = []
    owned: list[int] = []
    try:
        for name in path.parts[:-1]:
            parent = chain[-1].fd if chain else None
            fd = os.open(name, flags, dir_fd=parent)
            # CRITICAL: own the fd before fstat can fail; the validated chain is incomplete
            # until then. The open-to-append bytecode window remains interruptible.
            owned.append(fd)
            current = os.fstat(fd)
            chain.append(_Directory(fd, parent, name, current))
            if not stat.S_ISDIR(current.st_mode):
                raise PosixPinError("unsafe_parent")
            uid, mode = current.st_uid, stat.S_IMODE(current.st_mode)
            if sticky_parent and (uid != os.geteuid() or mode != 0o700):
                raise PosixPinError("unsafe_sticky_boundary")
            sticky_parent = False
            if mode & 0o022:
                if uid == 0 and mode & stat.S_ISVTX and not owned_tree:
                    sticky_parent = True
                else:
                    raise PosixPinError("writable_parent")
            elif uid == os.geteuid():
                owned_tree = True
            elif uid != 0 or owned_tree:
                raise PosixPinError("foreign_parent")
            chain[-1].validate()
        if sticky_parent:
            raise PosixPinError("unsafe_sticky_boundary")
        return chain
    except BaseException:
        _close_descriptors(reversed(owned))
        raise


@dataclass
class PosixPinnedExecutable:
    """Owned admitted descriptors. Close only after the child's spawn has inherited its fd."""

    path: Path
    digest: str
    source_fd: int
    directories: list[_Directory]
    fingerprint: tuple[int, int, int, int, int]
    fd: int
    mode: str
    trusted_system: bool = False
    fallback_reason: str | None = None
    _closed: bool = False
    _authority: object | None = None

    @property
    def exec_path(self) -> str:
        return f"/proc/self/fd/{self.fd}"

    @property
    def identity(self) -> tuple[int, int, int, int]:
        return self.fingerprint[:4]

    def validate_source(self) -> None:
        if self._closed or self._authority is not _ADMITTED:
            raise PosixPinError("pin_closed")
        for directory in self.directories:
            directory.validate()
        opened = os.fstat(self.source_fd)
        current = os.stat(self.path.name, dir_fd=self.directories[-1].fd, follow_symlinks=False)
        _leaf_metadata(opened, trusted_system=self.trusted_system)
        _leaf_metadata(current, trusted_system=self.trusted_system)
        if _fingerprint(opened) != self.fingerprint or _fingerprint(current) != self.fingerprint:
            raise PosixPinError("identity_changed")
        _filesystem(self.source_fd)

    def validate(self) -> None:
        if sys.platform != "linux":
            raise RuntimeError("native_supervisor_unavailable")
        if self._closed or self._authority is not _ADMITTED:
            raise PosixPinError("pin_closed")
        if self.mode == "fd_verified":
            self.validate_source()
        else:
            import fcntl

            required = _required_seals()
            if (
                os.fstat(self.fd).st_size != self.fingerprint[2]
                or fcntl.fcntl(self.fd, fcntl.F_GET_SEALS) & required != required
            ):
                raise PosixPinError("sealed_pin_changed")

    def fallback_after_denied_exec(self) -> None:
        global _SEALED_EXEC_DISABLED
        if self.mode != "sealed_memfd":
            raise PosixPinError("invalid_fallback")
        # CRITICAL: a denied memfd may fall back only to this still-verified source fd; reopening
        # the original pathname here would execute substituted bytes after sealed admission.
        self.validate_source()
        _SEALED_EXEC_DISABLED = True
        sealed = self.fd
        self.fd = self.source_fd
        self.mode = "fd_verified"
        self.fallback_reason = "sealed_exec_denied"
        # CRITICAL: relinquish the old fd before close; Linux can release it then raise,
        # and context cleanup must not close another resource that reused its number.
        os.close(sealed)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        _close_descriptors(
            (self.source_fd, self.fd, *(directory.fd for directory in reversed(self.directories)))
        )


def _required_seals() -> int:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    import fcntl

    return fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL


def _admit(
    path: Path,
    digest: str | None,
    prefer: str,
    charge: Callable[[int], None] | None,
    *,
    trusted_system: bool = False,
) -> PosixPinnedExecutable:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    if prefer not in {"fd_verified", "sealed_memfd"} or (
        digest is None
        and not trusted_system
        or digest is not None
        and not re.fullmatch(r"[0-9a-fA-F]{64}", digest)
    ):
        raise PosixPinError("invalid_pin_request")
    directories = _walk(path)
    source = sealed = None
    try:
        try:
            source = os.open(
                path.name,
                os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
                dir_fd=directories[-1].fd,
            )
        except OSError as exc:
            # Keep O_NOFOLLOW: resolving the leaf would admit link-target bytes.
            # Typed-error callers need not_regular to refuse the symlink before
            # fstat. Translate only ELOOP so other open failures keep their errno.
            if exc.errno == errno.ELOOP:
                raise PosixPinError("not_regular") from exc
            raise
        opened = os.fstat(source)
        _leaf_metadata(opened, trusted_system=trusted_system)
        _filesystem(source)
        reason = None
        if prefer == "sealed_memfd" and not _SEALED_EXEC_DISABLED:
            try:
                sealed = os.memfd_create(
                    "qualified-executable", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING
                )
            except OSError as exc:
                if exc.errno not in {errno.ENOSYS, errno.EACCES, errno.EPERM}:
                    raise
                reason = "sealed_creation_unavailable"
        elif prefer == "sealed_memfd":
            reason = "sealed_exec_denied"
        actual, total = hashlib.sha256(), 0
        while chunk := os.read(source, _CHUNK):
            total += len(chunk)
            if total > MAX_EXECUTABLE_BYTES:
                raise PosixPinError("size_limit")
            if charge is not None:
                charge(len(chunk))
            actual.update(chunk)
            if sealed is not None:
                view = memoryview(chunk)
                while view:
                    written = os.write(sealed, view)
                    if written <= 0:
                        raise PosixPinError("short_sealed_write")
                    view = view[written:]
        if (
            digest is not None and actual.hexdigest() != digest.casefold()
        ) or total != opened.st_size:
            raise PosixPinError("digest_mismatch")
        pin = PosixPinnedExecutable(
            path,
            actual.hexdigest(),
            source,
            directories,
            _fingerprint(opened),
            source if sealed is None else sealed,
            "fd_verified" if sealed is None else "sealed_memfd",
            trusted_system,
            reason,
            _authority=_ADMITTED,
        )
        pin.validate_source()
        if sealed is not None:
            import fcntl

            fcntl.fcntl(sealed, fcntl.F_ADD_SEALS, _required_seals())
            os.lseek(sealed, 0, os.SEEK_SET)
            pin.validate()
        return pin
    except BaseException:
        _close_descriptors(
            fd for fd in (source, sealed, *(d.fd for d in reversed(directories))) if fd is not None
        )
        raise


@contextmanager
def pin_posix_executable(
    path: Path,
    expected_sha256: str,
    *,
    prefer: str = "fd_verified",
    charge: Callable[[int], None] | None = None,
) -> Iterator[PosixPinnedExecutable]:
    pin = _admit(path, expected_sha256, prefer, charge)
    try:
        yield pin
        pin.validate()
    finally:
        pin.close()


@contextmanager
def pin_system_helper(name: str) -> Iterator[PosixPinnedExecutable]:
    """Only the two trusted root-owned systemd executables use this separate owner policy."""
    if name not in {"systemd-run", "systemctl"}:
        raise PosixPinError("invalid_system_helper")
    pin = _admit(Path("/usr/bin") / name, None, "fd_verified", None, trusted_system=True)
    try:
        yield pin
        pin.validate()
    finally:
        pin.close()


@contextmanager
def posix_pin_scope() -> Iterator[None]:
    if getattr(_STATE, "retained", None) is not None:
        yield
        return
    retained: dict[tuple[str, str], PosixPinnedExecutable] = {}
    _STATE.retained = retained
    try:
        yield
    finally:
        primary_error = sys.exc_info()[1]
        _STATE.retained = None
        pins = tuple(retained.values())
        # CRITICAL: detach and drain all pins after any cleanup failure. Interrupt means
        # BaseException outside Exception; an active one must unwind by falling through this
        # finally, never by return (which suppresses GeneratorExit). Snapshot/iteration remain
        # interruptible Python bytecodes; each pin retires its fds before the no-retry drain.
        first_interrupt: BaseException | None = None
        first_error: Exception | None = None
        first_oserror: OSError | None = None
        for pin in pins:
            try:
                pin.close()
            except BaseException as exc:
                if not isinstance(exc, Exception):
                    if first_interrupt is None:
                        first_interrupt = exc
                elif isinstance(exc, OSError):
                    if first_oserror is None:
                        first_oserror = exc
                elif first_error is None:
                    first_error = exc
        if primary_error is None or isinstance(primary_error, Exception):
            if first_interrupt is not None:
                raise first_interrupt
            if first_error is not None:
                raise first_error
            if first_oserror is not None and primary_error is None:
                raise first_oserror


@contextmanager
def active_pin(
    path: Path, digest: str, *, charge: Callable[[int], None] | None = None
) -> Iterator[PosixPinnedExecutable]:
    retained = getattr(_STATE, "retained", None)
    key = str(path), digest.casefold()
    pin = None if retained is None else retained.get(key)
    owned = pin is None and retained is None
    if pin is None:
        pin = _admit(path, digest, "fd_verified", charge)
        if retained is not None:
            retained[key] = pin
    else:
        pin.validate()
    stack = getattr(_STATE, "active", None)
    if stack is None:
        stack = _STATE.active = []
    stack.append(pin)
    try:
        yield pin
        pin.validate()
    finally:
        stack.pop()
        if owned:
            pin.close()


def active_spawn_pin(locator: str) -> PosixPinnedExecutable | None:
    stack = cast(list[PosixPinnedExecutable], getattr(_STATE, "active", []))
    for pin in reversed(stack):
        if str(pin.path) == locator:
            pin.validate()
            return pin
    return None
