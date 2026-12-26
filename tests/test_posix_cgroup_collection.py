"""Collection races must preserve cleanup and ownership on every cgroup I/O seam."""

from __future__ import annotations

import errno
import importlib
import json
import os
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest


@pytest.mark.parametrize(
    "site", ["memory.peak", "cpu.stat", "kill-open", "kill-write", "events-read"]
)
@pytest.mark.parametrize(
    "fault", [errno.ENODEV, errno.ENOENT, errno.EIO], ids=["enodev", "enoent", "eio"]
)
@pytest.mark.parametrize("state", ["gone", "replaced", "delayed", "populated"])
def test_collected_scope_errors_require_bounded_identity_proof(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, site: str, fault: int, state: str
) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(
        module, "probe_containment", lambda: module.ContainmentCapability("supervisor", "test")
    )
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    group = tmp_path / "owned-scope"
    retired = tmp_path / "retired-scope"
    group.mkdir()
    for name, data in {
        "memory.peak": "4096",
        "cpu.stat": "usage_usec 17\n",
        "cgroup.kill": "owned",
        "cgroup.events": "populated 1\n",
    }.items():
        (group / name).write_bytes(data.encode())
    admitted = group.stat()
    job._cgroup, job._cgroup_identity = group, (admitted.st_dev, admitted.st_ino)
    job._status = 10001
    job.process = SimpleNamespace(returncode=0, wait=lambda **kwargs: None)
    payload = json.dumps(
        dict(
            schema="posix-tool-job/2",
            reason="tool_exited",
            exit_code=0,
            cleanup_succeeded=True,
            limits_verified=False,
            usage=dict(cpu_seconds=0.1, max_rss_kib=1),
        )
    ).encode()
    clock = [0.0]
    status = [payload, b""]
    injected = False
    transitioned = False
    owned: dict[int, str] = {}
    fd_paths: dict[int, Path] = {}
    next_fd = [10002]
    directory_stat = [admitted]
    writes: list[tuple[int, int]] = []
    real_read_text = Path.read_text

    def transition() -> None:
        nonlocal transitioned
        if transitioned or state == "populated":
            return
        transitioned = True
        if state == "replaced":
            group.rename(retired)
            group.mkdir()
            (group / "cgroup.kill").write_bytes(b"foreign must stay untouched")
            (group / "cgroup.events").write_bytes(b"populated 1\n")
        else:
            for path in group.iterdir():
                path.unlink()
            group.rmdir()

    def inject(at: str) -> None:
        nonlocal injected
        if at != site or injected:
            return
        injected = True
        if state != "delayed":
            transition()
        raise OSError(fault, "injected kernfs I/O fault")

    class BoundaryOS:
        O_RDONLY = os.O_RDONLY
        O_WRONLY = os.O_WRONLY
        O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
        O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
        O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)

        def open(self, path: str | Path, flags: int, *, dir_fd: int | None = None) -> int:
            if dir_fd is None:
                assert path == group
                if not group.exists():
                    raise FileNotFoundError(errno.ENOENT, "collected directory")
                directory_stat[0] = group.stat()
                owned[10000] = "directory"
                return 10000
            assert dir_fd == 10000 and owned[dir_fd] == "directory"
            if path == "cgroup.kill":
                inject("kill-open")
            base = retired if retired.exists() and directory_stat[0] == admitted else group
            target = base / path
            if not target.exists():
                raise FileNotFoundError(errno.ENOENT, "collected control file")
            fd = next_fd[0]
            next_fd[0] += 1
            owned[fd] = str(path)
            fd_paths[fd] = target
            return fd

        def fstat(self, fd: int) -> os.stat_result:
            assert fd == 10000
            return directory_stat[0]

        def set_blocking(self, fd: int, value: bool) -> None:
            assert fd == 10001 and value is False

        def read(self, fd: int, size: int) -> bytes:
            if fd == 10001:
                return status.pop(0)
            assert owned[fd] == "cgroup.events"
            inject("events-read")
            return fd_paths[fd].read_bytes()[:size]

        def write(self, fd: int, data: bytes) -> int:
            assert owned[fd] == "cgroup.kill"
            inject("kill-write")
            writes.append((directory_stat[0].st_dev, directory_stat[0].st_ino))
            return fd_paths[fd].write_bytes(data)

        def close(self, fd: int) -> None:
            owned.pop(fd)
            fd_paths.pop(fd, None)

    def read_text(path: Path, *args: Any, **kwargs: Any) -> str:
        if path.parent == group and path.name in {"memory.peak", "cpu.stat"}:
            inject(path.name)
        return real_read_text(path, *args, **kwargs)

    def sleep(seconds: float) -> None:
        assert 0 < seconds <= 0.01
        clock[0] += 0.5
        if injected and state == "delayed":
            transition()
        assert clock[0] <= 6, "collection retry exceeded the existing bounded deadlines"

    @contextmanager
    def helper(name: str) -> Any:
        assert name == "systemctl"
        yield SimpleNamespace(validate=lambda: None, exec_path="synthetic-helper", fd=-1)

    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(module, "os", BoundaryOS())
    # These synthetic descriptors belong to the syscall boundary, including close.
    monkeypatch.setattr(
        module, "_close_descriptors", lambda fds: [module.os.close(fd) for fd in fds]
    )
    monkeypatch.setattr(module, "wait_ready", lambda *args, **kwargs: [10001])
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0], sleep=sleep))
    monkeypatch.setattr(module, "pin_system_helper", helper)
    monkeypatch.setattr(
        module.subprocess, "run", lambda *args, **kwargs: SimpleNamespace(returncode=1)
    )
    monkeypatch.setattr(Path, "read_text", read_text)
    try:
        result = job.wait(timeout=2)
        assert injected, "the requested actual I/O boundary was not reached"
        expected = fault in {errno.ENODEV, errno.ENOENT} and state in {"gone", "delayed"}
        assert result.cleanup_succeeded is expected
        assert result.exit_code == 0 and result.reason == "tool_exited"
        assert not owned, "teardown leaked a directory or control descriptor"
        if state == "replaced":
            assert (group / "cgroup.kill").read_bytes() == b"foreign must stay untouched"
            replacement = group.stat()
            assert (replacement.st_dev, replacement.st_ino) not in writes
        if state == "populated":
            assert (group / "cgroup.events").read_bytes() == b"populated 1\n"
    finally:
        # This isolated syscall-boundary test starts no process or real cgroup.
        job._status, job._cgroup, job.process = None, None, None


