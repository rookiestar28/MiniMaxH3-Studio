"""Only real server facts and a non-served qualified filesystem select a recovery owner."""

from __future__ import annotations

import importlib
import importlib.util
import os
import stat
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

from comfyui_h3_context.adapters import recovery_owner
from comfyui_h3_context.adapters.posix_filesystem_qualifier import (
    FilesystemQualification,
    mount_for_directory,
)
from comfyui_h3_context.adapters.workspace_state_service import WorkspaceStateService
from comfyui_h3_context.core.durable_workspace_state import DurableStateError
from comfyui_h3_context.core.linux_fs_policy import MountInfo, StorageTiers

MODULE = "comfyui_h3_context.adapters.recovery_owner"


def server_facts(**overrides: object) -> tuple[SimpleNamespace, SimpleNamespace]:
    args = SimpleNamespace(listen="127.0.0.1", multi_user=False, enable_cors_header=None)
    for name, value in overrides.items():
        setattr(args, name, value)
    return args, SimpleNamespace(users={"default": "default"})


class RecoveryOwnerTests(unittest.TestCase):
    def module(self) -> ModuleType:
        self.assertIsNotNone(
            importlib.util.find_spec(MODULE), "missing server-owned recovery qualification port"
        )
        return importlib.import_module(MODULE)

    def test_all_declared_listeners_and_single_user_mapping_must_qualify(self) -> None:
        module = self.module()
        args, users = server_facts(listen="127.0.0.1,::1")
        module.qualify_host(args, users, public_origins_configured=False)
        for changes in (
            {"listen": "127.0.0.1,0.0.0.0"},
            {"listen": "localhost"},
            {"listen": "::"},
            {"listen": "127.0.0.1,"},
            {"multi_user": True},
            {"multi_user": 0},
            {"enable_cors_header": "*"},
        ):
            with self.subTest(changes=changes), self.assertRaises(DurableStateError):
                module.qualify_host(*server_facts(**changes), public_origins_configured=False)
        for mapping in ({}, {"default": "default", "foreign": "foreign"}, {"default": "other"}):
            with self.subTest(mapping=mapping), self.assertRaises(DurableStateError):
                module.qualify_host(
                    args, SimpleNamespace(users=mapping), public_origins_configured=False
                )
        with self.assertRaises(DurableStateError):
            module.qualify_host(args, users, public_origins_configured=True)

    def test_request_uses_actual_socket_and_peer_not_host_or_profile_header(self) -> None:
        module = self.module()
        for local, peer, accepted in (
            (("127.0.0.1", 8188), ("127.0.0.1", 9000), True),
            (("::1", 8188, 0, 0), ("::1", 9000, 0, 0), True),
            (("127.0.0.1", 8188), ("192.0.2.1", 9000), False),
            (("192.0.2.1", 8188), ("127.0.0.1", 9000), False),
            (None, ("127.0.0.1", 9000), False),
        ):
            transport = SimpleNamespace(
                get_extra_info=lambda name, local=local, peer=peer: {
                    "sockname": local,
                    "peername": peer,
                }.get(name)
            )
            request = SimpleNamespace(
                transport=transport, headers={"Host": "127.0.0.1:8188", "comfy-user": "default"}
            )
            with self.subTest(local=local, peer=peer):
                self.assertEqual(module.request_is_loopback(request), accepted)
        self.assertFalse(
            module.request_is_loopback(SimpleNamespace(headers={"Host": "127.0.0.1:8188"}))
        )

    def test_private_owner_is_stable_server_derived_and_has_no_default_off_io(self) -> None:
        module = self.module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).absolute()
            private = root / "private"
            host = SimpleNamespace(
                private_root=lambda: private,
                served_roots=lambda: (root / "input", root / "output", root / "temp"),
            )
            port = module.RecoveryOwnerPort(
                host=host,
                host_facts=lambda: server_facts(),
                public_origins=lambda: False,
                filesystem=lambda path: True,
            )
            first, second = port.resolve(), port.resolve()
            self.assertEqual(first, second)
            self.assertRegex(first.owner_id, r"^owner_[0-9a-f]{32}$")
            self.assertNotIn("default", first.owner_id)
            self.assertFalse(private.exists())
            unsafe = module.RecoveryOwnerPort(
                host=SimpleNamespace(
                    private_root=lambda: root / "temp/private", served_roots=host.served_roots
                ),
                host_facts=lambda: server_facts(),
                public_origins=lambda: False,
                filesystem=lambda path: True,
            )
            with self.assertRaises(DurableStateError):
                unsafe.resolve()
            unsupported = module.RecoveryOwnerPort(
                host=host,
                host_facts=lambda: server_facts(),
                public_origins=lambda: False,
                filesystem=lambda path: False,
            )
            with self.assertRaisesRegex(DurableStateError, "filesystem_unqualified"):
                unsupported.resolve()

    @unittest.skipUnless(os.name == "nt", "native fixed NTFS qualification is Windows-specific")
    def test_native_volume_qualification_reads_real_fixed_ntfs_without_creating_tail(self) -> None:
        module = self.module()
        with tempfile.TemporaryDirectory() as directory:
            tail = Path(directory).absolute() / "not-created"
            self.assertTrue(module.fixed_ntfs(tail))
            self.assertFalse(tail.exists())


