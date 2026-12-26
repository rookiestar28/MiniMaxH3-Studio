"""Run Linux storage qualification against an already pinned directory."""

from __future__ import annotations

import errno
import os
import platform
import stat
import sys
from collections.abc import Callable
from contextlib import ExitStack, suppress
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Literal
from uuid import uuid4

from ..core.linux_fs_policy import MountInfo, StorageTiers, parse_mountinfo, storage_tiers
from ..core.safe_paths import ensure_directory

_ST_RDONLY = 1
_ST_NOEXEC = 8

_ACL_ATTRIBUTE = "system.posix_acl_access"
_PASSWD_FILE = Path("/etc/passwd")
_GROUP_FILE = Path("/etc/group")


def _is_local(table: Path, name: str, number: int) -> bool:
    """Whether the account file itself, not a directory service, names this entry."""
    wanted = (name, str(number))
    for line in table.read_text(encoding="utf-8", errors="surrogateescape").splitlines():
        fields = line.split(":")
        if len(fields) > 2 and (fields[0], fields[2]) == wanted:
            return True
    return False


@lru_cache(maxsize=4)
def _own_private_group(uid: int) -> int | None:
    """The id of the group that is this user's alone, or None.

    A lookup that fails raises, so it is not remembered; the caller reads it as not private.
    """
    if sys.platform != "linux":
        return None
    import grp
    import pwd

    account = pwd.getpwuid(uid)
    group = grp.getgrgid(account.pw_gid)
    if (
        group.gr_name != account.pw_name
        or any(member != account.pw_name for member in group.gr_mem)
        # A directory service need not list its accounts, so only a local pair can be counted.
        or not _is_local(_PASSWD_FILE, account.pw_name, uid)
        or not _is_local(_GROUP_FILE, group.gr_name, account.pw_gid)
        or any(
            other.pw_gid == account.pw_gid and other.pw_name != account.pw_name
            for other in pwd.getpwall()
        )
    ):
        return None
    return account.pw_gid


def group_write_is_private(fd: int, entry: os.stat_result) -> bool:
    """Whether the group write bit of this held directory reaches no one but its owner.

    IMPORTANT: every condition has to hold, and anything that cannot be read is a no. A wrong yes
    lets another account replace what the extension stores under this directory.
    """
    if sys.platform != "linux":
        return False
    uid = os.geteuid()
    if uid == 0 or entry.st_uid != uid:
        return False
    try:
        if entry.st_gid != _own_private_group(uid):
            return False
    except (KeyError, OSError, ValueError):
        return False
    try:
        # An access list can name another account, and the group bits then only hold its mask.
        os.getxattr(fd, _ACL_ATTRIBUTE)
    except OSError as error:
        return error.errno == errno.ENODATA
    return False


def shared_write_bits(fd: int, entry: os.stat_result) -> int:
    """The write bits of a held directory that reach someone besides its owner."""
    bits = entry.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
    if bits & stat.S_IWGRP and group_write_is_private(fd, entry):
        bits &= ~stat.S_IWGRP
    return bits


def secure_private_directory(directory: Path, *, create: bool, keep_reading: bool = False) -> None:
    """Keep a directory of our own at 0700. Best effort: it refuses nothing, the checks do.

    With ``create`` a missing one is made. An existing one only loses rights, and only when it is
    this user's and no one else can write it: what another account could write may hold its files,
    so such a directory stays as it is and stays refused.

    A private group is not enough for a directory a storage lease writes into: the lease refuses
    any group write, so that directory has to be closed here.

    With ``keep_reading`` only the group and other write bits go, under the same conditions, and a
    missing directory is made without group write: that is for a folder other programs read.
    """
    if sys.platform != "linux":
        return
    # Function-local: the storage operations module imports this one.
    from .posix_storage_ops import open_directory_chain

    with suppress(OSError, ValueError):
        if create:
            ensure_directory(directory.parent)
            with suppress(FileExistsError):
                os.mkdir(directory, 0o755 if keep_reading else 0o700)
        with open_directory_chain(directory) as chain:
            entry = os.fstat(chain[-1])
            mode = stat.S_IMODE(entry.st_mode)
            if keep_reading:
                wanted = mode & ~(stat.S_IWGRP | stat.S_IWOTH)
            else:
                wanted = 0o700 if mode & stat.S_IRWXU == stat.S_IRWXU else mode
            if (
                entry.st_uid == os.geteuid()
                and wanted != mode
                and not shared_write_bits(chain[-1], entry)
            ):
                os.fchmod(chain[-1], wanted)


