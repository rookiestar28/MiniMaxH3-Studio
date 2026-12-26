"""Process-owned scratch sessions: a held lock is the only proof of a live owner.

Every case here runs in one process. The two-process cases (a live child keeps its files, a killed
child's files go) live in `test_media_scratch_session_processes.py`.
"""

from __future__ import annotations

import ast
import logging
import os
import re
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.adapters import media_scratch_session as session_module
from comfyui_h3_context.adapters.media_scratch_session import (
    MARKER_NAME,
    MAX_LEASES_PER_SESSION,
    MAX_ROOT_ENTRIES,
    MAX_SESSIONS_PER_SWEEP,
    SESSION_PREFIX,
    close_process_sessions,
    process_session_root,
    sweep_dead_sessions,
)
from comfyui_h3_context.adapters.media_subprocess import create_output_lease
from comfyui_h3_context.core.canonical import canonical_bytes


@pytest.fixture
def scratch(tmp_path: Path) -> Iterator[Path]:
    """A scratch root, plus a release of whatever sessions this process opened under it."""

    root = tmp_path.resolve() / "scratch"
    root.mkdir()
    yield root
    close_process_sessions()


def marker_bytes(name: str) -> bytes:
    # The schema text is spelled out so the test pins the marker bytes, not the module constant.
    return canonical_bytes({"schema": "h3.context.media_scratch_session.v1", "session": name})


def make_dead_session(
    root: Path, *, leases: int = 1, name: str | None = None, body: bytes = b"lease"
) -> Path:
    """A session whose owner is gone: an exact marker nobody locks, and real leases."""

    name = name or SESSION_PREFIX + uuid.uuid4().hex
    session = root / name
    session.mkdir(mode=0o700)
    (session / MARKER_NAME).write_bytes(marker_bytes(name))
    for index in range(leases):
        lease = create_output_lease(session, suffix=".mp4")
        lease.path.write_bytes(body + bytes([index % 256]))
    return session


def read_file(path: Path) -> bytes:
    """A file's bytes; a byte-locked live marker cannot be read by another handle on Windows."""

    try:
        return path.read_bytes()
    except PermissionError:
        return b"locked:" + str(path.stat().st_size).encode()


def read_own_marker(root: Path) -> bytes:
    """The marker of this process's own session, read through the descriptor that holds its lock."""

    held = session_module._ACTIVE[os.path.normcase(str(root))]
    os.lseek(held.descriptor, 0, os.SEEK_SET)
    return os.read(held.descriptor, 2048)


def snapshot(root: Path) -> dict[str, bytes | None]:
    """Every file's bytes and every directory, by relative name. Never follows a link."""

    result: dict[str, bytes | None] = {}
    for current, directories, files in os.walk(root, followlinks=False):
        base = Path(current)
        for name in directories:
            result[(base / name).relative_to(root).as_posix()] = None
        for name in files:
            result[(base / name).relative_to(root).as_posix()] = read_file(base / name)
    return result


def without(tree: dict[str, bytes | None], prefix: str) -> dict[str, bytes | None]:
    return {
        name: value
        for name, value in tree.items()
        if name != prefix and not name.startswith(prefix + "/")
    }


def link_directory(link: Path, target: Path) -> None:
    if os.name == "nt":
        import _winapi

        # A real junction needs no symlink privilege and is refused by the same guard.
        getattr(_winapi, "CreateJunction")(str(target), str(link))  # noqa: B009
    else:
        link.symlink_to(target, target_is_directory=True)


def unlink_directory_link(link: Path) -> None:
    if os.name == "nt":
        link.rmdir()
    else:
        link.unlink()


# -- R1: a dead owner's session and leases go --------------------------------------------------


def test_a_dead_session_goes_with_its_leases_and_marker(scratch: Path) -> None:
    dead = make_dead_session(scratch, leases=3)
    other = make_dead_session(scratch, leases=0)

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 2
    assert report.removed_leases == 3
    assert report.kept_sessions == 0 and report.live_sessions == 0 and report.note is None
    assert not dead.exists() and not other.exists()
    assert list(scratch.iterdir()) == []


