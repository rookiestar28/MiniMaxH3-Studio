"""Process-owned scratch sessions: a held lock, never a pid or a clock, proves who owns a lease.

A media lease (`create_output_lease`) is a directory `h3-media-<random>` that holds one `artifact*`
file. It records no owner, so the lease of a process that was killed stayed for good. This module
gives every process one session directory, `h3-session-<32 hex>`, below each scratch root it uses.
The directory holds a marker file whose first byte this process keeps locked for its whole life, and
the adapter and the derivative generator create their leases inside it.

The operating system drops that lock when the process dies. The next process that finds the lock
free therefore knows the owner is gone, and removes the session with the leases inside. A live
process keeps its lock, so its files are never touched, even when two ComfyUI processes share one
user directory.

Every failure here is soft. A sweep that fails never blocks activation, and a session that cannot be
created sends the caller back to the plain scratch root it had before.
"""

from __future__ import annotations

import atexit
import logging
import os
import re
import stat
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from ..core.canonical import canonical_bytes
from ..core.safe_paths import UnsafePathError, _native_io_path, ensure_directory
from .posix_filesystem_qualifier import secure_private_directory

SESSION_PREFIX = "h3-session-"
MARKER_NAME = "owner.json"
# Private on purpose: the contract inventory registers every public `*_SCHEMA` constant as a wire
# contract, and this marker has no reader outside this module. Making it public would add a
# contract entry and stale the packaged inventory (the render store keeps its marker private too).
_MARKER_SCHEMA = "h3.context.media_scratch_session.v1"
# The root bound is the render store's own, so one root never outgrows the other reader of it.
MAX_ROOT_ENTRIES = 4096
MAX_SESSIONS_PER_SWEEP = 128
MAX_LEASES_PER_SESSION = 1024
_MARKER_LIMIT = 1024
_LOCK_ATTEMPTS = 50
_LOCK_PAUSE_SECONDS = 0.01
_SESSION = re.compile(r"h3-session-[0-9a-f]{32}\Z")
# `tempfile.mkdtemp` draws lowercase letters, digits and underscore after the prefix.
_LEASE = re.compile(r"h3-media-[a-z0-9_]{1,32}\Z")
_ARTIFACT = re.compile(r"artifact(?:\.[A-Za-z0-9][A-Za-z0-9._-]{0,31})?\Z")

_LOGGER = logging.getLogger(__name__)
_BINARY = getattr(os, "O_BINARY", 0)
_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)


@dataclass(frozen=True, slots=True)
class SweepReport:
    """Counts and one closed word. It names no path, file or user directory."""

    removed_sessions: int = 0
    removed_leases: int = 0
    kept_sessions: int = 0
    live_sessions: int = 0
    note: str | None = None


@dataclass(slots=True)
class _OwnedSession:
    path: Path
    identity: tuple[int, int]
    marker_identity: tuple[int, int]
    descriptor: int


_REGISTRY_LOCK = threading.Lock()
_ACTIVE: dict[str, _OwnedSession] = {}
_OWN_NAMES: set[str] = set()
_EXIT_HOOK = False


def _native(path: Path) -> Path:
    return _native_io_path(path)


def _identity(metadata: os.stat_result) -> tuple[int, int]:
    return metadata.st_dev, metadata.st_ino


def _indirect(metadata: os.stat_result) -> bool:
    attributes = getattr(metadata, "st_file_attributes", 0)
    return stat.S_ISLNK(metadata.st_mode) or bool(attributes & _REPARSE)


def _lstat_or_none(path: Path) -> os.stat_result | None:
    try:
        return _native(path).lstat()
    except FileNotFoundError:
        return None


def _names(directory: Path, maximum: int) -> tuple[str, ...] | None:
    """The entry names, or None when there are more than `maximum`."""

    names: list[str] = []
    with os.scandir(_native(directory)) as entries:
        for entry in entries:
            if len(names) >= maximum:
                return None
            names.append(entry.name)
    return tuple(names)