def require_trusted_storage_chain(
    chain: tuple[int, ...], *, allow_sticky_leaf: bool = False
) -> None:
    """Require ownership and mutation-safe modes along a pinned storage prefix."""
    if sys.platform != "linux":
        raise OSError(errno.ENOTSUP, "Linux storage qualification unavailable")
    uid = os.geteuid()
    entries = tuple(os.fstat(fd) for fd in chain)
    # A shared non-sticky ancestor lets another user replace the checked child.
    for fd, parent, child in zip(chain[:-1], entries[:-1], entries[1:], strict=True):
        if parent.st_uid not in {0, uid} or (
            shared_write_bits(fd, parent)
            and (not parent.st_mode & stat.S_ISVTX or child.st_uid != uid)
        ):
            raise OSError(errno.EPERM, "untrusted storage directory ancestor")
    existing = entries[-1]
    if (existing.st_uid != uid or shared_write_bits(chain[-1], existing)) and not (
        allow_sticky_leaf and existing.st_uid in {0, uid} and existing.st_mode & stat.S_ISVTX
    ):
        raise OSError(errno.EPERM, "untrusted storage directory")


@dataclass(frozen=True, slots=True)
class _MountSnapshot:
    mount: MountInfo
    magic: int
    device: tuple[int, int]
    flags: int

    def tiers(self, probe: _LiveProbe) -> StorageTiers:
        return storage_tiers(
            self.mount,
            magic=self.magic,
            device=self.device,
            read_only=bool(self.flags & _ST_RDONLY),
            no_exec=bool(self.flags & _ST_NOEXEC),
            probe_passed=True,
            permission_metadata=probe.permission_metadata,
        )


@dataclass(frozen=True, slots=True)
class _LiveProbe:
    permission_metadata: bool
    case_sensitive: bool


@dataclass(frozen=True, slots=True)
class FilesystemQualification:
    tiers: StorageTiers = StorageTiers()
    permission_metadata: bool = False
    case_sensitive: bool | None = None
    reason_code: Literal["filesystem_unqualified", "storage_unsafe"] | None = (
        "filesystem_unqualified"
    )


@lru_cache(maxsize=1)
def _load_fstatfs() -> Callable[[int], int]:
    if (
        sys.platform != "linux"
        or platform.machine().lower() not in {"x86_64", "amd64", "aarch64", "arm64"}
        or not os.confstr("CS_GNU_LIBC_VERSION")
    ):
        raise OSError(errno.ENOTSUP, "unsupported Linux statfs ABI")

    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    fstatfs = libc.fstatfs
    fstatfs.argtypes = (ctypes.c_int, ctypes.c_void_p)
    fstatfs.restype = ctypes.c_int

    def read(fd: int) -> int:
        # Both 64-bit glibc ABIs here (x86_64 and the generic aarch64 layout) put f_type in
        # the first word. Leave room for the full struct.
        buffer = (ctypes.c_long * 128)()
        if fstatfs(fd, ctypes.byref(buffer)) != 0:
            raise OSError(ctypes.get_errno(), "fstatfs failed")
        return int(buffer[0]) & 0xFFFFFFFF

    return read


def read_mounts() -> dict[int, MountInfo]:
    return parse_mountinfo(
        Path("/proc/self/mountinfo").read_text(encoding="utf-8", errors="surrogateescape")
    )


def mount_for_directory(fd: int, mounts: dict[int, MountInfo]) -> tuple[MountInfo, tuple[int, int]]:
    if sys.platform != "linux":
        raise OSError(errno.ENOTSUP, "Linux filesystem qualification unavailable")
    # Use the open description's mount ID to distinguish same-device bind mounts.
    info = Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="ascii")
    mount_ids = [
        int(line.split(":", 1)[1]) for line in info.splitlines() if line.startswith("mnt_id:")
    ]
    if len(mount_ids) != 1:
        raise ValueError("open directory has no unique mount ID")
    mount = mounts[mount_ids[0]]
    directory = os.fstat(fd)
    if not stat.S_ISDIR(directory.st_mode):
        raise ValueError("filesystem qualification requires a directory")
    device = (os.major(directory.st_dev), os.minor(directory.st_dev))
    if mount.device != device:
        raise ValueError("mount device changed")
    return mount, device


def _snapshot(fd: int) -> _MountSnapshot:
    if sys.platform != "linux":
        raise OSError(errno.ENOTSUP, "Linux filesystem qualification unavailable")
    mount, device = mount_for_directory(fd, read_mounts())
    return _MountSnapshot(mount, _load_fstatfs()(fd), device, os.fstatvfs(fd).f_flag)


def _require_rejection(operation: Callable[[], object], *errors: int) -> None:
    try:
        operation()
    except OSError as error:
        if error.errno in errors:
            return
        raise
    raise OSError(errno.ENOTSUP, "filesystem failed an exclusive-operation check")