def test_a_killed_conversions_converted_copy_and_progress_file_go_with_its_session(
    scratch: Path,
) -> None:
    # A reference-video conversion killed mid-run leaves two leases in its process session: the
    # converted copy and the FFmpeg progress file. The next start's sweep removes both.
    dead = make_dead_session(scratch, leases=0)
    converted = create_output_lease(dead, suffix=".mp4")
    converted.path.write_bytes(b"partial converted copy")
    progress = create_output_lease(dead, suffix=".progress")
    progress.path.write_bytes(b"out_time_us=1500000\nprogress=continue\n")

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 1
    assert report.removed_leases == 2
    assert report.kept_sessions == 0 and report.note is None
    assert not dead.exists()
    assert list(scratch.iterdir()) == []


def test_an_empty_lease_directory_is_a_lease_and_goes(scratch: Path) -> None:
    # A process killed between allocating a lease and starting FFmpeg leaves the bare directory.
    session = make_dead_session(scratch, leases=0)
    (session / "h3-media-abcd1234").mkdir()

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 1 and report.removed_leases == 1
    assert not session.exists()


# -- R3, R4 (G3): nothing outside a dead session is touched --------------------------------------


def test_decoys_at_the_scratch_root_survive_a_sweep(scratch: Path) -> None:
    legacy = scratch / "h3-media-abcd1234"
    legacy.mkdir()
    (legacy / "artifact.mp4").write_bytes(b"legacy lease")
    render = scratch / ("h3-render-" + "a" * 32)
    render.mkdir()
    (render / "owner.json").write_bytes(b"render owner")
    for name in ("m26-production-reconstruction", "authoring-derivatives"):
        (scratch / name).mkdir()
        (scratch / name / "keep.bin").write_bytes(name.encode())
    (scratch / "notes.txt").write_bytes(b"plain file")
    near_misses = (
        SESSION_PREFIX + "g" * 32,
        SESSION_PREFIX + "a" * 31,
        SESSION_PREFIX + "a" * 32 + ".bak",
        SESSION_PREFIX.upper() + "a" * 32,
    )
    for name in near_misses:
        (scratch / name).mkdir()
        (scratch / name / MARKER_NAME).write_bytes(marker_bytes(name))
        (scratch / name / "h3-media-aaaaaaaa").mkdir()
    a_file = scratch / (SESSION_PREFIX + "b" * 32)
    a_file.write_bytes(b"a file named like a session")
    dead = make_dead_session(scratch)
    expected = without(snapshot(scratch), dead.name)

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 1
    assert not dead.exists()
    assert snapshot(scratch) == expected


# -- R3, R4 (G4): hostile sessions are never followed or deleted --------------------------------


def test_a_session_without_a_marker_stays(scratch: Path) -> None:
    session = make_dead_session(scratch)
    (session / MARKER_NAME).unlink()
    before = snapshot(scratch)

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 0 and report.kept_sessions == 1
    assert snapshot(scratch) == before


@pytest.mark.parametrize(
    "content",
    [b"", b"{}", b"not json", b"x" * 2048, marker_bytes(SESSION_PREFIX + "0" * 32)],
    ids=["empty", "empty-object", "garbage", "oversize", "another-sessions-marker"],
)
def test_a_session_with_a_malformed_marker_stays(scratch: Path, content: bytes) -> None:
    session = make_dead_session(scratch)
    (session / MARKER_NAME).write_bytes(content)
    before = snapshot(scratch)

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 0 and report.kept_sessions == 1
    assert snapshot(scratch) == before


def test_a_marker_with_two_links_stays_and_its_other_name_is_untouched(
    scratch: Path, tmp_path: Path
) -> None:
    session = make_dead_session(scratch)
    marker = session / MARKER_NAME
    outside = tmp_path / "outside-marker.bin"
    outside.write_bytes(marker.read_bytes())
    marker.unlink()
    os.link(outside, marker)
    before = snapshot(scratch)

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 0
    assert snapshot(scratch) == before
    assert outside.read_bytes() == marker_bytes(session.name)


