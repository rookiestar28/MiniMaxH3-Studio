"""Descriptor-relative mutations in a Linux storage namespace."""

from __future__ import annotations

import errno
import os
import stat
import sys
from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager, suppress
from functools import lru_cache
from pathlib import Path
from typing import cast
from uuid import uuid4

from ..core.safe_paths import ensure_directory
from .posix_filesystem_qualifier import LinuxFilesystemQualifier, require_trusted_storage_chain

_VOLATILE_QUALIFIER = LinuxFilesystemQualifier()


def directory_identity(entry: os.stat_result) -> tuple[int, int]:
    return entry.st_dev, entry.st_ino


def _leaf(name: str) -> str:
    if not name or name in {".", ".."} or "/" in name or "\0" in name:
        raise OSError(errno.EINVAL, "unsafe storage entry name")
    return name


@contextmanager
def open_directory_chain(path: Path, *, allow_missing: bool = False) -> Iterator[tuple[int, ...]]:
    """Open every pathname component once without traversing a symlink."""
    if sys.platform != "linux":
        raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
    if path.anchor != "/" or ".." in path.parts:
        raise OSError(errno.EINVAL, "unsafe storage directory")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    with ExitStack() as cleanup:
        parent = os.open("/", flags)
        cleanup.callback(os.close, parent)
        chain = [parent]
        for name in path.parts[1:]:
            try:
                parent = os.open(name, flags, dir_fd=parent)
            except FileNotFoundError:
                if allow_missing:
                    break
                raise
            cleanup.callback(os.close, parent)
            chain.append(parent)
        yield tuple(chain)


def _same_entry(current: os.stat_result, expected: os.stat_result) -> bool:
    return (
        directory_identity(current) == directory_identity(expected)
        and stat.S_IFMT(current.st_mode) == stat.S_IFMT(expected.st_mode)
        and current.st_size == expected.st_size
        and current.st_mtime_ns == expected.st_mtime_ns
    )


def _require_visible_chain(path: Path, chain: tuple[int, ...]) -> None:
    with open_directory_chain(path) as visible:
        if any(
            directory_identity(os.fstat(pinned)) != directory_identity(os.fstat(named))
            for pinned, named in zip(chain, visible, strict=True)
        ):
            raise OSError(errno.ESTALE, "storage directory chain changed")


@contextmanager
def _trusted_storage_prefix(path: Path) -> Iterator[tuple[tuple[int, ...], tuple[str, ...]]]:
    if sys.platform != "linux":
        raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
    with open_directory_chain(path, allow_missing=True) as chain:
        remaining = path.parts[len(chain) :]
        require_trusted_storage_chain(chain, allow_sticky_leaf=bool(remaining))
        yield chain, remaining


def require_volatile_storage(path: Path) -> None:
    if sys.platform != "linux":
        return
    with _trusted_storage_prefix(path) as (chain, remaining):
        result = _VOLATILE_QUALIFIER.qualify(chain, allow_sticky_leaf=bool(remaining))
        if not result.tiers.volatile:
            reason = errno.EACCES if result.reason_code == "storage_unsafe" else errno.ENOTSUP
            raise OSError(reason, "volatile storage filesystem qualification refused")


def ensure_storage_directory(path: Path) -> Path:
    if sys.platform != "linux":
        return ensure_directory(path)
    with _trusted_storage_prefix(path) as (chain, remaining), ExitStack() as children:
        directory = PosixStorageOps(chain[-1])
        for name in remaining:
            directory = children.enter_context(directory.ensure_child(name))
    return path