def _try_lock(descriptor: int) -> None:
    """Take the one-byte lock without waiting.

    A live holder raises `BlockingIOError` (flock) or `PermissionError` (msvcrt). Both mean the
    owner is alive, and the caller must then touch nothing of that session.
    """

    if sys.platform == "win32":
        import msvcrt

        os.lseek(descriptor, 0, os.SEEK_SET)
        msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _lock_with_retry(descriptor: int) -> None:
    # A sweeper that lists this brand-new session may hold the lock for a moment while it reads
    # an empty marker and gives up. Wait it out instead of failing the session.
    for attempt in range(_LOCK_ATTEMPTS):
        try:
            _try_lock(descriptor)
            return
        except (BlockingIOError, PermissionError):
            if attempt + 1 == _LOCK_ATTEMPTS:
                raise
            time.sleep(_LOCK_PAUSE_SECONDS)


def _marker_bytes(name: str) -> bytes:
    return canonical_bytes({"schema": _MARKER_SCHEMA, "session": name})


def _create_session(root: Path) -> _OwnedSession:
    """Create `h3-session-<hex>` below `root`, lock its marker and verify both.

    CRITICAL: the session name is random per process and is never adopted or reused, and the
    marker descriptor is non-inheritable (Python opens it so). A child process that inherited it
    would keep the lock after this process died, and every later sweep would then skip a dead
    session for as long as the child lives. The order is also deliberate: the marker is created
    empty and locked before its content is written, so a sweeper that sees the session either finds
    the lock held or reads an empty marker, and an empty marker is never a reason to delete.
    """

    name = SESSION_PREFIX + uuid.uuid4().hex
    session = root / name
    marker = session / MARKER_NAME
    payload = _marker_bytes(name)
    _native(session).mkdir(mode=0o700)
    descriptor = -1
    created_marker = False
    try:
        directory = _native(session).lstat()
        if not stat.S_ISDIR(directory.st_mode) or _indirect(directory):
            raise OSError("scratch session is not a plain directory")
        descriptor = os.open(
            _native(marker),
            os.O_RDWR | os.O_CREAT | os.O_EXCL | _BINARY | _NOFOLLOW,
            0o600,
        )
        created_marker = True
        if os.get_inheritable(descriptor):
            raise OSError("scratch session marker is inheritable")
        _lock_with_retry(descriptor)
        os.lseek(descriptor, 0, os.SEEK_SET)
        if os.write(descriptor, payload) != len(payload):
            raise OSError("scratch session marker was not written")
        opened = os.fstat(descriptor)
        named = _native(marker).lstat()
        current = _native(session).lstat()
        if (
            not stat.S_ISREG(named.st_mode)
            or _indirect(named)
            or named.st_nlink != 1
            or _identity(named) != _identity(opened)
            or _identity(current) != _identity(directory)
        ):
            raise OSError("scratch session changed while it was created")
    except BaseException:
        if descriptor >= 0:
            os.close(descriptor)
        # Only what this call just made: a marker it created, then its own empty directory.
        try:
            if created_marker:
                _native(marker).unlink()
            _native(session).rmdir()
        except OSError:
            pass
        raise
    return _OwnedSession(
        path=session,
        identity=_identity(directory),
        marker_identity=_identity(opened),
        descriptor=descriptor,
    )


def _remove_lease(lease: Path) -> bool | None:
    """True when removed, None when already gone, False when it stays.

    CRITICAL: exactly a lease or nothing. A lease is a real directory named like `mkdtemp` makes
    it, and it holds nothing, or one regular file named `artifact` or `artifact.<extension>` with
    one link. Anything else stays, and the session stays with it. The tempting widening is to
    delete the whole session directory recursively; that would also delete whatever a link,
    a junction or a stray file in it points at or holds, and the lease owner is only presumed
    dead, never the owner of unknown files.
    """

    metadata = _lstat_or_none(lease)
    if metadata is None:
        return None
    if not stat.S_ISDIR(metadata.st_mode) or _indirect(metadata):
        return False
    children = _names(lease, 2)
    if children is None:
        return False
    try:
        if len(children) == 1:
            artifact = lease / children[0]
            if _ARTIFACT.fullmatch(children[0]) is None:
                return False
            entry = _lstat_or_none(artifact)
            if entry is None:
                return False
            if not stat.S_ISREG(entry.st_mode) or _indirect(entry) or entry.st_nlink != 1:
                return False
            _native(artifact).unlink()
        elif children:
            return False
        again = _lstat_or_none(lease)
        if again is None:
            return None
        if _identity(again) != _identity(metadata):
            return False
        _native(lease).rmdir()
    except FileNotFoundError:
        return None
    except OSError:
        # A child that still holds the file open (Windows) or a permission change: keep it and
        # try again at the next start.
        return False
    return True


