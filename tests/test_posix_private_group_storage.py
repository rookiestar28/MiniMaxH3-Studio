"""The write bit of a user's own private group is not shared write; every other shared write is.

A distribution that gives each user a group of their own also sets ``umask 0002``, so a cloned
ComfyUI tree is group-writable without anyone else being able to write it. The account facts are
supplied here through the helper's own lookups; the folders and their modes are real. The names
starting with ``test_accepts`` use only what existed before the change, so that they can be run
against an older tree and fail there.

Each refusal case first shows that the same folder passes before the one thing it changes. Without
that control a group-writable folder anywhere above the temporary directory refuses everything,
and every refusal case passes on it.
"""

from __future__ import annotations

import errno
import importlib
import os
import stat
import struct
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from test_media_runtime_posix_discovery import build, linux_pin, make_pair  # noqa: F401

from comfyui_h3_context.adapters import managed_artifact_scopes, recovery_owner
from comfyui_h3_context.adapters import posix_filesystem_qualifier as qualifier
from comfyui_h3_context.adapters.authoring_output_preview import NativeOutputPreview
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore, RenderStoreError
from comfyui_h3_context.adapters.comfyui_media_runtime import _m26_store
from comfyui_h3_context.adapters.joint_av_latent_store import PrivateJointAVLatentStore
from comfyui_h3_context.adapters.media_runtime_resolution import (
    MediaRuntimeSelection,
    ResolutionState,
)
from comfyui_h3_context.adapters.media_scratch_session import (
    close_process_sessions,
    process_session_root,
)
from comfyui_h3_context.adapters.posix_storage_ops import open_directory_chain
from comfyui_h3_context.adapters.workspace_state_service import WorkspaceStateService
from comfyui_h3_context.core.durable_workspace_state import DurableStateError
from comfyui_h3_context.core.linux_fs_policy import StorageTiers
from comfyui_h3_context.core.private_storage_layout import MANAGED_ARTIFACT_SUBTREE

pytestmark = [
    pytest.mark.skipif(sys.platform != "linux", reason="Linux directory modes and accounts"),
    pytest.mark.skipif(
        sys.platform == "linux" and os.geteuid() == 0, reason="the rule never applies to root"
    ),
]

_NAME = "h3user"