@contextmanager
def lock_storage_marker(path: Path, *, blocking: bool = True) -> Iterator[None]:
    if sys.platform != "linux":
        yield
        return
    import fcntl

    with _trusted_storage_prefix(path.parent) as (chain, missing):
        if missing:
            raise FileNotFoundError(errno.ENOENT, "storage marker parent unavailable")
        directory = PosixStorageOps(chain[-1])
        before = directory.regular_entry(path.name)
        if before.st_uid != os.geteuid() or before.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise OSError(errno.EPERM, "storage marker ownership changed")
        fd = os.open(
            path.name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=chain[-1],
        )
        try:
            if not _same_entry(os.fstat(fd), before):
                raise OSError(errno.ESTALE, "storage marker identity changed")
            # The marker serializes a whole transaction across member directories. Taking
            # their directory locks first would invert the writer/reaper acquisition order.
            flags = fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB
            fcntl.flock(fd, flags)
            after = directory.regular_entry(path.name, before)
            if after.st_uid != before.st_uid or after.st_mode != before.st_mode:
                raise OSError(errno.EPERM, "locked storage marker permissions changed")
            _require_visible_chain(path.parent, chain)
            yield
        finally:
            os.close(fd)


@lru_cache(maxsize=1)
def _renameat2() -> Callable[[int, bytes, int, bytes, int], int]:
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    try:
        rename = libc.renameat2
    except AttributeError as error:
        raise OSError(errno.ENOTSUP, "no-replace directory publication unavailable") from error
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    return cast(Callable[[int, bytes, int, bytes, int], int], rename)


