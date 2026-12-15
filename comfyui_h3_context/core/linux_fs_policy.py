"""Linux filesystem identity and storage-tier policy, independent of system calls."""

from __future__ import annotations

import re
from dataclasses import dataclass, field

# Linux v6.6 UAPI magic.h, plus the NTFS3 and OpenZFS superblock values.
FILESYSTEM_MAGIC = {
    "ext4": 0xEF53,
    "xfs": 0x58465342,
    "btrfs": 0x9123683E,
    "f2fs": 0xF2F52010,
    "tmpfs": 0x01021994,
    "overlay": 0x794C7630,
    "9p": 0x01021997,
    "fuse": 0x65735546,
    "virtiofs": 0x65735546,
    "nfs": 0x6969,
    "nfs4": 0x6969,
    "smbfs": 0x517B,
    "cifs": 0xFF534D42,
    "smb3": 0xFE534D42,
    "vfat": 0x4D44,
    "exfat": 0x2011BAB0,
    "ntfs3": 0x7366746E,
    "zfs": 0x2FC12FC1,
}
_DURABLE_FILESYSTEMS = frozenset({"ext4", "xfs", "btrfs", "f2fs"})
_VOLATILE_FILESYSTEMS = _DURABLE_FILESYSTEMS | {"tmpfs", "overlay"}
_MOUNT_ESCAPE = re.compile(r"\\([0-7]{3})")


@dataclass(frozen=True, slots=True)
class MountInfo:
    mount_id: int
    parent_id: int
    device: tuple[int, int]
    root: str = field(repr=False)
    mount_point: str = field(repr=False)
    mount_options: frozenset[str]
    optional_fields: tuple[str, ...]
    filesystem: str
    source: str = field(repr=False)
    super_options: frozenset[str] = field(repr=False)

    @property
    def is_drvfs(self) -> bool:
        return self.filesystem == "9p" and (
            self.source == "drvfs"
            or any(
                option == "aname=drvfs" or option.startswith("aname=drvfs;")
                for option in self.super_options
            )
        )


@dataclass(frozen=True, slots=True)
class StorageTiers:
    durable: bool = False
    volatile: bool = False
    executable_install: bool = False
    fd_verified_install: bool = False


def _unescape(value: str) -> str:
    return _MOUNT_ESCAPE.sub(lambda match: chr(int(match[1], 8)), value)


def parse_mountinfo(text: str) -> dict[int, MountInfo]:
    mounts: dict[int, MountInfo] = {}
    for line in text.split("\n"):
        if not line:
            continue
        left, separator, right = line.partition(" - ")
        mount_fields = left.split(" ")
        filesystem_fields = right.split(" ")
        if not separator or len(mount_fields) < 6 or len(filesystem_fields) != 3:
            raise ValueError("invalid mountinfo row")
        mount_id, parent_id = map(int, mount_fields[:2])
        major, minor = map(int, mount_fields[2].split(":"))
        if mount_id in mounts or min(mount_id, parent_id, major, minor) < 0:
            raise ValueError("invalid mount identity")
        filesystem, source, super_options = filesystem_fields
        mounts[mount_id] = MountInfo(
            mount_id,
            parent_id,
            (major, minor),
            _unescape(mount_fields[3]),
            _unescape(mount_fields[4]),
            frozenset(mount_fields[5].split(",")),
            tuple(mount_fields[6:]),
            filesystem,
            _unescape(source),
            frozenset(_unescape(option) for option in super_options.split(",")),
        )
    return mounts


@dataclass(frozen=True, slots=True)
class ProcStat:
    pid: int
    state: str
    parent_pid: int
    start_ticks: int


def parse_proc_stat(text: str) -> ProcStat:
    """Read diagnostic process identifiers without trusting them for authorization."""
    pid, opening, body = text.partition(" (")
    _, closing, tail = body.rpartition(") ")
    fields = tail.split()
    if not opening or not closing or len(fields) < 20 or len(fields[0]) != 1:
        raise ValueError("invalid proc stat row")
    return ProcStat(int(pid), fields[0], int(fields[1]), int(fields[19]))


def storage_tiers(
    mount: MountInfo,
    *,
    magic: int,
    device: tuple[int, int],
    read_only: bool,
    no_exec: bool,
    probe_passed: bool,
    permission_metadata: bool,
) -> StorageTiers:
    filesystem = mount.filesystem
    if (
        mount.device != device
        or FILESYSTEM_MAGIC.get(filesystem) != magic
        or read_only
        or "rw" not in mount.mount_options
        or "ro" in mount.mount_options
        or "ro" in mount.super_options
        or not probe_passed
    ):
        return StorageTiers()

    durable = filesystem in _DURABLE_FILESYSTEMS and permission_metadata
    volatile = (filesystem in _VOLATILE_FILESYSTEMS and permission_metadata) or mount.is_drvfs
    executable = volatile and not no_exec and "noexec" not in mount.mount_options
    return StorageTiers(durable, volatile, executable, executable and permission_metadata)