def _remove_leases(session: Path, identity: tuple[int, int]) -> tuple[int, bool]:
    """Remove every lease of one locked session; the flag says nothing but the marker is left."""

    current = _lstat_or_none(session)
    if current is None or _identity(current) != identity:
        return 0, False
    names = _names(session, MAX_LEASES_PER_SESSION + 1)
    if names is None:
        return 0, False
    removed = 0
    complete = True
    for name in sorted(names):
        if name == MARKER_NAME:
            continue
        if _LEASE.fullmatch(name) is None:
            complete = False
            continue
        result = _remove_lease(session / name)
        if result is True:
            removed += 1
        elif result is False:
            complete = False
    return removed, complete


def _sweep_session(root: Path, name: str) -> tuple[str, int]:
    """One candidate session: ('live' | 'removed' | 'kept' | 'gone', leases removed).

    CRITICAL: a session is touched only while this sweeper holds its marker lock, and that lock is
    the only proof of a dead owner. Never replace it with a pid, a start time, a clock or a file
    age: a reused pid or a long-lived process would then look dead, and a live process's converted
    reference copy would be deleted in the middle of a render.
    """

    session = root / name
    directory = _lstat_or_none(session)
    if directory is None:
        return "gone", 0
    if not stat.S_ISDIR(directory.st_mode) or _indirect(directory):
        return "kept", 0
    marker = session / MARKER_NAME
    before = _lstat_or_none(marker)
    if (
        before is None
        or not stat.S_ISREG(before.st_mode)
        or _indirect(before)
        or before.st_nlink != 1
        or before.st_size > _MARKER_LIMIT
    ):
        return "kept", 0
    try:
        descriptor = os.open(_native(marker), os.O_RDWR | _BINARY | _NOFOLLOW)
    except OSError:
        return "kept", 0
    closed = False
    try:
        opened = os.fstat(descriptor)
        if _identity(opened) != _identity(before) or opened.st_nlink != 1:
            return "kept", 0
        try:
            _try_lock(descriptor)
        except (BlockingIOError, PermissionError):
            return "live", 0
        # The lock is ours, so the owner is gone. Read the marker through this descriptor: on
        # Windows a second open of a byte-locked file cannot read it.
        os.lseek(descriptor, 0, os.SEEK_SET)
        if os.read(descriptor, _MARKER_LIMIT + 1) != _marker_bytes(name):
            return "kept", 0
        removed, complete = _remove_leases(session, _identity(directory))
        if not complete:
            return "kept", removed
        if sys.platform == "win32":
            # Windows cannot delete a file that this process still has open.
            os.close(descriptor)
            closed = True
        left = _lstat_or_none(marker)
        if left is None or _identity(left) != _identity(before):
            return "kept", removed
        _native(marker).unlink()
        current = _lstat_or_none(session)
        if current is None or _identity(current) != _identity(directory):
            return "kept", removed
        _native(session).rmdir()
        return "removed", removed
    finally:
        if not closed:
            os.close(descriptor)