class PosixStorageOps:
    """Mutations under a caller-owned, exclusive directory lease."""

    def __init__(self, directory: int) -> None:
        self._fd = directory

    @staticmethod
    @contextmanager
    def leased(
        path: Path, *, expected_parent: tuple[int, int] | None = None
    ) -> Iterator[PosixStorageOps]:
        if sys.platform != "linux":
            raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
        import fcntl

        with _trusted_storage_prefix(path) as (chain, missing):
            if missing:
                raise FileNotFoundError(errno.ENOENT, "storage directory unavailable")
            fd = chain[-1]
            current = os.fstat(fd)
            if (
                current.st_uid != os.geteuid()
                or current.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
                or (expected_parent is not None and directory_identity(current) != expected_parent)
            ):
                raise OSError(errno.EPERM, "storage directory identity or ownership changed")
            # A distinct open description is used for each lease. Keep it open across the
            # entire mutation, including its directory fsync.
            fcntl.flock(fd, fcntl.LOCK_EX)
            locked = os.fstat(fd)
            if locked.st_uid != current.st_uid or locked.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
                raise OSError(errno.EPERM, "storage directory ownership changed")
            # A waiter may have blocked on a directory that was moved while the lease was held.
            _require_visible_chain(path, chain)
            yield PosixStorageOps(fd)

    def regular_entry(
        self, name: str, expected: os.stat_result | None = None, *, max_links: int = 1
    ) -> os.stat_result:
        current = os.stat(_leaf(name), dir_fd=self._fd, follow_symlinks=False)
        if (
            not stat.S_ISREG(current.st_mode)
            or not 1 <= current.st_nlink <= max_links
            or (expected is not None and not _same_entry(current, expected))
        ):
            raise OSError(errno.ESTALE, "storage entry identity changed")
        return current

    def names(self, maximum: int) -> tuple[str, ...]:
        if sys.platform != "linux":
            raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
        names: list[str] = []
        with os.scandir(self._fd) as entries:
            for entry in entries:
                if len(names) >= maximum:
                    raise OSError(errno.E2BIG, "storage directory has too many entries")
                names.append(entry.name)
        return tuple(names)

    def require_owned_payload(self, name: str, payload: bytes, *, links: int) -> os.stat_result:
        if sys.platform != "linux":
            raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
        expected = self.regular_entry(name, max_links=links)
        if expected.st_uid != os.geteuid() or expected.st_nlink != links:
            raise OSError(errno.ESTALE, "storage entry ownership or link count changed")
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self._fd)
        with os.fdopen(fd, "rb") as stream:
            if not _same_entry(os.fstat(stream.fileno()), expected):
                raise OSError(errno.ESTALE, "storage entry changed before read")
            if stream.read(len(payload) + 1) != payload:
                raise OSError(errno.ESTALE, "storage entry payload changed")
        current = self.regular_entry(name, expected, max_links=links)
        if current.st_uid != os.geteuid() or current.st_nlink != links:
            raise OSError(errno.ESTALE, "storage entry ownership or link count changed")
        return current

    def check_directory(self, name: str, expected: tuple[int, int]) -> None:
        current = os.stat(_leaf(name), dir_fd=self._fd, follow_symlinks=False)
        if not stat.S_ISDIR(current.st_mode) or directory_identity(current) != expected:
            raise OSError(errno.ESTALE, "storage directory identity changed")

    def mkdir_new(self, name: str) -> tuple[int, int]:
        name = _leaf(name)
        os.mkdir(name, 0o700, dir_fd=self._fd)
        entry = os.stat(name, dir_fd=self._fd, follow_symlinks=False)
        if not stat.S_ISDIR(entry.st_mode):
            raise OSError(errno.ESTALE, "created directory changed")
        identity = directory_identity(entry)
        try:
            os.fsync(self._fd)
        except OSError:
            # The caller has not received this identity yet. Remove the exact new child
            # here so a failed directory flush cannot strand an untracked probe or stage.
            with suppress(FileNotFoundError):
                self.rmdir(name, identity)
            raise
        return identity

    def publish_directory(self, source: str, target: str, expected: tuple[int, int]) -> None:
        if sys.platform != "linux":
            raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
        import ctypes

        source, target = _leaf(source), _leaf(target)
        self.check_directory(source, expected)
        rename = _renameat2()
        # Plain rename replaces an empty directory and can consume a foreign destination.
        if rename(self._fd, os.fsencode(source), self._fd, os.fsencode(target), 1) != 0:
            raise OSError(ctypes.get_errno(), "no-replace directory publication failed")
        self.check_directory(target, expected)
        os.fsync(self._fd)

    def verify_directory_publication(self) -> None:
        name = f".h3-dir-probe-{uuid4().hex}"
        probe_identity = self.mkdir_new(name)
        try:
            with self.ensure_child(name) as probe:
                if directory_identity(os.fstat(probe._fd)) != probe_identity:
                    raise OSError(errno.ESTALE, "directory probe identity changed")
                known: set[tuple[int, int]] = set()
                try:
                    source = probe.mkdir_new("source")
                    known.add(source)
                    target = probe.mkdir_new("target")
                    known.add(target)
                    try:
                        probe.publish_directory("source", "target", source)
                    except FileExistsError:
                        probe.check_directory("target", target)
                        probe.check_directory("source", source)
                    else:
                        raise OSError(errno.ENOTSUP, "directory publication overrode a target")
                    probe.rmdir("target", target)
                    probe.publish_directory("source", "target", source)
                finally:
                    cleanup_failure: OSError | None = None
                    for leaf in ("source", "target"):
                        try:
                            entry = os.stat(leaf, dir_fd=probe._fd, follow_symlinks=False)
                            identity = directory_identity(entry)
                            if identity in known:
                                probe.rmdir(leaf, identity)
                        except FileNotFoundError:
                            continue
                        except OSError as exc:
                            if cleanup_failure is None:
                                cleanup_failure = exc
                    if cleanup_failure is not None:
                        raise cleanup_failure
        finally:
            self.rmdir(name, probe_identity)

    @contextmanager
    def ensure_child(self, name: str) -> Iterator[PosixStorageOps]:
        if sys.platform != "linux":
            raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
        name = _leaf(name)
        try:
            os.mkdir(name, 0o700, dir_fd=self._fd)
        except FileExistsError:
            pass
        else:
            os.fsync(self._fd)
        child = os.open(
            name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=self._fd
        )
        try:
            current = os.fstat(child)
            if current.st_uid != os.geteuid() or current.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
                raise OSError(errno.EPERM, "storage child ownership changed")
            yield PosixStorageOps(child)
        finally:
            os.close(child)

    def create(self, name: str) -> int:
        if sys.platform != "linux":
            raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
        return os.open(
            _leaf(name),
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=self._fd,
        )

    def flush_regular(self, name: str) -> None:
        if sys.platform != "linux":
            raise OSError(errno.ENOTSUP, "Linux storage operation unavailable")
        expected = self.regular_entry(name)
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self._fd)
        try:
            if not _same_entry(os.fstat(fd), expected):
                raise OSError(errno.ESTALE, "file changed before flush")
            os.fsync(fd)
            self.regular_entry(name, expected)
        finally:
            os.close(fd)

    def write_new(self, name: str, payload: bytes) -> os.stat_result:
        descriptor = self.create(name)
        try:
            try:
                remaining = memoryview(payload)
                while remaining:
                    written = os.write(descriptor, remaining)
                    if written <= 0:
                        raise OSError(errno.EIO, "incomplete storage write")
                    remaining = remaining[written:]
                os.fsync(descriptor)
                return self.verify_created(name, descriptor)
            except OSError:
                # Remove only the file opened by this call, even when a later flush fails.
                self.unlink(name, os.fstat(descriptor))
                raise
        finally:
            os.close(descriptor)

    def verify_created(self, name: str, descriptor: int) -> os.stat_result:
        created = self.regular_entry(name, os.fstat(descriptor))
        os.fsync(self._fd)
        return created

    def publish_new(
        self,
        source: str,
        target: str,
        expected: os.stat_result,
        *,
        destination: PosixStorageOps | None = None,
    ) -> None:
        target_directory = self if destination is None else destination
        self.regular_entry(source, expected)
        try:
            target_directory.regular_entry(target)
        except FileNotFoundError:
            pass
        else:
            raise FileExistsError(errno.EEXIST, "storage entry already exists")
        os.link(
            source,
            _leaf(target),
            src_dir_fd=self._fd,
            dst_dir_fd=target_directory._fd,
            follow_symlinks=False,
        )
        try:
            target_directory.regular_entry(target, expected, max_links=2)
            os.fsync(target_directory._fd)
        except OSError:
            # The link may already have succeeded. Roll back only the staged identity.
            try:
                target_directory.unlink(target, expected, max_links=2)
            except OSError:
                pass
            raise

    def replace_manifest(
        self,
        source: str,
        target: str,
        expected: os.stat_result,
        *,
        destination: PosixStorageOps | None = None,
        target_max_bytes: int,
        target_required: bool = False,
    ) -> None:
        target_directory = self if destination is None else destination
        current_source = self.regular_entry(source, expected)
        if current_source.st_size > target_max_bytes:
            raise OSError(errno.ESTALE, "storage manifest is outside its size bound")
        try:
            current = target_directory.regular_entry(target)
        except FileNotFoundError:
            if target_required:
                raise
        else:
            if current.st_size > target_max_bytes:
                raise OSError(errno.ESTALE, "storage manifest is outside its size bound")
        # Replacing the named manifest under both leases is the commit point.
        os.replace(source, target, src_dir_fd=self._fd, dst_dir_fd=target_directory._fd)
        os.fsync(target_directory._fd)
        if self is not target_directory:
            os.fsync(self._fd)

    def unlink(self, name: str, expected: os.stat_result, *, max_links: int = 1) -> None:
        # CRITICAL: stay relative to the pinned parent or a substituted ancestor can redirect
        # the delete. The lease serializes product writers within the effective-UID boundary.
        # A same-EUID writer that bypasses the lease can still race between stat and unlink.
        self.regular_entry(name, expected, max_links=max_links)
        os.unlink(name, dir_fd=self._fd)
        os.fsync(self._fd)

    def remove_regular(self, name: str, *, max_links: int = 1) -> bool:
        try:
            expected = self.regular_entry(name, max_links=max_links)
        except FileNotFoundError:
            return False
        self.unlink(name, expected, max_links=max_links)
        return True

    def rmdir(self, name: str, expected: tuple[int, int]) -> None:
        self.check_directory(name, expected)
        os.rmdir(name, dir_fd=self._fd)
        os.fsync(self._fd)
