"""Lazy server-owned qualification for private single-user loopback recovery."""

from __future__ import annotations

import hashlib
import ipaddress
import os
import stat
import sys
from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path

from ..core.durable_workspace_state import DurableStateError
from ..core.linux_fs_policy import MountInfo
from ..core.request_target import PUBLIC_ORIGINS_VARIABLE
from .comfyui_route_seam import host_recovery_facts
from .media_runtime_resolution import (
    ComfyHostRootPort,
    HostRootError,
    HostRootPort,
    _link_free_existing_prefix,
    _overlaps,
)
from .posix_filesystem_qualifier import (
    LinuxFilesystemQualifier,
    mount_for_directory,
    read_mounts,
    secure_private_directory,
    shared_write_bits,
)
from .posix_storage_ops import directory_identity, open_directory_chain
from .segment_artifact_store import _validated_directories, _windows_dll


def _loopback(value: object) -> bool:
    if type(value) is not str:
        return False
    try:
        return ipaddress.ip_address(value).is_loopback
    except ValueError:
        return False


def qualify_host(args: object, user_manager: object, *, public_origins_configured: bool) -> None:
    listen = getattr(args, "listen", None)
    users = getattr(user_manager, "users", None)
    if (
        getattr(args, "multi_user", None) is not False
        or getattr(args, "enable_cors_header", "missing") is not None
        or type(users) is not dict
        or users != {"default": "default"}
        or public_origins_configured is not False
        or type(listen) is not str
        or len(listen) > 512
    ):
        raise DurableStateError("host_unqualified")
    addresses = listen.split(",")
    # CRITICAL: server.address describes only the first listener. Every declared address must
    # be loopback; a trusted default profile or comfy-user header is not authentication.
    if not 1 <= len(addresses) <= 8 or not all(_loopback(value.strip()) for value in addresses):
        raise DurableStateError("host_unqualified")


def request_is_loopback(request: object) -> bool:
    reader = getattr(getattr(request, "transport", None), "get_extra_info", None)
    if not callable(reader):
        return False
    try:
        local, peer = reader("sockname"), reader("peername")
    except Exception:
        return False
    return all(
        type(value) is tuple and len(value) in (2, 4) and _loopback(value[0])
        for value in (local, peer)
    )


def fixed_ntfs(path: Path) -> bool:
    if os.name != "nt" or not path.is_absolute() or not _link_free_existing_prefix(path):
        return False
    import ctypes
    from ctypes import wintypes

    nearest = path
    while not nearest.exists():
        if nearest == nearest.parent:
            return False
        nearest = nearest.parent
    try:
        # The native volume query follows junctions, so it must never precede prefix validation.
        with _validated_directories(nearest):
            kernel = _windows_dll("kernel32")
            root = ctypes.create_unicode_buffer(32768)
            volume_path = kernel.GetVolumePathNameW
            volume_path.argtypes = (wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD)
            volume_path.restype = wintypes.BOOL
            if not volume_path(str(nearest), root, len(root)):
                return False
            drive_type = kernel.GetDriveTypeW
            drive_type.argtypes, drive_type.restype = (wintypes.LPCWSTR,), wintypes.UINT
            if drive_type(root.value) != 3:
                return False
            filesystem = ctypes.create_unicode_buffer(64)
            volume = kernel.GetVolumeInformationW
            volume.argtypes = (
                wintypes.LPCWSTR,
                wintypes.LPWSTR,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.DWORD),
                ctypes.POINTER(wintypes.DWORD),
                ctypes.POINTER(wintypes.DWORD),
                wintypes.LPWSTR,
                wintypes.DWORD,
            )
            volume.restype = wintypes.BOOL
            return (
                bool(volume(root.value, None, 0, None, None, None, filesystem, len(filesystem)))
                and filesystem.value.upper() == "NTFS"
            )
    except (OSError, ValueError, RuntimeError):
        return False


def _trusted_private_chain(
    chain: tuple[int, ...], entries: tuple[os.stat_result, ...], uid: int, *, projected: bool
) -> bool:
    leaf = entries[-1]
    if leaf.st_uid != uid:
        return False
    if projected:
        owner_access = stat.S_IWUSR | stat.S_IXUSR
        if leaf.st_mode & owner_access != owner_access or shared_write_bits(chain[-1], leaf):
            return False
    if not projected and stat.S_IMODE(leaf.st_mode) != 0o700:
        return False
    for fd, parent, child in zip(chain[:-1], entries[:-1], entries[1:], strict=True):
        if parent.st_uid not in {0, uid}:
            return False
        if shared_write_bits(fd, parent) and (
            not parent.st_mode & stat.S_ISVTX or child.st_uid != uid
        ):
            return False
    return True


def _filesystem_path(
    path: Path, chain: tuple[int, ...], mounts: dict[int, MountInfo]
) -> tuple[tuple[int, int], Path]:
    mount, device = mount_for_directory(chain[-1], mounts)
    root = Path(mount.root)
    point = Path(mount.mount_point)
    if root.anchor != "/" or point.anchor != "/" or ".." in (*root.parts, *point.parts):
        raise ValueError("invalid mount locator")
    existing = Path(*path.parts[: len(chain)])
    return device, root / existing.relative_to(point) / path.relative_to(existing)