@pytest.mark.parametrize("route", ["write", "helper"])
def test_teardown_keeps_full_observation_budget_after_control(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str
) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(
        module, "probe_containment", lambda: module.ContainmentCapability("supervisor", "test")
    )
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    group = tmp_path / "owned-scope"
    group.mkdir()
    admitted = group.stat()
    job._cgroup, job._cgroup_identity = group, (admitted.st_dev, admitted.st_ino)
    clock = [0.0]
    reads: list[float] = []
    owned: set[int] = set()

    class BoundaryOS:
        O_RDONLY = os.O_RDONLY
        O_WRONLY = os.O_WRONLY
        O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
        O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
        O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)

        def open(self, path: str | Path, flags: int, *, dir_fd: int | None = None) -> int:
            if dir_fd is None:
                assert path == group
                descriptor = 10000
            else:
                assert dir_fd == 10000 and dir_fd in owned
                if path == "cgroup.kill":
                    if route == "helper":
                        raise FileNotFoundError(errno.ENOENT, "older kernel control fallback")
                    descriptor = 10001
                else:
                    assert path == "cgroup.events"
                    descriptor = 10002
            owned.add(descriptor)
            return descriptor

        def fstat(self, fd: int) -> os.stat_result:
            assert fd == 10000
            return admitted

        def write(self, fd: int, data: bytes) -> int:
            assert route == "write" and fd == 10001 and data == b"1\n"
            clock[0] = 1.99
            return len(data)

        def read(self, fd: int, size: int) -> bytes:
            assert fd == 10002
            reads.append(clock[0])
            return b"populated 1\n" if len(reads) == 1 else b"populated 0\n"

        def close(self, fd: int) -> None:
            owned.remove(fd)

    @contextmanager
    def helper(name: str) -> Any:
        assert name == "systemctl"
        yield SimpleNamespace(validate=lambda: None, exec_path="synthetic-helper", fd=-1)

    def run(*args: Any, **kwargs: Any) -> Any:
        assert route == "helper" and kwargs["timeout"] == 2
        clock[0] = 1.99
        return SimpleNamespace(returncode=0)

    def sleep(seconds: float) -> None:
        assert seconds == 0.01
        clock[0] += 0.25
        assert clock[0] < 4, "post-control observation was not bounded"

    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(module, "os", BoundaryOS())
    monkeypatch.setattr(
        module, "_close_descriptors", lambda fds: [module.os.close(fd) for fd in fds]
    )
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0], sleep=sleep))
    monkeypatch.setattr(module, "pin_system_helper", helper)
    monkeypatch.setattr(
        module,
        "subprocess",
        SimpleNamespace(
            run=run,
            DEVNULL=module.subprocess.DEVNULL,
            TimeoutExpired=module.subprocess.TimeoutExpired,
        ),
    )
    try:
        assert job._teardown_scope()
        assert reads == [1.99, 2.24]
        assert not owned, "teardown leaked a pinned descriptor"
    finally:
        job._cgroup = None