def _probe(parent: int) -> _LiveProbe:
    if sys.platform != "linux":
        raise OSError(errno.ENOTSUP, "Linux filesystem qualification unavailable")
    import fcntl

    child = f".h3-fs-probe-{uuid4().hex}"
    os.mkdir(child, 0o700, dir_fd=parent)
    try:
        fd = os.open(child, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        child_private = False
        try:
            # Volatile DrvFS may lack file chmod support, but its lease still
            # requires a private child. Refuse before creating any probe files.
            require_trusted_storage_chain((fd,))
            child_private = True
            with ExitStack() as cleanup:

                def create(name: str) -> int:
                    result = os.open(
                        name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd
                    )
                    cleanup.callback(os.close, result)
                    return result

                source = create("payload")
                _require_rejection(lambda: create("payload"), errno.EEXIST)
                os.link("payload", "published", src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
                _require_rejection(
                    lambda: os.link(
                        "payload", "published", src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False
                    ),
                    errno.EEXIST,
                )
                create("manifest")
                os.replace("published", "manifest", src_dir_fd=fd, dst_dir_fd=fd)
                os.fsync(fd)

                # Match the storage lease's two independently opened directory descriptions.
                other = os.open(child, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                cleanup.callback(os.close, other)
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                _require_rejection(
                    lambda: fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB),
                    errno.EAGAIN,
                    errno.EACCES,
                )
                marker = os.open("payload", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
                cleanup.callback(os.close, marker)
                fcntl.flock(marker, fcntl.LOCK_EX | fcntl.LOCK_NB)
                _require_rejection(
                    lambda: fcntl.flock(source, fcntl.LOCK_EX | fcntl.LOCK_NB),
                    errno.EAGAIN,
                    errno.EACCES,
                )

                os.symlink("payload", "symlink", dir_fd=fd)

                def follow() -> None:
                    os.close(os.open("symlink", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd))

                _require_rejection(follow, errno.ELOOP)

                directory = os.fstat(fd)
                metadata = (
                    directory.st_uid == os.geteuid()
                    and stat.S_IMODE(directory.st_mode) == 0o700
                    and os.fstat(source).st_uid == os.geteuid()
                )
                try:
                    os.fchmod(source, 0o400)
                    metadata = metadata and stat.S_IMODE(os.fstat(source).st_mode) == 0o400
                except OSError as error:
                    if error.errno not in {errno.EPERM, errno.EACCES, errno.ENOTSUP}:
                        raise
                    metadata = False
                try:
                    os.stat("PAYLOAD", dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    case_sensitive = True
                else:
                    case_sensitive = False
                return _LiveProbe(metadata, case_sensitive)
        finally:
            try:
                if child_private:
                    # Only a proven private child can contain our probe entries.
                    for name in ("symlink", "manifest", "published", "payload"):
                        with suppress(FileNotFoundError):
                            os.unlink(name, dir_fd=fd)
            finally:
                os.close(fd)
    finally:
        os.rmdir(child, dir_fd=parent)


class LinuxFilesystemQualifier:
    """Cache only successful operation probes, keyed by device, mount and current flags."""

    def __init__(
        self,
        *,
        snapshot: Callable[[int], _MountSnapshot] = _snapshot,
        probe: Callable[[int], _LiveProbe] = _probe,
    ) -> None:
        self._snapshot = snapshot
        self._probe = probe
        self._capabilities: dict[_MountSnapshot, _LiveProbe] = {}

    def qualify(
        self, chain: tuple[int, ...], *, allow_sticky_leaf: bool = False
    ) -> FilesystemQualification:
        try:
            # Mount capabilities are cached, but each pinned root needs its own ownership proof.
            require_trusted_storage_chain(chain, allow_sticky_leaf=allow_sticky_leaf)
        except (OSError, IndexError):
            return FilesystemQualification(reason_code="storage_unsafe")
        fd = chain[-1]
        try:
            snapshot = self._snapshot(fd)
            # Unknown or contradictory mounts must be refused before doing a live write probe.
            if snapshot.tiers(_LiveProbe(True, True)) == StorageTiers():
                return FilesystemQualification()
            capability = self._capabilities.get(snapshot)
            if capability is None:
                try:
                    capability = self._probe(fd)
                except PermissionError:
                    # A probe denied in this directory cannot qualify or condemn the mount.
                    return FilesystemQualification(reason_code="storage_unsafe")
                if self._snapshot(fd) != snapshot:
                    return FilesystemQualification()
                if len(self._capabilities) >= 128:
                    self._capabilities.clear()
                if snapshot.tiers(capability).volatile:
                    self._capabilities[snapshot] = capability
            tiers = snapshot.tiers(capability)
            return FilesystemQualification(
                tiers,
                capability.permission_metadata,
                capability.case_sensitive,
                None if tiers.volatile else "filesystem_unqualified",
            )
        except (KeyError, OSError, ValueError):
            return FilesystemQualification()
