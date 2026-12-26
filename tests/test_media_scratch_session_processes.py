"""Two real processes share one scratch root: the live one keeps its files, the dead one loses them.

The helper child opens a real session through the module and makes a real lease through
`create_output_lease`, so these cases prove the lock itself and not a stand-in for it.
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import pytest

from comfyui_h3_context.adapters.media_scratch_session import (
    MARKER_NAME,
    SweepReport,
    close_process_sessions,
    process_session_root,
    sweep_dead_sessions,
)
from comfyui_h3_context.adapters.media_subprocess import create_output_lease

CHILD = Path(__file__).with_name("media_scratch_session_child.py")
STARTUP_SECONDS = 60.0
RELEASE_SECONDS = 15.0


@dataclass(slots=True)
class Child:
    process: subprocess.Popen[str]
    session: str
    lease: str
    grandchild: int

    def stop(self) -> None:
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait(timeout=30)
        for stream in (self.process.stdin, self.process.stdout):
            if stream is not None and not stream.closed:
                stream.close()


def start_child(root: Path, *flags: str) -> Child:
    process = subprocess.Popen(
        [sys.executable, "-I", str(CHILD), str(root), *flags],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    # A stuck child must fail the test, not hang it: the watchdog kills it and readline returns "".
    watchdog = threading.Timer(STARTUP_SECONDS, process.kill)
    watchdog.start()
    try:
        assert process.stdout is not None
        line = process.stdout.readline().split()
    finally:
        watchdog.cancel()
    if len(line) != 3:
        process.kill()
        process.wait(timeout=30)
        pytest.fail("the helper child did not report a session")
    return Child(process, line[0], line[1], int(line[2]))


def sweep_until_removed(root: Path, *sessions: str) -> SweepReport:
    """Sweep until the named dead sessions are gone, and return the report that removed them.

    Windows drops a killed process's byte lock a few tens of milliseconds after the process is
    gone (measured here: about 50 ms), so a sweep right after the kill reads the lock as held and
    leaves the session for the next start. That is the safe direction. The poll is bounded; a lock
    that never drops (a leaked descriptor) fails the test.
    """

    deadline = time.monotonic() + RELEASE_SECONDS
    while True:
        report = sweep_dead_sessions(root)
        if all(not (root / name).exists() for name in sessions):
            return report
        if time.monotonic() > deadline:
            pytest.fail("a dead session was still locked after the bounded wait")
        time.sleep(0.05)


def stop_grandchild(pid: int) -> None:
    if pid <= 0:
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass


@pytest.fixture
def scratch(tmp_path: Path) -> Iterator[Path]:
    root = tmp_path.resolve() / "scratch"
    root.mkdir()
    yield root
    close_process_sessions()


def lease_file(root: Path, child: Child) -> Path:
    return root / child.session / child.lease / "artifact.mp4"


def test_a_live_process_keeps_every_file_while_another_sweeps(scratch: Path) -> None:
    child = start_child(scratch)
    try:
        artifact = lease_file(scratch, child)
        assert artifact.read_bytes() == b"child lease bytes"
        size = (scratch / child.session / MARKER_NAME).stat().st_size
        names = sorted(path.name for path in (scratch / child.session).iterdir())

        own = process_session_root(scratch)
        explicit = sweep_dead_sessions(scratch)
        again = sweep_dead_sessions(scratch, skip=frozenset({own.name}))

        # Without the skip this process's own session reads as live too: the child's and its own.
        assert explicit.live_sessions == 2 and explicit.removed_sessions == 0
        assert again.live_sessions == 1 and again.removed_sessions == 0
        assert artifact.read_bytes() == b"child lease bytes"
        assert (scratch / child.session / MARKER_NAME).stat().st_size == size
        assert sorted(path.name for path in (scratch / child.session).iterdir()) == names
        assert own.is_dir() and own != scratch / child.session
    finally:
        child.stop()


def test_a_killed_process_loses_its_session_at_the_next_start(scratch: Path) -> None:
    child = start_child(scratch)
    try:
        session = scratch / child.session
        assert lease_file(scratch, child).read_bytes() == b"child lease bytes"
        child.process.kill()
        child.process.wait(timeout=30)

        removed = sweep_until_removed(scratch, child.session)
        own = process_session_root(scratch)

        assert removed.removed_sessions == 1 and removed.removed_leases == 1
        assert not session.exists()
        assert own.is_dir()
        assert sorted(path.name for path in scratch.iterdir()) == [own.name]
        lease = create_output_lease(own, suffix=".mp4")
        lease.path.write_bytes(b"parent lease")
        report = sweep_dead_sessions(scratch)
        assert report.live_sessions == 1 and report.removed_sessions == 0
        assert lease.path.read_bytes() == b"parent lease"
        lease.release()
    finally:
        child.stop()


def test_only_the_dead_session_goes_when_a_live_one_shares_the_root(scratch: Path) -> None:
    survivor = start_child(scratch)
    victim = start_child(scratch)
    try:
        assert survivor.session != victim.session
        victim.process.kill()
        victim.process.wait(timeout=30)

        report = sweep_until_removed(scratch, victim.session)

        assert report.removed_sessions == 1 and report.live_sessions == 1
        assert not (scratch / victim.session).exists()
        assert lease_file(scratch, survivor).read_bytes() == b"child lease bytes"
    finally:
        victim.stop()
        survivor.stop()


def test_a_process_that_outlives_its_owner_does_not_keep_the_lock(scratch: Path) -> None:
    child = start_child(scratch, "--grandchild")
    try:
        assert child.grandchild > 0
        child.process.kill()
        child.process.wait(timeout=30)

        report = sweep_until_removed(scratch, child.session)

        # The grandchild still runs and was started with close_fds=False. The marker descriptor
        # is not inheritable, so it holds no lock and the dead owner's session goes.
        assert report.removed_sessions == 1 and report.live_sessions == 0
        assert not (scratch / child.session).exists()
    finally:
        stop_grandchild(child.grandchild)
        child.stop()