def test_a_marker_that_is_a_symbolic_link_is_never_followed(scratch: Path, tmp_path: Path) -> None:
    session = make_dead_session(scratch)
    marker = session / MARKER_NAME
    outside = tmp_path / "outside-marker.bin"
    outside.write_bytes(marker.read_bytes())
    marker.unlink()
    try:
        marker.symlink_to(outside)
    except (OSError, NotImplementedError):
        pytest.skip("symbolic links are not available to this account")
    lease = next(path for path in session.iterdir() if path.name.startswith("h3-media-"))
    lease_bytes = (lease / "artifact.mp4").read_bytes()

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 0
    assert outside.read_bytes() == marker_bytes(session.name)
    assert marker.is_symlink()
    assert (lease / "artifact.mp4").read_bytes() == lease_bytes


def test_a_session_entry_that_is_a_directory_link_is_never_followed(
    scratch: Path, tmp_path: Path
) -> None:
    # The target is itself a complete dead session, so following the link would delete it.
    target = make_dead_session(tmp_path.resolve(), leases=2)
    probe = target / "probe.bin"
    probe.write_bytes(b"probe")
    link = scratch / (SESSION_PREFIX + "c" * 32)
    link_directory(link, target)
    try:
        before = snapshot(target)

        report = sweep_dead_sessions(scratch)

        assert report.removed_sessions == 0
        assert snapshot(target) == before
        assert probe.read_bytes() == b"probe"
        assert link.exists() or os.path.lexists(link)
    finally:
        unlink_directory_link(link)


def test_a_lease_that_is_a_directory_link_is_never_followed(scratch: Path, tmp_path: Path) -> None:
    session = make_dead_session(scratch, leases=1)
    target = tmp_path.resolve() / "lease-target"
    target.mkdir()
    (target / "artifact.mp4").write_bytes(b"outside artifact")
    link = session / "h3-media-linked001"
    link_directory(link, target)
    try:
        report = sweep_dead_sessions(scratch)

        assert report.removed_sessions == 0 and report.kept_sessions == 1
        assert (target / "artifact.mp4").read_bytes() == b"outside artifact"
        assert os.path.lexists(link)
        assert (session / MARKER_NAME).read_bytes() == marker_bytes(session.name)
    finally:
        unlink_directory_link(link)


def test_a_lease_holding_anything_but_one_artifact_keeps_itself_and_the_session(
    scratch: Path,
) -> None:
    session = make_dead_session(scratch, leases=1)
    extra = session / "h3-media-extrafile"
    extra.mkdir()
    (extra / "artifact.mp4").write_bytes(b"one")
    (extra / "extra.txt").write_bytes(b"two")
    nested = session / "h3-media-nestedxx"
    nested.mkdir()
    (nested / "inner").mkdir()
    (nested / "inner" / "deep.bin").write_bytes(b"deep")
    wrong_name = session / "h3-media-wrongname"
    wrong_name.mkdir()
    (wrong_name / "output.mp4").write_bytes(b"three")
    stray = session / "stray.txt"
    stray.write_bytes(b"stray")
    expected = {
        "extrafile": snapshot(extra),
        "nestedxx": snapshot(nested),
        "wrongname": snapshot(wrong_name),
    }

    report = sweep_dead_sessions(scratch)

    # The one valid lease went; everything else stayed, and so did the session with its marker.
    assert report.removed_sessions == 0 and report.removed_leases == 1 and report.kept_sessions == 1
    assert snapshot(extra) == expected["extrafile"]
    assert snapshot(nested) == expected["nestedxx"]
    assert snapshot(wrong_name) == expected["wrongname"]
    assert stray.read_bytes() == b"stray"
    assert (session / MARKER_NAME).read_bytes() == marker_bytes(session.name)
    assert sorted(path.name for path in session.iterdir()) == sorted(
        [MARKER_NAME, "h3-media-extrafile", "h3-media-nestedxx", "h3-media-wrongname", "stray.txt"]
    )