def _linux_recovery_qualification(
    private: Path,
    served: tuple[Path, ...],
    qualifier: LinuxFilesystemQualifier,
    *,
    create: bool = False,
    expected_leaf: tuple[int, int] | None = None,
) -> tuple[int, int] | None:
    if sys.platform != "linux":
        raise DurableStateError("filesystem_unqualified")
    try:
        with ExitStack() as stack:
            paths = (private, *served)
            chains = tuple(
                stack.enter_context(open_directory_chain(path, allow_missing=True))
                for path in paths
            )
            entries = tuple(tuple(os.fstat(fd) for fd in chain) for chain in chains)
            projected = len(chains[0]) < len(private.parts)
            if (
                len(private.parts) - len(chains[0]) > 1
                or not _trusted_private_chain(
                    chains[0], entries[0], os.geteuid(), projected=projected
                )
                or (
                    expected_leaf is not None
                    and (projected or directory_identity(entries[0][-1]) != expected_leaf)
                )
            ):
                raise DurableStateError("storage_unsafe")
            mounts = read_mounts()
            if any(
                path in Path(mount.mount_point).parents
                for mount in mounts.values()
                for path in paths
            ):
                # A descendant mount can map a hidden alias into either namespace.
                raise DurableStateError("storage_unsafe")
            physical = tuple(
                _filesystem_path(path, chain, mounts)
                for path, chain in zip(paths, chains, strict=True)
            )
            private_ids = tuple(map(directory_identity, entries[0]))
            private_device, private_path = physical[0]
            for serving, served_entries, (device, path) in zip(
                served, entries[1:], physical[1:], strict=True
            ):
                served_ids = tuple(map(directory_identity, served_entries))
                # Mount roots can bind an interior subtree whose original ancestors are absent
                # from the visible chain. Cross-check both inode ancestry and superblock paths.
                if (
                    (not projected and private_ids[-1] in served_ids)
                    or (len(served_ids) == len(serving.parts) and served_ids[-1] in private_ids)
                    or (device == private_device and _overlaps(private_path, path))
                ):
                    raise DurableStateError("storage_unsafe")
            result = qualifier.qualify(chains[0])
            if not result.tiers.durable:
                raise DurableStateError(result.reason_code or "filesystem_unqualified")
            if read_mounts() != mounts:
                raise DurableStateError("storage_unsafe")
            for path, original in zip(paths, entries, strict=True):
                # Creation is relative to the still-pinned parent. A new leaf from another
                # initializer is admitted by the same full checks as one already present.
                checked = path.parent if create and projected and path == private else path
                with open_directory_chain(checked, allow_missing=True) as visible:
                    current = tuple(os.fstat(fd) for fd in visible)
                if any(
                    directory_identity(before) != directory_identity(after)
                    or before.st_uid != after.st_uid
                    or before.st_mode != after.st_mode
                    for before, after in zip(original, current, strict=True)
                ):
                    raise DurableStateError("storage_unsafe")
            if create and projected:
                parent = chains[0][-1]
                try:
                    os.mkdir(private.name, 0o700, dir_fd=parent)
                except FileExistsError:
                    pass
                else:
                    os.fsync(parent)
                leaf = os.stat(private.name, dir_fd=parent, follow_symlinks=False)
                return _linux_recovery_qualification(
                    private, served, qualifier, expected_leaf=directory_identity(leaf)
                )
            return None if projected else private_ids[-1]
    except DurableStateError:
        raise
    except (OSError, ValueError, KeyError) as error:
        raise DurableStateError("storage_unsafe") from error


@dataclass(frozen=True, slots=True)
class RecoveryOwner:
    owner_id: str
    private_root: Path = field(repr=False)


class RecoveryOwnerPort:
    def __init__(
        self,
        *,
        host: HostRootPort | None = None,
        host_facts: Callable[[], tuple[object, object]] = host_recovery_facts,
        public_origins: Callable[[], bool] = lambda: PUBLIC_ORIGINS_VARIABLE in os.environ,
        filesystem: Callable[[Path], bool] | None = None,
    ) -> None:
        self._host = host or ComfyHostRootPort()
        self._facts, self._public = host_facts, public_origins
        self._filesystem = filesystem if filesystem is not None else fixed_ntfs
        self._linux = (
            LinuxFilesystemQualifier() if filesystem is None and sys.platform == "linux" else None
        )

    def resolve(self) -> RecoveryOwner:
        owner, _ = self._resolve()
        return owner

    def prepare_opt_in(self, owner: RecoveryOwner) -> tuple[int, int] | None:
        if self._linux is not None:
            _, identity = self._resolve(owner)
            return identity
        return None

    def _resolve(
        self, opt_in: RecoveryOwner | None = None
    ) -> tuple[RecoveryOwner, tuple[int, int] | None]:
        qualify_host(*self._facts(), public_origins_configured=self._public())
        try:
            private, served = self._host.private_root(), self._host.served_roots()
            if (
                not isinstance(private, Path)
                or not private.is_absolute()
                or len(served) != 3
                or any(not isinstance(root, Path) or not root.is_absolute() for root in served)
                or any(_overlaps(private, root) for root in served)
            ):
                raise DurableStateError("storage_unsafe")
        except HostRootError as error:
            raise DurableStateError("host_unqualified") from error
        namespace = "h3.workspace-state.owner.v1\0" + os.path.normcase(str(private)) + "\0default"
        encoded = os.fsencode(namespace) if sys.platform == "linux" else namespace.encode("utf-8")
        identifier = "owner_" + hashlib.sha256(encoded).hexdigest()[:32]
        owner = RecoveryOwner(identifier, private)
        if opt_in is not None and owner != opt_in:
            raise DurableStateError("owner_changed")
        identity = None
        if self._linux is not None:
            # IMPORTANT: never create here. A status read takes this path before any opt-in, and
            # a missing root must stay missing.
            secure_private_directory(private, create=False)
            identity = _linux_recovery_qualification(
                private, served, self._linux, create=opt_in is not None
            )
        elif not _link_free_existing_prefix(private):
            raise DurableStateError("storage_unsafe")
        elif self._filesystem(private) is not True:
            raise DurableStateError("filesystem_unqualified")
        return owner, identity