@pytest.fixture
def account(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[Callable[..., None]]:
    """Give the helper the facts of a user whose group is theirs alone, changed by keyword."""

    if sys.platform != "linux":
        pytest.skip("Linux accounts")
    pwd = importlib.import_module("pwd")
    grp = importlib.import_module("grp")
    uid, gid = os.geteuid(), tmp_path.stat().st_gid
    cached = getattr(qualifier, "_own_private_group", None)
    tables = tmp_path / "accounts"
    tables.mkdir()

    def install(
        *,
        primary_offset: int = 0,
        group_name: str = _NAME,
        members: tuple[str, ...] = (),
        others: tuple[str, ...] = (),
        local_user: bool = True,
        local_group: bool = True,
    ) -> None:
        primary = gid + primary_offset
        own = SimpleNamespace(pw_name=_NAME, pw_uid=uid, pw_gid=primary)
        everyone = [own]
        everyone.extend(
            SimpleNamespace(pw_name=name, pw_uid=uid + 1, pw_gid=primary) for name in others
        )
        monkeypatch.setattr(pwd, "getpwuid", lambda _: own)
        monkeypatch.setattr(pwd, "getpwall", lambda: everyone)
        monkeypatch.setattr(
            grp,
            "getgrgid",
            lambda _: SimpleNamespace(gr_name=group_name, gr_mem=list(members)),
        )
        user_line = f"{_NAME}:x:{uid}:{primary}::/nonexistent:/bin/sh\n" if local_user else ""
        group_line = f"{group_name}:x:{primary}:\n" if local_group else ""
        (tables / "passwd").write_text(user_line, encoding="utf-8")
        (tables / "group").write_text(group_line, encoding="utf-8")
        monkeypatch.setattr(qualifier, "_PASSWD_FILE", tables / "passwd", raising=False)
        monkeypatch.setattr(qualifier, "_GROUP_FILE", tables / "group", raising=False)
        if cached is not None:
            cached.cache_clear()

    install()
    yield install
    if cached is not None:
        cached.cache_clear()


@pytest.fixture
def durable_mount(monkeypatch: pytest.MonkeyPatch) -> None:
    """The mount's own qualification is injected; directories, modes and identities are real."""

    result = qualifier.FilesystemQualification(
        StorageTiers(durable=True, volatile=True), reason_code=None
    )
    answer = Mock(qualify=Mock(return_value=result))
    monkeypatch.setattr(recovery_owner, "LinuxFilesystemQualifier", Mock(return_value=answer))


def _folder(path: Path, mode: int) -> Path:
    path.mkdir()
    path.chmod(mode)
    return path


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def _check(path: Path) -> None:
    with open_directory_chain(path) as chain:
        qualifier.require_trusted_storage_chain(chain)


def _owned_by(entry: os.stat_result, uid: int) -> os.stat_result:
    return os.stat_result((*entry[:4], uid, *entry[5:10]))


def _access_list(other: int) -> bytes:
    """The kernel's form of: owner, one named user and the group may write; others may read."""

    unnamed = 0xFFFFFFFF
    entries = (
        (0x01, 7, unnamed),
        (0x02, 7, other),
        (0x04, 7, unnamed),
        (0x10, 7, unnamed),
        (0x20, 5, unnamed),
    )
    return struct.pack("<I", 2) + b"".join(struct.pack("<HHI", *entry) for entry in entries)


def _port(tree: Path, private: Path) -> recovery_owner.RecoveryOwnerPort:
    served = tuple(tree / name for name in ("input", "output", "temp"))
    server = SimpleNamespace(listen="127.0.0.1", multi_user=False, enable_cors_header=None)
    users = SimpleNamespace(users={"default": "default"})
    return recovery_owner.RecoveryOwnerPort(
        host=SimpleNamespace(private_root=lambda: private, served_roots=lambda: served),
        host_facts=lambda: (server, users),
        public_origins=lambda: False,
    )


def _group_tree(tmp_path: Path) -> tuple[Path, Path]:
    """`ComfyUI/user` as a clone under `umask 0002` leaves it; the private root does not exist."""

    tree = _folder(tmp_path / "ComfyUI", 0o775)
    _folder(tree / "user", 0o775)
    return tree, tree / "user" / "__h3_context"


@pytest.mark.usefixtures("account")
def test_accepts_a_private_group_that_may_write_the_whole_chain(tmp_path: Path) -> None:
    _check(_folder(_folder(tmp_path / "tree", 0o775) / "leaf", 0o775))


@pytest.mark.usefixtures("account", "durable_mount")
def test_accepts_a_recovery_opt_in_below_a_private_group_tree(tmp_path: Path) -> None:
    tree, private = _group_tree(tmp_path)
    port = _port(tree, private)
    port.prepare_opt_in(port.resolve())
    assert _mode(private) == 0o700


@pytest.mark.usefixtures("account", "durable_mount")
def test_accepts_the_stores_on_a_fresh_group_writable_tree(tmp_path: Path) -> None:
    previous = os.umask(0o002)
    try:
        tree = tmp_path / "ComfyUI"
        (tree / "user").mkdir(parents=True)
        private = tree / "user" / "__h3_context"
        service = WorkspaceStateService(owner_port=_port(tree, private), collector=lambda: ())
        try:
            service.dispatch({"intent": "set_enabled", "enabled": True, "expected_revision": 0})
        finally:
            service.close()
        scratch = private / "media-runtime" / "scratch"
        scratch.mkdir(parents=True)
        session = scratch / "h3-session-test"
        session.mkdir(mode=0o700)
        RenderOutputStore(session).close()
        _m26_store(session / "m26-production-reconstruction")
        PrivateJointAVLatentStore(private / "joint-av-latents", clock_ms=lambda: 1)
        managed_artifact_scopes.open_managed_artifact_store(
            private / MANAGED_ARTIFACT_SUBTREE / ("s" * 32),
            policy=managed_artifact_scopes._POLICY,
            clock_ms=lambda: 1,
        )
        assert _mode(private) == 0o700
    finally:
        os.umask(previous)


def _open_output_stores(scratch: Path) -> None:
    """The two stores the output runtime opens on the binding's scratch root, as it does."""

    store = RenderOutputStore(scratch)
    try:
        NativeOutputPreview(
            root=scratch, renderer_path=scratch / "ffmpeg", probe_path=scratch / "ffprobe"
        ).close()
    finally:
        store.close()


@pytest.mark.usefixtures("account")
def test_accepts_the_output_stores_on_the_shared_scratch_root(tmp_path: Path) -> None:
    scratch = tmp_path / "__h3_context" / "media-runtime" / "scratch"
    previous = os.umask(0o002)
    try:
        process_session_root(scratch)
        # IMPORTANT: the shared root, not the session just made below it. Both stores lease the
        # folder they are given, and the product gives them the root.
        _open_output_stores(scratch)
    finally:
        close_process_sessions()
        os.umask(previous)


def test_a_shared_scratch_root_stays_refused_by_the_output_store(
    account: Callable[..., None], tmp_path: Path
) -> None:
    scratch = _folder(tmp_path / "scratch", 0o775)
    try:
        process_session_root(scratch)
        _open_output_stores(scratch)
        close_process_sessions()
        account(members=(_NAME, "bob"))
        scratch.chmod(0o775)
        process_session_root(scratch)
        assert _mode(scratch) == 0o775
        with pytest.raises(RenderStoreError, match="^store_unavailable$"):
            RenderOutputStore(scratch)
    finally:
        close_process_sessions()


@pytest.mark.parametrize(
    "changes",
    [
        {"primary_offset": 1},
        {"group_name": "staff"},
        {"members": (_NAME, "bob")},
        {"others": ("bob",)},
        {"local_user": False},
        {"local_group": False},
    ],
)
def test_a_group_someone_else_can_be_in_stays_shared(
    account: Callable[..., None], tmp_path: Path, changes: dict[str, object]
) -> None:
    leaf = _folder(tmp_path / "leaf", 0o775)
    _check(leaf)
    account(**changes)
    with pytest.raises(PermissionError):
        _check(leaf)


@pytest.mark.parametrize("mode", [0o757, 0o777])
@pytest.mark.usefixtures("account")
def test_write_for_others_is_never_allowed(tmp_path: Path, mode: int) -> None:
    leaf = _folder(tmp_path / "leaf", 0o775)
    _check(leaf)
    leaf.chmod(mode)
    with pytest.raises(PermissionError):
        _check(leaf)


@pytest.mark.usefixtures("account")
def test_an_access_list_keeps_the_group_shared(tmp_path: Path) -> None:
    leaf = _folder(tmp_path / "leaf", 0o775)
    _check(leaf)
    with patch.object(os, "getxattr", return_value=b""), pytest.raises(PermissionError):
        _check(leaf)


@pytest.mark.usefixtures("account")
def test_a_real_access_list_naming_another_account_is_refused(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("Linux access lists")
    leaf = _folder(tmp_path / "leaf", 0o775)
    _check(leaf)
    try:
        os.setxattr(leaf, "system.posix_acl_access", _access_list(os.geteuid() + 1))
    except OSError:
        pytest.skip("this filesystem takes no access list")
    with pytest.raises(PermissionError):
        _check(leaf)


@pytest.mark.parametrize("code", [errno.ENOTSUP, errno.EIO])
@pytest.mark.usefixtures("account")
def test_an_access_list_that_cannot_be_read_is_not_private(tmp_path: Path, code: int) -> None:
    leaf = _folder(tmp_path / "leaf", 0o775)
    _check(leaf)
    failure = OSError(code, "unreadable")
    with patch.object(os, "getxattr", side_effect=failure), pytest.raises(PermissionError):
        _check(leaf)


@pytest.mark.usefixtures("account")
def test_a_failed_account_lookup_refuses_and_is_not_remembered(tmp_path: Path) -> None:
    pwd = importlib.import_module("pwd")
    leaf = _folder(tmp_path / "leaf", 0o775)
    failure = OSError(errno.EIO, "directory service")
    with patch.object(pwd, "getpwall", side_effect=failure), pytest.raises(PermissionError):
        _check(leaf)
    _check(leaf)


@pytest.mark.usefixtures("account")
def test_only_the_owner_who_is_not_root_has_a_private_group_write(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("Linux accounts")
    with open_directory_chain(_folder(tmp_path / "leaf", 0o775)) as chain:
        entry = os.fstat(chain[-1])
        assert qualifier.group_write_is_private(chain[-1], entry)
        for uid in (0, entry.st_uid + 1):
            assert not qualifier.group_write_is_private(chain[-1], _owned_by(entry, uid))
        with patch.object(os, "geteuid", return_value=0):
            assert not qualifier.group_write_is_private(chain[-1], _owned_by(entry, 0))


@pytest.mark.usefixtures("account")
def test_a_root_owned_group_writable_ancestor_stays_refused(tmp_path: Path) -> None:
    leaf = _folder(_folder(tmp_path / "tree", 0o775) / "leaf", 0o700)
    actual = os.fstat
    with open_directory_chain(leaf) as chain:
        parent = chain[-2]

        def report(fd: int) -> os.stat_result:
            entry = actual(fd)
            return _owned_by(entry, 0) if fd == parent else entry

        qualifier.require_trusted_storage_chain(chain)
        with patch.object(os, "fstat", report), pytest.raises(PermissionError):
            qualifier.require_trusted_storage_chain(chain)


@pytest.mark.usefixtures("account")
def test_a_missing_private_root_is_made_closed_under_a_group_umask(tmp_path: Path) -> None:
    root = tmp_path / "user" / "__h3_context"
    previous = os.umask(0o002)
    try:
        qualifier.secure_private_directory(root, create=True)
    finally:
        os.umask(previous)
    assert _mode(root) == 0o700


@pytest.mark.usefixtures("account")
def test_a_missing_private_root_stays_missing_without_create(tmp_path: Path) -> None:
    qualifier.secure_private_directory(tmp_path / "private", create=False)
    assert not (tmp_path / "private").exists()


@pytest.mark.parametrize("mode", [0o775, 0o755, 0o750])
@pytest.mark.usefixtures("account")
def test_an_own_root_no_one_else_can_write_is_closed(tmp_path: Path, mode: int) -> None:
    root = _folder(tmp_path / "private", mode)
    qualifier.secure_private_directory(root, create=False)
    assert _mode(root) == 0o700


@pytest.mark.usefixtures("account")
def test_a_folder_other_programs_read_only_loses_its_write_bits(tmp_path: Path) -> None:
    open_to_group = _folder(tmp_path / "stills", 0o775)
    limited = _folder(tmp_path / "limited", 0o750)
    missing = tmp_path / "h3-context" / "stills"
    previous = os.umask(0o002)
    try:
        for folder in (open_to_group, limited, missing):
            qualifier.secure_private_directory(folder, create=True, keep_reading=True)
    finally:
        os.umask(previous)
    assert (_mode(open_to_group), _mode(limited), _mode(missing)) == (0o755, 0o750, 0o755)


@pytest.mark.parametrize(
    ("mode", "members"),
    [(0o775, (_NAME, "bob")), (0o777, ()), (0o757, ())],
)
def test_a_root_someone_else_could_write_is_left_alone_and_refused(
    account: Callable[..., None], tmp_path: Path, mode: int, members: tuple[str, ...]
) -> None:
    root = _folder(tmp_path / "private", 0o775)
    _check(root)
    account(members=members)
    root.chmod(mode)
    qualifier.secure_private_directory(root, create=True)
    assert _mode(root) == mode
    with pytest.raises(PermissionError):
        _check(root)


@pytest.mark.parametrize("mode", [0o600, 0o500])
@pytest.mark.usefixtures("account")
def test_a_root_its_owner_limited_gets_no_bits_back(tmp_path: Path, mode: int) -> None:
    root = _folder(tmp_path / "private", mode)
    qualifier.secure_private_directory(root, create=True)
    assert _mode(root) == mode


@pytest.mark.usefixtures("account")
def test_a_linked_private_root_is_not_followed(tmp_path: Path) -> None:
    target = _folder(tmp_path / "target", 0o755)
    link = tmp_path / "private"
    link.symlink_to(target)
    qualifier.secure_private_directory(link, create=True)
    assert _mode(target) == 0o755


@pytest.mark.usefixtures("account", "durable_mount")
def test_a_status_read_leaves_no_folder_behind(tmp_path: Path) -> None:
    tree, private = _group_tree(tmp_path)
    _port(tree, private).resolve()
    assert not private.exists()


@pytest.mark.usefixtures("account", "durable_mount")
def test_a_status_read_closes_a_group_writable_root_left_behind(tmp_path: Path) -> None:
    tree, private = _group_tree(tmp_path)
    _folder(private, 0o775)
    _port(tree, private).resolve()
    assert _mode(private) == 0o700


@pytest.mark.usefixtures("durable_mount")
def test_a_shared_group_tree_stays_refused_by_recovery(
    account: Callable[..., None], tmp_path: Path
) -> None:
    tree, private = _group_tree(tmp_path)
    _port(tree, private).resolve()
    account(members=(_NAME, "bob"))
    with pytest.raises(DurableStateError, match="^storage_unsafe$"):
        _port(tree, private).resolve()
    assert not private.exists()


@pytest.mark.usefixtures("account", "linux_pin")
def test_a_saved_media_selection_makes_the_private_root_closed(tmp_path: Path) -> None:
    service, roots = build(tmp_path)
    previous = os.umask(0o002)
    try:
        service.write_config(expected_revision=0, selection=MediaRuntimeSelection.AUTO)
    finally:
        os.umask(previous)
    assert _mode(roots.root) == 0o700
    assert _mode(roots.root / "media-runtime") == 0o700


@pytest.mark.usefixtures("account", "linux_pin")
def test_a_saved_media_selection_is_written_below_a_group_writable_folder_left_behind(
    tmp_path: Path,
) -> None:
    service, roots = build(tmp_path)
    previous = os.umask(0o002)
    try:
        # What an earlier version left: both directories made with the account's mask.
        (roots.root / "media-runtime").mkdir(parents=True)
        service.write_config(expected_revision=0, selection=MediaRuntimeSelection.AUTO)
    finally:
        os.umask(previous)
    assert _mode(roots.root) == 0o700
    assert _mode(roots.root / "media-runtime") == 0o700


@pytest.mark.usefixtures("account", "linux_pin")
def test_a_located_media_pair_leaves_the_private_root_closed(tmp_path: Path) -> None:
    previous = os.umask(0o022)
    try:
        # The exec pin refuses a group-writable tool folder whatever the storage rule says.
        tools = make_pair(tmp_path / "tools")
        service, roots = build(tmp_path, path=str(tools))
        os.umask(0o002)
        assert service.resolve().state is ResolutionState.LOCATED
    finally:
        os.umask(previous)
    assert _mode(roots.root) == 0o700