def sweep_dead_sessions(root: Path, *, skip: frozenset[str] = frozenset()) -> SweepReport:
    """Remove the sessions of processes that no longer run. Never raises for a disk problem."""

    removed_sessions = removed_leases = kept = live = 0
    try:
        names = _names(root, MAX_ROOT_ENTRIES)
        if names is None:
            return SweepReport(note="scratch_root_too_large")
        candidates = sorted(
            name for name in names if _SESSION.fullmatch(name) is not None and name not in skip
        )[:MAX_SESSIONS_PER_SWEEP]
        for name in candidates:
            try:
                outcome, leases = _sweep_session(root, name)
            except (OSError, UnsafePathError, ValueError):
                outcome, leases = "kept", 0
            removed_leases += leases
            if outcome == "removed":
                removed_sessions += 1
            elif outcome == "live":
                live += 1
            elif outcome == "kept":
                kept += 1
    except (OSError, UnsafePathError, ValueError):
        return SweepReport(
            removed_sessions=removed_sessions,
            removed_leases=removed_leases,
            kept_sessions=kept,
            live_sessions=live,
            note="sweep_failed",
        )
    return SweepReport(removed_sessions, removed_leases, kept, live)


def _log_sweep(report: SweepReport) -> None:
    if not (report.removed_sessions or report.kept_sessions or report.note):
        return
    _LOGGER.info(
        "media scratch sweep: removed_sessions=%d removed_leases=%d kept_sessions=%d "
        "live_sessions=%d note=%s",
        report.removed_sessions,
        report.removed_leases,
        report.kept_sessions,
        report.live_sessions,
        report.note or "none",
    )


def process_session_root(scratch_root: Path) -> Path:
    """The directory this process must use for every root-level lease under `scratch_root`.

    The first call for a root sweeps the dead sessions of earlier processes, then creates this
    process's session. Later calls return the same directory, so a second activation never opens a
    second session and never tries to lock its own. When no session can be created the plain
    `scratch_root` comes back and the media runtime works as it did before.
    """

    global _EXIT_HOOK
    key = os.path.normcase(str(scratch_root))
    with _REGISTRY_LOCK:
        existing = _ACTIVE.get(key)
        if existing is not None:
            return existing.path
        try:
            root = ensure_directory(scratch_root)
        except (OSError, UnsafePathError, ValueError):
            _LOGGER.warning("media scratch session unavailable: note=session_unavailable")
            return scratch_root
        # CRITICAL: the render output store and the output preview lease this shared root itself,
        # not a session below it, and a lease refuses any group write. Without this line an account
        # with its own group and mask 0002 gets the root at 0775, and render and preview report
        # as unavailable. Only the write bits go: the root may be a folder the user chose.
        secure_private_directory(root, create=False, keep_reading=True)
        try:
            _log_sweep(sweep_dead_sessions(root, skip=frozenset(_OWN_NAMES)))
        except Exception:  # noqa: BLE001 - a cleanup defect must never stop media from starting
            _LOGGER.warning("media scratch sweep failed: note=sweep_failed")
        try:
            session = _create_session(root)
        except (OSError, UnsafePathError, ValueError):
            _LOGGER.warning("media scratch session unavailable: note=session_unavailable")
            return scratch_root
        _ACTIVE[key] = session
        _OWN_NAMES.add(session.path.name)
        if not _EXIT_HOOK:
            atexit.register(close_process_sessions)
            _EXIT_HOOK = True
        return session.path


def close_process_sessions() -> None:
    """Best effort at a normal exit: remove this process's sessions that hold nothing.

    Correctness never depends on it: the next start's sweep removes whatever is left. A session
    that still holds a lease keeps its lock until the process ends, so it cannot look dead while
    this process still runs.
    """

    with _REGISTRY_LOCK:
        for key, session in tuple(_ACTIVE.items()):
            released = False
            try:
                names = _names(session.path, 2)
                if names != (MARKER_NAME,):
                    continue
                marker = session.path / MARKER_NAME
                named = _lstat_or_none(marker)
                if named is None or _identity(named) != session.marker_identity:
                    continue
                if sys.platform == "win32":
                    os.close(session.descriptor)
                    released = True
                _native(marker).unlink()
                if sys.platform != "win32":
                    os.close(session.descriptor)
                    released = True
                _native(session.path).rmdir()
            except OSError:
                pass
            # IMPORTANT: a registered session must always hold its lock. Once the descriptor is
            # closed the lock is gone, so the entry goes with it even when a later step failed;
            # keeping it would hand a now-unlocked session to the next caller, and another
            # process's sweep could delete a live lease inside it.
            if released:
                del _ACTIVE[key]