@unittest.skipUnless(sys.platform == "linux", "native Linux recovery directory admission")
class LinuxRecoveryOwnerTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name).absolute()
        self.private = self.base / "private"
        self.served = tuple(self.base / name for name in ("input", "output", "temp"))
        self.served[0].mkdir()
        self.served[1].mkdir()
        # Inject the mount's operation result. Directory, mount identity and mkdir are native.
        qualifier = Mock(
            qualify=Mock(
                return_value=FilesystemQualification(
                    StorageTiers(durable=True, volatile=True), reason_code=None
                )
            )
        )
        binding = patch.object(recovery_owner, "LinuxFilesystemQualifier", return_value=qualifier)
        binding.start()
        self.addCleanup(binding.stop)
        self.port = recovery_owner.RecoveryOwnerPort(
            host=SimpleNamespace(
                private_root=lambda: self.private, served_roots=lambda: self.served
            ),
            host_facts=lambda: server_facts(),
            public_origins=lambda: False,
        )

    def test_explicit_enable_creates_exact_private_leaf_and_durable_family(self) -> None:
        service = WorkspaceStateService(owner_port=self.port, collector=lambda: ())
        self.addCleanup(service.close)
        result = service.dispatch(
            {"intent": "set_enabled", "enabled": True, "expected_revision": 0}
        )
        self.assertTrue(result["projection"]["enabled"])
        self.assertEqual(stat.S_IMODE(self.private.stat().st_mode), 0o700)
        self.assertEqual([entry.name for entry in self.private.iterdir()], ["workspace-state"])

    def test_eexist_race_admits_the_competitors_safe_existing_leaf(self) -> None:
        owner = self.port.resolve()
        original = os.mkdir

        def compete(path: str, mode: int, *, dir_fd: int | None = None) -> None:
            original(path, mode, dir_fd=dir_fd)
            raise FileExistsError()

        with patch.object(os, "mkdir", side_effect=compete) as mkdir:
            identity = self.port.prepare_opt_in(owner)
        mkdir.assert_called_once()
        created = self.private.stat()
        self.assertEqual(identity, (created.st_dev, created.st_ino))
        self.assertEqual(list(self.private.iterdir()), [])

    def test_restrictive_umask_refuses_and_keeps_the_created_leaf(self) -> None:
        owner = self.port.resolve()
        previous = os.umask(0o100)
        try:
            with self.assertRaisesRegex(DurableStateError, "^storage_unsafe$"):
                self.port.prepare_opt_in(owner)
        finally:
            os.umask(previous)
        self.assertEqual(stat.S_IMODE(self.private.stat().st_mode), 0o600)

    def test_untrusted_parent_refuses_before_mkdir(self) -> None:
        owner = self.port.resolve()
        self.base.chmod(0o777)
        with (
            patch.object(os, "mkdir") as mkdir,
            self.assertRaisesRegex(DurableStateError, "^storage_unsafe$"),
        ):
            self.port.prepare_opt_in(owner)
        mkdir.assert_not_called()
        self.assertFalse(self.private.exists())

    def test_symlink_at_every_private_depth_leaves_foreign_entry_unchanged(self) -> None:
        actual = self.base / "actual"
        parent = actual / "parent"
        child = parent / "child"
        child.mkdir(mode=0o700, parents=True)
        sentinel = child / "foreign"
        sentinel.write_bytes(b"foreign")
        before = sentinel.stat()
        for depth, target in enumerate((actual, parent, child)):
            with self.subTest(depth=depth):
                parts = child.relative_to(actual.parent).parts
                link = self.base / "fixtures" / Path(*parts[:depth], "link")
                link.parent.mkdir(parents=True, exist_ok=True)
                link.symlink_to(target, target_is_directory=True)
                self.private = link.joinpath(*parts[depth + 1 :])
                with self.assertRaisesRegex(DurableStateError, "^storage_unsafe$"):
                    self.port.resolve()
        after = sentinel.stat()
        self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))
        self.assertEqual(sentinel.read_bytes(), b"foreign")

    def test_both_private_and_served_ancestry_directions_are_refused(self) -> None:
        original_private = self.private
        original_served = self.served
        for private, served in (
            (self.served[0] / "private", self.served),
            (original_private, (original_private / "input", *original_served[1:])),
        ):
            with self.subTest(private_is_ancestor=private == original_private):
                original_private.mkdir(mode=0o700, exist_ok=True)
                self.private, self.served = private, served
                with self.assertRaisesRegex(DurableStateError, "^storage_unsafe$"):
                    self.port.resolve()
                self.assertFalse((original_private / "input").exists())
                self.assertFalse((original_served[0] / "private").exists())

    def test_sticky_parent_admits_only_the_caller_owned_child(self) -> None:
        self.private.mkdir(mode=0o700)
        self.base.chmod(0o1777)
        initial = self.private.stat()
        try:
            self.assertEqual(self.port.resolve().private_root, self.private)
            fake_uid = initial.st_uid + 1
            # Use the real directory metadata and vary only the admission EUID.
            with (
                patch.object(os, "geteuid", return_value=fake_uid),
                self.assertRaisesRegex(DurableStateError, "^storage_unsafe$"),
            ):
                self.port.resolve()
        finally:
            self.base.chmod(0o700)
        after = self.private.stat()
        self.assertEqual((initial.st_dev, initial.st_ino), (after.st_dev, after.st_ino))
        self.assertEqual(list(self.private.iterdir()), [])

    def test_fresh_status_writes_no_private_root_or_opt_in_record(self) -> None:
        service = WorkspaceStateService(owner_port=self.port, collector=lambda: ())
        self.addCleanup(service.close)
        before = sorted(self.base.iterdir())
        result = service.dispatch({"intent": "status"})
        self.assertFalse(result["projection"]["enabled"])
        self.assertEqual(result["projection"]["revision"], 0)
        self.assertEqual(sorted(self.base.iterdir()), before)

    def test_bind_mount_root_cannot_hide_a_private_interior_alias(self) -> None:
        self.private.mkdir(mode=0o700)
        private_inside = self.private / "inside"
        private_inside.mkdir()
        served = self.served[0]
        served_inode = served.stat().st_ino

        def lookup(fd: int, mounts: dict[int, MountInfo]) -> tuple[MountInfo, tuple[int, int]]:
            mount, device = mount_for_directory(fd, mounts)
            if os.fstat(fd).st_ino == served_inode:
                inside_on_device = Path(mount.root) / private_inside.relative_to(mount.mount_point)
                return replace(mount, root=str(inside_on_device), mount_point=str(served)), device
            return mount, device

        with (
            patch.object(recovery_owner, "mount_for_directory", side_effect=lookup),
            self.assertRaisesRegex(DurableStateError, "^storage_unsafe$"),
        ):
            self.port.resolve()


if __name__ == "__main__":
    unittest.main()
