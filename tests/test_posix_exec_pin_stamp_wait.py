"""A freshly changed executable is admitted only after its file-system stamp bucket has ended.

The pin's identity compare cannot see a same-size in-place write that carries the same mtime and
ctime as the file's last change. Admission therefore waits out that bucket, hashes again through
the same descriptor and compares three observations before it returns.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.adapters import posix_exec_pin as native

requires_linux = pytest.mark.skipif(
    sys.platform != "linux", reason="native Linux descriptor semantics"
)

_POLL_NS = round(native._STAMP_POLL_SECONDS * 1_000_000_000)


def fresh_tool(tmp_path: Path, name: str = "tool") -> tuple[Path, str]:
    path = tmp_path / name
    shutil.copyfile("/usr/bin/true", path)
    path.chmod(0o700)
    return path, hashlib.sha256(path.read_bytes()).hexdigest()


def rewrite_in_place(path: Path) -> None:
    """Change one byte without changing the size, as a same-user writer could."""
    if sys.platform != "linux":
        raise RuntimeError("native descriptor semantics")
    descriptor = os.open(path, os.O_RDWR)
    try:
        old = os.pread(descriptor, 1, 16)
        os.pwrite(descriptor, bytes([old[0] ^ 0xFF]), 16)
    finally:
        os.close(descriptor)


class Clock:
    """A fake coarse clock and its pause, so that no test sleeps."""

    def __init__(self, now_ns: int) -> None:
        self.now_ns = now_ns
        self.elapsed_ns = 0
        self.pauses: list[float] = []
        self.during_pause: Callable[[int], None] | None = None

    def coarse(self) -> int:
        return self.now_ns

    def monotonic(self) -> int:
        return self.elapsed_ns

    def pause(self, seconds: float) -> None:
        self.pauses.append(seconds)
        step = round(seconds * 1_000_000_000)
        self.now_ns += step
        self.elapsed_ns += step
        if self.during_pause is not None:
            self.during_pause(len(self.pauses))


def install(monkeypatch: pytest.MonkeyPatch, clock: Clock) -> None:
    monkeypatch.setattr(native, "_coarse_now_ns", clock.coarse)
    monkeypatch.setattr(native, "_monotonic_ns", clock.monotonic)
    monkeypatch.setattr(native, "_pause", clock.pause)


class CountingOS:
    """Counts the second read, which uses pread; every other call is the real one."""

    def __init__(self) -> None:
        self.preads = 0

    def __getattr__(self, name: str) -> Any:
        return getattr(os, name)

    def pread(self, fd: int, count: int, offset: int) -> bytes:
        if sys.platform != "linux":
            raise RuntimeError("native descriptor semantics")
        self.preads += 1
        return os.pread(fd, count, offset)


@requires_linux
def test_a_fresh_stamp_is_waited_out_and_read_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path, digest = fresh_tool(tmp_path)
    stamp = path.stat().st_ctime_ns
    clock = Clock(stamp)
    install(monkeypatch, clock)
    counting = CountingOS()
    monkeypatch.setattr(native, "os", counting)
    charged: list[int] = []
    pin = native._admit(path, digest, "fd_verified", charged.append)
    try:
        assert clock.pauses
        assert clock.now_ns >= stamp + native._stamp_granularity_ns(stamp)
        assert counting.preads > 0
        # The second read is an integrity re-read: the budget counts the admitted file once.
        assert sum(charged) == path.stat().st_size
        assert pin.mode == "fd_verified"
        assert pin.fingerprint == native._fingerprint(os.fstat(pin.source_fd))
    finally:
        pin.close()


@requires_linux
def test_the_bucket_test_is_taken_before_the_first_hash_not_after(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path, digest = fresh_tool(tmp_path)
    stamp = path.stat().st_ctime_ns
    clock = Clock(stamp)
    install(monkeypatch, clock)
    counting = CountingOS()
    monkeypatch.setattr(native, "os", counting)

    def leave_the_bucket_while_hashing(_size: int) -> None:
        clock.now_ns = stamp + 10_000_000_000

    pin = native._admit(path, digest, "fd_verified", leave_the_bucket_while_hashing)
    try:
        # The clock had passed the bucket by the end of the first hash, so nothing is waited for,
        # but the reading before the hash decided that this admission is racy and reads again.
        assert clock.pauses == []
        assert counting.preads > 0
    finally:
        pin.close()


@requires_linux
def test_a_change_inside_the_bucket_while_waiting_is_a_digest_mismatch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path, digest = fresh_tool(tmp_path)
    clock = Clock(path.stat().st_ctime_ns)
    install(monkeypatch, clock)

    def rewrite_during_the_first_pause(count: int) -> None:
        if count == 1:
            rewrite_in_place(path)

    clock.during_pause = rewrite_during_the_first_pause
    with pytest.raises(native.PosixPinError) as caught:
        native._admit(path, digest, "fd_verified", None)
    assert clock.pauses
    assert caught.value.reason == "digest_mismatch"


@requires_linux
def test_a_rewrite_after_admission_is_refused_whatever_its_distance_from_the_last_change(
    tmp_path: Path,
) -> None:
    # The real clock and the real stamps: before the wait existed, a rewrite that followed the
    # file's last change closely enough shared its stamp and the spawn-time check missed it.
    for attempt in range(20):
        path, digest = fresh_tool(tmp_path, f"tool-{attempt}")
        pin = native._admit(path, digest, "fd_verified", None)
        try:
            rewrite_in_place(path)
            with pytest.raises(native.PosixPinError) as caught:
                pin.validate_source()
            assert caught.value.reason == "identity_changed"
        finally:
            pin.close()


@pytest.mark.parametrize(
    ("stamp_ns", "granularity_ns"),
    [
        (1_700_000_001_000_000_000, 1_000_000_000),
        (1_700_000_000_000_000_000, 2_000_000_000),
        (1_700_000_000_120_000_000, 10_000_000),
        (1_700_000_000_123_456_000, 1_000),
        (1_700_000_000_123_456_789, 1),
    ],
)
def test_the_wait_ends_with_the_first_poll_past_the_bucket(
    monkeypatch: pytest.MonkeyPatch, stamp_ns: int, granularity_ns: int
) -> None:
    assert native._stamp_granularity_ns(stamp_ns) == granularity_ns
    clock = Clock(stamp_ns)
    install(monkeypatch, clock)
    native._wait_out_stamp_bucket(stamp_ns)
    assert stamp_ns + granularity_ns <= clock.now_ns < stamp_ns + granularity_ns + _POLL_NS


def test_a_stamp_in_the_future_fails_closed_inside_the_bound(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stamp_ns = 1_700_000_000_123_456_789
    clock = Clock(stamp_ns - 3_000_000_000)
    install(monkeypatch, clock)
    with pytest.raises(native.PosixPinError) as caught:
        native._wait_out_stamp_bucket(stamp_ns)
    assert caught.value.reason == "identity_unsettled"
    assert str(caught.value) == "adapter_capability_changed"
    assert clock.elapsed_ns <= 1 + native._STAMP_SETTLE_SLACK_NS + _POLL_NS


@requires_linux
def test_admission_with_a_future_stamp_is_refused_and_releases_every_descriptor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path, digest = fresh_tool(tmp_path)
    clock = Clock(path.stat().st_ctime_ns - 10_000_000_000)
    install(monkeypatch, clock)
    before = len(os.listdir("/proc/self/fd"))
    with pytest.raises(native.PosixPinError) as caught:
        native._admit(path, digest, "fd_verified", None)
    assert caught.value.reason == "identity_unsettled"
    assert len(os.listdir("/proc/self/fd")) == before


@requires_linux
def test_a_file_whose_bucket_has_ended_is_neither_delayed_nor_read_twice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path, digest = fresh_tool(tmp_path)
    clock = Clock(path.stat().st_ctime_ns + 10_000_000_000)
    install(monkeypatch, clock)
    counting = CountingOS()
    monkeypatch.setattr(native, "os", counting)
    pin = native._admit(path, digest, "fd_verified", None)
    try:
        assert clock.pauses == []
        assert counting.preads == 0
    finally:
        pin.close()


@requires_linux
def test_the_coarse_reading_is_quantized_like_the_stamps_it_is_compared_with() -> None:
    if sys.platform != "linux":
        pytest.skip("native coarse clock")
    reads: list[int] = []
    distinct: set[int] = set()
    deadline = time.monotonic() + 2.0
    while len(distinct) < 3 and time.monotonic() < deadline:
        coarse = native._coarse_now_ns()
        assert coarse <= time.clock_gettime_ns(time.CLOCK_REALTIME)
        reads.append(coarse)
        distinct.add(coarse)
    steps = sorted(distinct)
    assert len(steps) >= 2
    # A fine clock gives nearly one value per read; a coarse one gives a few over thousands.
    assert len(steps) * 10 < len(reads)
    assert min(b - a for a, b in zip(steps, steps[1:], strict=False)) >= 100_000


@requires_linux
def test_a_sealed_admission_is_waited_out_too(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    path, digest = fresh_tool(tmp_path)
    clock = Clock(path.stat().st_ctime_ns)
    install(monkeypatch, clock)

    def rewrite_during_the_first_pause(count: int) -> None:
        if count == 1:
            rewrite_in_place(path)

    clock.during_pause = rewrite_during_the_first_pause
    with pytest.raises(native.PosixPinError) as caught:
        native._admit(path, digest, "sealed_memfd", None)
    assert clock.pauses
    assert caught.value.reason == "digest_mismatch"


@requires_linux
def test_a_rewrite_after_sealed_admission_stops_the_source_descriptor_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # fallback_after_denied_exec executes the source descriptor under the fingerprint alone.
    monkeypatch.setattr(native, "_SEALED_EXEC_DISABLED", False)
    for attempt in range(20):
        path, digest = fresh_tool(tmp_path, f"sealed-{attempt}")
        pin = native._admit(path, digest, "sealed_memfd", None)
        try:
            assert pin.mode == "sealed_memfd"
            rewrite_in_place(path)
            with pytest.raises(native.PosixPinError) as caught:
                pin.fallback_after_denied_exec()
            assert caught.value.reason == "identity_changed"
        finally:
            pin.close()
    path, digest = fresh_tool(tmp_path, "sealed-control")
    control = native._admit(path, digest, "sealed_memfd", None)
    try:
        control.fallback_after_denied_exec()
        assert control.mode == "fd_verified"
        assert control.fallback_reason == "sealed_exec_denied"
    finally:
        control.close()
