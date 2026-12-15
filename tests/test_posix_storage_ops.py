"""Linux D3 regression over synthetic store and unrelated sentinel directories."""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from comfyui_h3_context.adapters.segment_artifact_store import ArtifactStoreError, _safe_unlink


@unittest.skipUnless(sys.platform == "linux", "native Linux directory-descriptor regression")
class SegmentDeletionIdentityTests(unittest.TestCase):
    def test_symlink_cannot_redirect_deletion(self) -> None:
        self._assert_ancestor_substitution_confined(symlink=True)

    def test_directory_cannot_redirect_deletion(self) -> None:
        self._assert_ancestor_substitution_confined(symlink=False)

    def _assert_ancestor_substitution_confined(self, *, symlink: bool) -> None:
        with TemporaryDirectory() as fixture:
            root = Path(fixture)
            original = root / "store"
            original.mkdir(mode=0o700)
            unrelated = root / "unrelated"
            unrelated.mkdir(mode=0o700)
            old = root / "moved"
            member = original / "member"
            member.write_bytes(b"checked")
            sentinel = unrelated / "member"
            sentinel.write_bytes(b"unrelated")
            expected = sentinel.stat()
            actual_unlink = os.unlink
            actual_path_unlink = Path.unlink
            reached_delete = False

            def substitute(path: str | os.PathLike[str]) -> None:
                nonlocal reached_delete
                if Path(path).name == member.name and not reached_delete:
                    reached_delete = True
                    original.rename(old)
                    if symlink:
                        original.symlink_to(unrelated, target_is_directory=True)
                    else:
                        unrelated.rename(original)

            def path_unlink_after_substitution(path: Path, missing_ok: bool = False) -> None:
                substitute(path)
                actual_path_unlink(path, missing_ok=missing_ok)

            def relative_unlink_after_substitution(
                path: str | os.PathLike[str], *, dir_fd: int | None = None
            ) -> None:
                substitute(path)
                actual_unlink(path, dir_fd=dir_fd)

            # Python 3.10 Path.unlink uses an import-time accessor. The native port
            # instead calls os.unlink relative to its pinned directory descriptor.
            with (
                patch.object(Path, "unlink", path_unlink_after_substitution),
                patch.object(os, "unlink", relative_unlink_after_substitution),
            ):
                try:
                    _safe_unlink(member, missing_ok=False)
                except ArtifactStoreError as error:
                    # The implementation may report changed store identity to the caller.
                    self.assertIn(str(error), {"unsafe_store_entry", "store_cleanup_failed"})
            self.assertTrue(reached_delete, "test never reached the deletion boundary")
            retained = sentinel if symlink else original / "member"
            self.assertTrue(retained.exists(), "deletion reached the unrelated sentinel")
            self.assertEqual(retained.stat().st_ino, expected.st_ino)
            self.assertEqual(retained.read_bytes(), b"unrelated")

    def test_leaf_swap_after_initial_identity_check_is_refused(self) -> None:
        with TemporaryDirectory() as fixture:
            root = Path(fixture)
            member = root / "member"
            replacement = root / "replacement"
            member.write_bytes(b"checked")
            replacement.write_bytes(b"replacement")
            original_identity = member.stat()
            expected = replacement.stat()
            actual_path_lstat = Path.lstat
            actual_stat = os.stat
            swapped = False

            def swap_after_observation(
                path: str | bytes | int | os.PathLike[str], metadata: os.stat_result
            ) -> os.stat_result:
                nonlocal swapped
                if (
                    not swapped
                    and isinstance(path, (str, Path))
                    and Path(path).name == member.name
                    and (metadata.st_dev, metadata.st_ino)
                    == (original_identity.st_dev, original_identity.st_ino)
                ):
                    swapped = True
                    replacement.replace(member)
                return metadata

            def path_lstat_then_swap(path: Path) -> os.stat_result:
                return swap_after_observation(path, actual_path_lstat(path))

            def stat_then_swap(
                path: str | bytes | int | os.PathLike[str],
                *,
                dir_fd: int | None = None,
                follow_symlinks: bool = True,
            ) -> os.stat_result:
                return swap_after_observation(
                    path, actual_stat(path, dir_fd=dir_fd, follow_symlinks=follow_symlinks)
                )

            refusal: ArtifactStoreError | None = None
            with (
                patch.object(Path, "lstat", path_lstat_then_swap),
                patch.object(os, "stat", stat_then_swap),
            ):
                try:
                    _safe_unlink(member, missing_ok=False)
                except ArtifactStoreError as error:
                    refusal = error
            self.assertTrue(swapped, "test never observed the admitted leaf")
            self.assertIsNotNone(refusal, "replacement was not refused")
            self.assertEqual(str(refusal), "unsafe_store_entry")
            self.assertEqual(member.stat().st_ino, expected.st_ino)
            self.assertEqual(member.read_bytes(), b"replacement")

    def test_deletion_waits_for_cooperating_writer(self) -> None:
        if sys.platform != "linux":
            self.skipTest("requires the Linux flock and fork APIs")

        import fcntl
        import multiprocessing

        context = multiprocessing.get_context("fork")
        with TemporaryDirectory() as fixture:
            parent = Path(fixture)
            member = parent / "member"
            member.write_bytes(b"checked")
            competitor = parent / "competitor"
            descriptor = os.open(parent, os.O_DIRECTORY | os.O_RDONLY)
            receiver, sender = context.Pipe(duplex=False)

            def delete() -> None:
                receiver.close()
                # Drop the inherited writer description before taking a distinct lease.
                os.close(descriptor)
                actual_flock = fcntl.flock

                def mark_attempt(fd: int, operation: int) -> None:
                    if operation & fcntl.LOCK_EX:
                        sender.send("lease")
                    actual_flock(fd, operation)

                with patch.object(fcntl, "flock", mark_attempt):
                    _safe_unlink(member, missing_ok=False)
                sender.send("deleted")
                sender.close()

            process = context.Process(target=delete)
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX)
                process.start()
                sender.close()
                self.assertTrue(receiver.poll(5), "deleter did not reach the lease boundary")
                self.assertEqual(receiver.recv(), "lease", "deleter bypassed the writer's lease")
                self.assertEqual(member.read_bytes(), b"checked")
                competitor.write_bytes(b"writer")
                expected = competitor.stat()
                fcntl.flock(descriptor, fcntl.LOCK_UN)
                self.assertTrue(receiver.poll(5), "deleter did not resume after lease release")
                self.assertEqual(receiver.recv(), "deleted")
                process.join(5)
                self.assertEqual(process.exitcode, 0)
                self.assertFalse(member.exists())
                self.assertEqual(competitor.read_bytes(), b"writer")
                self.assertEqual(competitor.stat().st_ino, expected.st_ino)
            finally:
                os.close(descriptor)
                sender.close()
                receiver.close()
                if process.pid is not None:
                    if process.is_alive():
                        process.terminate()
                    process.join(5)
                    if process.is_alive():
                        process.kill()
                        process.join(5)
                    process.close()