@pytest.mark.parametrize(
    "name",
    [
        "precious",
        "h3-media-",
        "h3-media-UPPER",
        "h3-media-with-dash",
        "H3-media-abcd1234",
        "media-abcd1234",
    ],
)
def test_a_directory_that_is_not_named_like_a_lease_stays_even_when_it_looks_like_one(
    scratch: Path, name: str
) -> None:
    session = make_dead_session(scratch, leases=0)
    lookalike = session / name
    lookalike.mkdir()
    (lookalike / "artifact.mp4").write_bytes(b"not a lease")
    before = snapshot(scratch)

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 0 and report.removed_leases == 0 and report.kept_sessions == 1
    assert snapshot(scratch) == before


def test_a_lease_artifact_with_two_links_stays(scratch: Path, tmp_path: Path) -> None:
    session = make_dead_session(scratch, leases=1)
    lease = next(path for path in session.iterdir() if path.name.startswith("h3-media-"))
    outside = tmp_path / "outside-artifact.bin"
    os.link(lease / "artifact.mp4", outside)
    expected = outside.read_bytes()

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 0 and report.removed_leases == 0
    assert (lease / "artifact.mp4").read_bytes() == expected
    assert outside.read_bytes() == expected


# -- R3 (G5): the path audit -----------------------------------------------------------------------


def test_every_removal_lies_inside_a_dead_session(
    scratch: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (scratch / "h3-media-abcd1234").mkdir()
    (scratch / "h3-media-abcd1234" / "artifact.mp4").write_bytes(b"legacy")
    (scratch / "keep.txt").write_bytes(b"keep")
    make_dead_session(scratch, leases=2)
    make_dead_session(scratch, leases=1)
    seen: list[str] = []
    real_unlink, real_rmdir = os.unlink, os.rmdir
    real_path_unlink, real_path_rmdir = Path.unlink, Path.rmdir
    inside_path_call = False

    # IMPORTANT: the module removes through `Path.unlink` and `Path.rmdir`. Python 3.10 binds the
    # `os` functions into pathlib's accessor when pathlib is imported, so patching `os` alone sees
    # none of those calls there (the supported floor): the removal must also be recorded at the
    # `Path` level, and an `os` call made by `Path` itself (3.11 and later) must not count twice.
    def unlink(path: Any, *args: Any, **kwargs: Any) -> None:
        if not inside_path_call:
            seen.append(os.fspath(path))
        real_unlink(path, *args, **kwargs)

    def rmdir(path: Any, *args: Any, **kwargs: Any) -> None:
        if not inside_path_call:
            seen.append(os.fspath(path))
        real_rmdir(path, *args, **kwargs)

    def path_unlink(self: Path, *args: Any, **kwargs: Any) -> None:
        nonlocal inside_path_call
        seen.append(os.fspath(self))
        inside_path_call = True
        try:
            real_path_unlink(self, *args, **kwargs)
        finally:
            inside_path_call = False

    def path_rmdir(self: Path, *args: Any, **kwargs: Any) -> None:
        nonlocal inside_path_call
        seen.append(os.fspath(self))
        inside_path_call = True
        try:
            real_path_rmdir(self, *args, **kwargs)
        finally:
            inside_path_call = False

    monkeypatch.setattr(os, "unlink", unlink)
    monkeypatch.setattr(os, "remove", unlink)
    monkeypatch.setattr(os, "rmdir", rmdir)
    monkeypatch.setattr(Path, "unlink", path_unlink)
    monkeypatch.setattr(Path, "rmdir", path_rmdir)

    report = sweep_dead_sessions(scratch)

    monkeypatch.undo()
    assert report.removed_sessions == 2
    allowed = re.compile(
        r"h3-session-[0-9a-f]{32}"
        r"(?:/owner\.json|/h3-media-[a-z0-9_]{1,32}(?:/artifact(?:\.[a-z0-9]+)?)?)?\Z"
    )
    base = os.path.normcase(str(scratch))
    # First session: two leases (file and directory each), then marker and directory. Second:
    # one lease, then marker and directory.
    assert len(seen) == (2 * 2 + 2) + (1 * 2 + 2)
    for path in seen:
        text = os.path.normcase(path)
        if text.startswith("\\\\?\\"):
            text = text[4:]
        relative = os.path.relpath(text, base).replace("\\", "/")
        assert allowed.fullmatch(relative), "a removal left the dead session"
    assert (scratch / "h3-media-abcd1234" / "artifact.mp4").read_bytes() == b"legacy"
    assert (scratch / "keep.txt").read_bytes() == b"keep"


# -- R2 (G6): no pid, clock or age is read --


def test_the_module_reads_no_pid_clock_or_file_age() -> None:
    source = Path(session_module.__file__).read_text(encoding="utf-8")
    tree = ast.parse(source)
    banned_calls = {
        ("os", "getpid"),
        ("os", "getppid"),
        ("time", "time"),
        ("time", "time_ns"),
        ("time", "monotonic"),
        ("time", "monotonic_ns"),
        ("time", "perf_counter"),
    }
    banned_attributes = {
        "st_mtime",
        "st_ctime",
        "st_atime",
        "st_mtime_ns",
        "st_ctime_ns",
        "st_atime_ns",
        "st_birthtime",
    }
    banned_names = {"getpid", "getppid", "psutil"}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            assert all(alias.name.split(".")[0] != "psutil" for alias in node.names)
        if isinstance(node, ast.ImportFrom):
            assert (node.module or "").split(".")[0] != "psutil"
            assert all(alias.name not in banned_names for alias in node.names)
        if isinstance(node, ast.Attribute):
            assert node.attr not in banned_attributes
            if isinstance(node.value, ast.Name):
                assert (node.value.id, node.attr) not in banned_calls
        if isinstance(node, ast.Name):
            assert node.id not in banned_names


def test_the_audit_would_catch_a_pid_read() -> None:
    tree = ast.parse("import os\nvalue = os.getpid()\n")
    hits = [
        (node.value.id, node.attr)
        for node in ast.walk(tree)
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name)
    ]
    assert ("os", "getpid") in hits


