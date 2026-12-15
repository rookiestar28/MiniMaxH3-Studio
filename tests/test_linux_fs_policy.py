import os
import stat
import sys
import unittest
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, call, patch

from comfyui_h3_context.adapters.posix_filesystem_qualifier import (
    FilesystemQualification,
    LinuxFilesystemQualifier,
    _LiveProbe,
    _MountSnapshot,
)
from comfyui_h3_context.adapters.posix_storage_ops import open_directory_chain
from comfyui_h3_context.core.linux_fs_policy import (
    FILESYSTEM_MAGIC,
    MountInfo,
    StorageTiers,
    parse_mountinfo,
    parse_proc_stat,
    storage_tiers,
)


class LinuxFilesystemPolicyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mount = parse_mountinfo(
            r"40 12 8:2 /via\040alias /mnt/space\040here rw,nosuid shared:2 master:4"
            r" - ext4 /dev/sda2 rw,errors=remount-ro"
        )[40]

    def _tiers(
        self,
        mount: MountInfo,
        magic: int = 0xEF53,
        *,
        device: tuple[int, int] = (8, 2),
        read_only: bool = False,
        no_exec: bool = False,
        probe_passed: bool = True,
        permission_metadata: bool = True,
    ) -> StorageTiers:
        return storage_tiers(
            mount,
            magic=magic,
            device=device,
            read_only=read_only,
            no_exec=no_exec,
            probe_passed=probe_passed,
            permission_metadata=permission_metadata,
        )

    def test_mountinfo_preserves_bind_root_and_decodes_octal_fields(self) -> None:
        self.assertEqual(self.mount.parent_id, 12)
        self.assertEqual(self.mount.root, "/via alias")
        self.assertEqual(self.mount.mount_point, "/mnt/space here")
        self.assertEqual(self.mount.optional_fields, ("shared:2", "master:4"))
        self.assertEqual(self.mount.device, (8, 2))
        mounts = parse_mountinfo(r"41 12 0:70 / /mnt/b rw - 9p B:\134 rw,aname=drvfs;path=B:\134")
        self.assertEqual(mounts[41].source, "B:\\")
        self.assertTrue(mounts[41].is_drvfs)

    def test_duplicate_or_malformed_mount_rows_are_rejected(self) -> None:
        row = "2 1 8:1 / / rw - ext4 /dev/sda1 rw"
        for text in (f"{row}\n{row}", "2 1 8:1 / / rw", row.replace("8:1", "8:1:1")):
            with self.subTest(text=text), self.assertRaises(ValueError):
                parse_mountinfo(text)

    def test_proc_stat_reads_parent_and_start_time_after_parenthesized_comm(self) -> None:
        row = "45 (command ) with spaces) S 12 " + "0 " * 17 + "2048 0\n"
        result = parse_proc_stat(row)
        self.assertEqual(
            (result.pid, result.state, result.parent_pid, result.start_ticks), (45, "S", 12, 2048)
        )

    def test_all_filesystem_classes(self) -> None:
        cases = {
            "ext4": StorageTiers(True, True, True, True),
            "xfs": StorageTiers(True, True, True, True),
            "btrfs": StorageTiers(True, True, True, True),
            "f2fs": StorageTiers(True, True, True, True),
            "tmpfs": StorageTiers(False, True, True, True),
            "overlay": StorageTiers(False, True, True, True),
        }
        for filesystem, magic in (*FILESYSTEM_MAGIC.items(), ("unknown", 42)):
            with self.subTest(filesystem=filesystem):
                mount = replace(self.mount, filesystem=filesystem)
                self.assertEqual(
                    self._tiers(mount, magic),
                    cases.get(filesystem, StorageTiers()),
                )

    def test_only_confirmed_drvfs_is_volatile_without_permission_metadata(self) -> None:
        mount = replace(self.mount, filesystem="9p", source="drvfs")
        self.assertEqual(
            self._tiers(mount, 0x01021997, permission_metadata=False),
            StorageTiers(False, True, True, False),
        )
        self.assertEqual(self._tiers(self.mount, permission_metadata=False), StorageTiers())

    def test_mount_and_probe_disagreements_refuse_all_tiers(self) -> None:
        for result in (
            self._tiers(self.mount, read_only=True),
            self._tiers(self.mount, device=(8, 3)),
            self._tiers(self.mount, probe_passed=False),
        ):
            self.assertEqual(result, StorageTiers())
        for mount in (
            replace(self.mount, mount_options=frozenset({"ro"})),
            replace(self.mount, super_options=frozenset({"ro"})),
            replace(self.mount, filesystem="ext3"),
        ):
            self.assertEqual(self._tiers(mount), StorageTiers())
        self.assertEqual(self._tiers(self.mount, 0x1021994), StorageTiers())

    def test_noexec_keeps_storage_tiers_but_refuses_executable_install(self) -> None:
        mount = replace(self.mount, mount_options=frozenset({"rw", "noexec"}))
        self.assertEqual(self._tiers(mount), StorageTiers(True, True))
        self.assertEqual(self._tiers(self.mount, no_exec=True), StorageTiers(True, True))


class LinuxFilesystemQualifierTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mount = parse_mountinfo("40 12 8:2 / /mnt/test rw - ext4 /dev/sda2 rw")[40]
        self.snapshot = _MountSnapshot(self.mount, 0xEF53, (8, 2), 0)

    @staticmethod
    def _qualify_synthetic(qualifier: LinuxFilesystemQualifier, fd: int) -> FilesystemQualification:
        with patch(
            "comfyui_h3_context.adapters.posix_filesystem_qualifier.require_trusted_storage_chain"
        ):
            return qualifier.qualify((fd,))

    def test_success_cache_separates_bind_mounts_and_rechecks_current_flags(self) -> None:
        alias = replace(self.snapshot, mount=replace(self.mount, mount_id=41))
        read_only = replace(self.snapshot, flags=1)
        snapshot = Mock(
            side_effect=[
                self.snapshot,
                self.snapshot,
                self.snapshot,
                alias,
                alias,
                read_only,
            ]
        )
        probe = Mock(return_value=_LiveProbe(True, True))
        qualifier = LinuxFilesystemQualifier(snapshot=snapshot, probe=probe)
        for fd in (1, 1, 2):
            result = self._qualify_synthetic(qualifier, fd)
            self.assertTrue(result.tiers.durable)
            self.assertIsNone(result.reason_code)
        self.assertEqual(probe.call_args_list, [call(1), call(2)])
        self.assertEqual(self._qualify_synthetic(qualifier, 1).tiers, StorageTiers())
        self.assertEqual(snapshot.call_count, 6)

    def test_root_local_probe_failure_does_not_poison_peer_on_same_mount(self) -> None:
        probe = Mock(side_effect=[PermissionError("denied"), _LiveProbe(True, True)])
        qualifier = LinuxFilesystemQualifier(snapshot=lambda fd: self.snapshot, probe=probe)

        self.assertEqual(self._qualify_synthetic(qualifier, 1).reason_code, "storage_unsafe")
        self.assertTrue(self._qualify_synthetic(qualifier, 2).tiers.durable)
        self.assertEqual(probe.call_args_list, [call(1), call(2)])

    def test_probe_does_not_admit_changed_mount_or_cache_its_result(self) -> None:
        next_mount = replace(self.snapshot, mount=replace(self.mount, mount_id=44))
        snapshot = Mock(side_effect=[self.snapshot, next_mount, next_mount, next_mount])
        probe = Mock(return_value=_LiveProbe(True, True))
        qualifier = LinuxFilesystemQualifier(snapshot=snapshot, probe=probe)

        self.assertEqual(self._qualify_synthetic(qualifier, 1).tiers, StorageTiers())
        self.assertTrue(self._qualify_synthetic(qualifier, 1).tiers.durable)
        self.assertEqual(probe.call_count, 2)

    def test_successful_drvfs_probe_keeps_case_and_metadata_facts(self) -> None:
        mount = replace(self.mount, filesystem="9p", source="drvfs")
        snapshot = replace(self.snapshot, mount=mount, magic=0x01021997)
        qualifier = LinuxFilesystemQualifier(
            snapshot=lambda fd: snapshot, probe=lambda fd: _LiveProbe(False, False)
        )

        result = self._qualify_synthetic(qualifier, 1)
        self.assertTrue(result.tiers.volatile)
        self.assertFalse(result.tiers.durable)
        self.assertFalse(result.permission_metadata)
        self.assertIs(result.case_sensitive, False)

    @unittest.skipUnless(sys.platform == "linux", "requires native descriptor-relative probe")
    def test_drvfs_rejects_probe_child_writable_by_other_users(self) -> None:
        mount = replace(self.mount, filesystem="9p", source="drvfs")
        snapshot = replace(self.snapshot, mount=mount, magic=0x01021997)
        qualifier = LinuxFilesystemQualifier(snapshot=lambda fd: snapshot)
        actual_fstat = os.fstat
        child_observed = False

        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            with open_directory_chain(root) as chain:

                def report_shared_child(fd: int) -> os.stat_result:
                    nonlocal child_observed
                    entry = actual_fstat(fd)
                    if stat.S_ISDIR(entry.st_mode) and fd not in chain:
                        child_observed = True
                        return os.stat_result((entry.st_mode | stat.S_IWOTH, *entry[1:]))
                    return entry

                with (
                    patch.object(os, "fstat", report_shared_child),
                    patch.object(os, "open", wraps=os.open) as open_entry,
                ):
                    result = qualifier.qualify(chain)

            self.assertTrue(child_observed)
            self.assertEqual(list(root.iterdir()), [])
        self.assertEqual(result.tiers, StorageTiers())
        self.assertEqual(result.reason_code, "storage_unsafe")
        self.assertFalse(any(args[1] & os.O_CREAT for args, _ in open_entry.call_args_list))

    @unittest.skipUnless(sys.platform == "linux", "requires a native directory descriptor chain")
    def test_drvfs_rejects_nonsticky_writable_ancestor_before_probe(self) -> None:
        mount = replace(self.mount, filesystem="9p", source="drvfs")
        snapshot = replace(self.snapshot, mount=mount, magic=0x01021997)
        probe = Mock(return_value=_LiveProbe(False, False))
        qualifier = LinuxFilesystemQualifier(snapshot=lambda fd: snapshot, probe=probe)
        actual_fstat = os.fstat

        with TemporaryDirectory() as scratch:
            root = Path(scratch) / "private"
            root.mkdir(mode=0o700)
            with open_directory_chain(root) as chain:

                def report_shared_ancestor(fd: int) -> os.stat_result:
                    entry = actual_fstat(fd)
                    if fd == chain[-2]:
                        mode = (entry.st_mode | stat.S_IWOTH) & ~stat.S_ISVTX
                        return os.stat_result((mode, *entry[1:]))
                    return entry

                with patch.object(os, "fstat", report_shared_ancestor):
                    result = qualifier.qualify(chain)

            self.assertEqual(list(root.iterdir()), [])
        self.assertEqual(result.tiers, StorageTiers())
        self.assertEqual(result.reason_code, "storage_unsafe")
        probe.assert_not_called()