# -- R2 (G7): the process opens one session per root and never locks its own --


def test_one_session_per_root_and_a_second_activation_reuses_it(scratch: Path) -> None:
    first = process_session_root(scratch)
    second = process_session_root(scratch)

    assert first == second
    assert first.parent == scratch
    assert re.fullmatch(r"h3-session-[0-9a-f]{32}", first.name)
    assert read_own_marker(scratch) == marker_bytes(first.name)
    assert sorted(path.name for path in scratch.iterdir()) == [first.name]


def test_a_sweep_that_skips_this_processs_own_session_never_tries_its_lock(
    scratch: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    own = process_session_root(scratch)
    lease = create_output_lease(own, suffix=".mp4")
    lease.path.write_bytes(b"live lease")
    dead = make_dead_session(scratch)
    tried: list[str] = []
    real_try_lock = session_module._try_lock
    names: dict[int, str] = {}
    real_open = os.open

    def recording_open(path: Any, *args: Any, **kwargs: Any) -> int:
        descriptor = real_open(path, *args, **kwargs)
        names[descriptor] = Path(os.fspath(path)).parent.name
        return descriptor

    def recording_try_lock(descriptor: int) -> None:
        tried.append(names.get(descriptor, "?"))
        real_try_lock(descriptor)

    monkeypatch.setattr(os, "open", recording_open)
    monkeypatch.setattr(session_module, "_try_lock", recording_try_lock)

    report = sweep_dead_sessions(scratch, skip=frozenset({own.name}))

    monkeypatch.undo()
    assert tried == [dead.name]
    assert report.removed_sessions == 1
    assert lease.path.read_bytes() == b"live lease"
    assert read_own_marker(scratch) == marker_bytes(own.name)
    lease.release()


def test_a_session_whose_lock_is_held_is_never_touched_even_without_the_skip(
    scratch: Path,
) -> None:
    own = process_session_root(scratch)
    lease = create_output_lease(own, suffix=".mp4")
    lease.path.write_bytes(b"held lease")
    before = snapshot(scratch)

    report = sweep_dead_sessions(scratch)

    assert report.live_sessions == 1 and report.removed_sessions == 0
    assert snapshot(scratch) == before
    lease.release()


def test_the_marker_descriptor_is_not_inheritable(scratch: Path) -> None:
    process_session_root(scratch)
    held = session_module._ACTIVE[os.path.normcase(str(scratch))]

    assert os.get_inheritable(held.descriptor) is False


def test_a_session_that_holds_nothing_removes_itself_at_close(scratch: Path) -> None:
    own = process_session_root(scratch)

    close_process_sessions()

    assert not own.exists()
    assert list(scratch.iterdir()) == []


def test_a_session_is_never_registered_without_its_lock_after_a_failed_close(
    scratch: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    own = process_session_root(scratch)
    key = os.path.normcase(str(scratch))
    real_unlink = Path.unlink

    def refuse(self: Path, *args: Any, **kwargs: Any) -> None:
        if self.name == MARKER_NAME:
            raise PermissionError("held by a scanner")
        real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", refuse)

    close_process_sessions()

    monkeypatch.undo()
    registered = key in session_module._ACTIVE
    report = sweep_dead_sessions(scratch)
    if registered:
        # Still ours: its lock is still held, so a sweep must find it live and leave it.
        assert report.live_sessions == 1 and report.removed_sessions == 0
        assert own.is_dir()
    else:
        # The lock was released, so nothing may hand this session out again.
        assert process_session_root(scratch) != own


def test_a_session_with_a_live_lease_keeps_its_lock_after_close(scratch: Path) -> None:
    own = process_session_root(scratch)
    lease = create_output_lease(own, suffix=".mp4")
    lease.path.write_bytes(b"still in use")

    close_process_sessions()
    report = sweep_dead_sessions(scratch)

    assert own.exists() and report.live_sessions == 1 and report.removed_sessions == 0
    assert lease.path.read_bytes() == b"still in use"
    lease.release()
    close_process_sessions()
    assert not own.exists()


# -- R1 (G9): the bounds --


def test_a_root_past_the_entry_bound_removes_nothing_and_activation_goes_on(scratch: Path) -> None:
    dead = make_dead_session(scratch)
    for index in range(MAX_ROOT_ENTRIES):
        (scratch / f"filler-{index}").write_bytes(b"")
    assert len(list(scratch.iterdir())) == MAX_ROOT_ENTRIES + 1

    report = sweep_dead_sessions(scratch)
    own = process_session_root(scratch)

    assert report.note == "scratch_root_too_large" and report.removed_sessions == 0
    assert (dead / MARKER_NAME).read_bytes() == marker_bytes(dead.name)
    assert own.parent == scratch and (own / MARKER_NAME).is_file()


def test_a_root_at_the_entry_bound_is_swept(scratch: Path) -> None:
    dead = make_dead_session(scratch)
    for index in range(MAX_ROOT_ENTRIES - 1):
        (scratch / f"filler-{index}").write_bytes(b"")
    assert len(list(scratch.iterdir())) == MAX_ROOT_ENTRIES

    report = sweep_dead_sessions(scratch)

    assert report.note is None and report.removed_sessions == 1
    assert not dead.exists()


def test_at_most_128_sessions_are_visited_per_sweep(scratch: Path) -> None:
    sessions = [make_dead_session(scratch, leases=1) for _ in range(MAX_SESSIONS_PER_SWEEP + 2)]

    first = sweep_dead_sessions(scratch)
    remaining = [path for path in sessions if path.exists()]

    assert first.removed_sessions == MAX_SESSIONS_PER_SWEEP
    assert len(remaining) == 2
    own = process_session_root(scratch)
    assert own.is_dir()
    assert [path for path in sessions if path.exists()] == []


def test_a_session_past_the_lease_bound_removes_nothing_and_stays(scratch: Path) -> None:
    session = make_dead_session(scratch, leases=0)
    for index in range(MAX_LEASES_PER_SESSION + 1):
        (session / f"h3-media-{index:08d}").mkdir()
    before = snapshot(scratch)

    report = sweep_dead_sessions(scratch)
    own = process_session_root(scratch)

    assert report.removed_sessions == 0 and report.removed_leases == 0
    assert without(snapshot(scratch), own.name) == before
    assert own.is_dir()


def test_a_session_at_the_lease_bound_is_swept(scratch: Path) -> None:
    session = make_dead_session(scratch, leases=0)
    for index in range(MAX_LEASES_PER_SESSION):
        (session / f"h3-media-{index:08d}").mkdir()

    report = sweep_dead_sessions(scratch)

    assert report.removed_sessions == 1 and report.removed_leases == MAX_LEASES_PER_SESSION
    assert not session.exists()


# -- R1 (G12, module half): failures never stop activation ----------------------------------------


def test_a_scratch_root_that_is_a_file_returns_the_plain_root_with_one_content_free_line(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    broken = tmp_path.resolve() / "scratch-is-a-file"
    broken.write_bytes(b"not a directory")
    caplog.set_level(logging.INFO, logger=session_module.__name__)

    result = process_session_root(broken)

    assert result == broken
    lines = [record.getMessage() for record in caplog.records]
    assert lines == ["media scratch session unavailable: note=session_unavailable"]
    assert str(tmp_path) not in "".join(lines)


def test_a_sweep_defect_never_stops_the_session_and_logs_one_content_free_line(
    scratch: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def broken(root: Path, *, skip: frozenset[str] = frozenset()) -> object:
        raise RuntimeError(str(root))

    monkeypatch.setattr(session_module, "sweep_dead_sessions", broken)
    caplog.set_level(logging.INFO, logger=session_module.__name__)

    own = process_session_root(scratch)

    assert own.parent == scratch and (own / MARKER_NAME).is_file()
    lines = [record.getMessage() for record in caplog.records]
    assert lines == ["media scratch sweep failed: note=sweep_failed"]
    assert str(scratch) not in "".join(lines)


def test_a_session_that_cannot_be_created_returns_the_plain_root(
    scratch: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def refuse(root: Path) -> object:
        raise PermissionError(str(root))

    monkeypatch.setattr(session_module, "_create_session", refuse)
    caplog.set_level(logging.INFO, logger=session_module.__name__)

    assert process_session_root(scratch) == scratch
    lines = [record.getMessage() for record in caplog.records]
    assert lines == ["media scratch session unavailable: note=session_unavailable"]
    assert list(scratch.iterdir()) == []


def test_sweep_log_lines_carry_counts_and_words_only(
    scratch: Path, caplog: pytest.LogCaptureFixture
) -> None:
    make_dead_session(scratch, leases=2)
    caplog.set_level(logging.INFO, logger=session_module.__name__)

    process_session_root(scratch)

    lines = [record.getMessage() for record in caplog.records]
    assert lines == [
        "media scratch sweep: removed_sessions=1 removed_leases=2 kept_sessions=0 "
        "live_sessions=0 note=none"
    ]


# -- R3 (G13): Windows path length --


def test_a_lease_path_inside_a_session_leaves_room_under_the_windows_limit() -> None:
    # The host scratch root, spelled as the resolver builds it.
    root = "A:\\comfyui\\user\\__h3_context\\media-runtime\\scratch"
    session = SESSION_PREFIX + "0" * 32
    lease = "h3-media-" + "a" * 8
    path = "\\".join((root, session, lease, "artifact.mp4"))

    assert len(root) == 50
    assert len(session) == 43
    assert len(path) == 50 + 1 + 43 + 1 + 17 + 1 + 12 == 125
    assert len(path) <= 240


def test_the_session_constants_match_the_names_they_are_matched_against() -> None:
    name = SESSION_PREFIX + uuid.uuid4().hex
    assert session_module._SESSION.fullmatch(name)
    assert session_module._LEASE.fullmatch("h3-media-" + "a1_" * 3)
    assert session_module._LEASE.fullmatch("h3-media-ABCDEFGH") is None
    assert session_module._SESSION.fullmatch(name + "x") is None
