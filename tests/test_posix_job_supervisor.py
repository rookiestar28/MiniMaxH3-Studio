"""Real Linux fork, lifeline, limits and descriptor ownership regressions."""

from __future__ import annotations

import errno
import hashlib
import importlib
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import IO, Any, Literal, cast

import pytest

from comfyui_h3_context.adapters.posix_containment import JobLimits, open_job, probe_containment
from comfyui_h3_context.adapters.posix_exec_pin import PosixPinnedExecutable, pin_posix_executable

# The tools here need only a search path. Never hand them the whole process environment: a job
# config admits 64 variables, and a developer shell can hold more.
_TOOL_ENVIRONMENT = {"PATH": "/usr/bin:/bin"}


def _context() -> dict[str, Any]:
    """The required job context. These rows are about ownership and teardown, so they pass what
    the tool used to receive by inheritance."""

    return dict(descriptors=(), environment=dict(_TOOL_ENVIRONMENT), cwd=os.getcwd())


pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="native Linux supervisor")
PosixTool = Callable[[Literal["echo", "true"], str | None], tuple[Path, str]]


class _ReleasedCloseError:
    """Inject a late error after the real kernel descriptor has been released and reused."""

    def __init__(self) -> None:
        self.target: int | None = None
        self.reused: int | None = None
        self.attempts: list[int] = []
        self.error = OSError(errno.EIO, "close reported an error after release")

    def __getattr__(self, name: str) -> Any:
        return getattr(os, name)

    def close(self, fd: int) -> None:
        self.attempts.append(fd)
        os.close(fd)
        if fd == self.target and self.reused is None:
            # CRITICAL: dynamic lookup keeps Linux-only APIs valid against Windows type stubs.
            replacement = os.open("/dev/null", os.O_RDONLY | getattr(os, "O_CLOEXEC"))  # noqa: B009
            if replacement != fd:
                os.dup2(replacement, fd, inheritable=False)
                os.close(replacement)
            self.reused = fd
            raise self.error

    def cleanup(self) -> None:
        if self.reused is not None:
            try:
                os.close(self.reused)
            except OSError:
                pass


def test_lifeline_close_error_never_retries_a_reused_descriptor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import comfyui_h3_context.adapters.posix_containment as containment

    reader, writer = os.pipe()
    release = _ReleasedCloseError()
    release.target = writer
    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    job._lifeline = writer
    monkeypatch.setattr(containment, "os", release)
    try:
        with pytest.raises(OSError) as caught:
            job.close_lifeline()
        assert caught.value is release.error
        job.close_lifeline()
        assert release.reused == writer
        os.fstat(writer)
        assert release.attempts.count(writer) == 1
        assert job._lifeline is None
    finally:
        job._lifeline = None
        os.close(reader)
        release.cleanup()


@pytest.mark.parametrize("identity_error", [False, True])
def test_rejected_child_close_error_never_retries_a_reused_pidfd(
    monkeypatch: pytest.MonkeyPatch, identity_error: bool
) -> None:
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    reader = os.open("/dev/null", os.O_RDONLY | getattr(os, "O_CLOEXEC"))  # noqa: B009
    identities = iter(((3131, 77), (9999, 77)))
    primary = OSError(errno.ESTALE, "child identity unavailable")

    def identity(_pid: int) -> tuple[int, int]:
        result = next(identities)
        if result[0] == 9999 and identity_error:
            raise primary
        return result

    class Admission(_ReleasedCloseError):
        def pidfd_open(self, pid: int) -> int:
            assert pid == 4242
            self.target = os.dup(reader)
            return self.target

    release = Admission()
    monkeypatch.setattr(supervisor, "os", release)
    monkeypatch.setattr(supervisor, "_identity", identity)
    try:
        with pytest.raises(OSError) as caught:
            supervisor._admit_child(4242, 3131)
        assert caught.value is (primary if identity_error else release.error)
        assert release.reused is not None
        os.fstat(release.reused)
        assert release.attempts.count(release.reused) == 1
    finally:
        os.close(reader)
        release.cleanup()


@pytest.mark.parametrize(
    "stage", ["config_reader", "life_reader", "status_writer", "config_writer"]
)
def test_spawn_close_error_reaps_owner_without_closing_reused_pipe_descriptor(
    posix_tool: PosixTool, monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    import comfyui_h3_context.adapters.posix_containment as containment

    path, digest = posix_tool("true", "tool")
    pair_index, endpoint = {
        "config_reader": (0, 0),
        "life_reader": (1, 0),
        "status_writer": (2, 1),
        "config_writer": (0, 1),
    }[stage]

    class Pipes(_ReleasedCloseError):
        def __init__(self) -> None:
            super().__init__()
            self.pairs: list[tuple[int, int]] = []

        def pipe2(self, flags: int) -> tuple[int, int]:
            pair = cast(tuple[int, int], getattr(os, "pipe2")(flags))  # noqa: B009
            self.pairs.append(pair)
            if len(self.pairs) == pair_index + 1:
                self.target = pair[endpoint]
            return pair

    release = Pipes()
    job = containment.PosixJob(JobLimits(wall_seconds=1), prefer="supervisor")
    monkeypatch.setattr(containment, "os", release)
    try:
        with pin_posix_executable(path, digest) as pin:
            with pytest.raises(OSError) as caught:
                job.spawn(pin, (str(path),), **_context())
        assert caught.value is release.error
        assert job.process is not None
        job.process.wait(timeout=3)
        job.close()
        assert release.reused is not None
        os.fstat(release.reused)
        assert release.attempts.count(release.reused) == 1
        assert job._lifeline is None and job._status is None and job._pidfd is None
        for pair in release.pairs:
            for fd in pair:
                if fd != release.reused:
                    with pytest.raises(OSError):
                        os.fstat(fd)
    finally:
        if job.process is not None and job.process.poll() is None:
            job.process.kill()
            job.process.wait(timeout=3)
        release.cleanup()


@pytest.mark.parametrize(
    "case",
    [
        "exited",
        "exact_process_limit",
        "process_limit",
        "deadline",
        "owner_closed",
        "owner_data",
        "before_fork_error",
        "after_fork_error",
        "cleanup_failed",
        "status_closed",
    ],
)
def test_supervisor_dispatch_reports_each_outcome_and_releases_real_protocol_descriptors(
    monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native protocol descriptor semantics")
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_job_supervisor as module

    config_r, config_w = os.pipe()
    life_r, life_w = os.pipe()
    status_r, status_w = os.pipe()
    executable = os.open("/usr/bin/true", os.O_RDONLY | os.O_CLOEXEC)
    acquired = [config_r, config_w, life_r, life_w, status_r, status_w, executable]
    owned_fds: list[int] = []
    observed = os.fstat(executable)
    config = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment=dict(_TOOL_ENVIRONMENT),
        cwd="/",
        argv=["/usr/bin/true"],
        limits=JobLimits(wall_seconds=7, max_processes=1).to_config(),
        execution=dict(
            mode="fd_verified",
            identity=[
                observed.st_dev,
                observed.st_ino,
                observed.st_size,
                observed.st_mtime_ns,
                observed.st_ctime_ns,
            ],
        ),
    )
    os.write(config_w, json.dumps(config).encode())
    os.close(config_w)
    acquired.remove(config_w)
    if case == "status_closed":
        os.close(status_r)
        acquired.remove(status_r)
    launched = False
    discoveries = reaps = cleanups = life_reads = 0
    postfork_clock_reads = 0
    payloads: list[dict[str, Any]] = []

    def closed(fd: int) -> None:
        with pytest.raises(OSError):
            os.fstat(fd)

    def fork() -> int:
        nonlocal launched
        launched = True
        if case == "owner_data":
            os.write(life_w, b"still alive")
            os.set_blocking(life_r, True)
        elif case == "owner_closed":
            os.close(life_w)
            acquired.remove(life_w)
        return 42  # Coordinator protocol double; no real PID or signal is used here.

    def prctl(option: int, value: int) -> None:
        assert option in (4, 38, 36)
        if case == "before_fork_error":
            raise OSError("hardening refused")

    def discover(owned: dict[tuple[int, int], Any]) -> None:
        nonlocal discoveries
        discoveries += 1
        assert discoveries < 4, "supervisor ignored all terminal conditions"
        if not owned:
            closed(config_r)
            closed(executable)
            for pid in range(42, 44 if case == "process_limit" else 43):
                fd = os.dup(life_r)
                owned_fds.append(fd)
                acquired.append(fd)
                owned[pid, 100] = SimpleNamespace(fd=fd, alive=lambda: True)
        if case == "after_fork_error":
            raise OSError("lineage temporarily unreadable")

    def reap(exits: dict[int, int], usage: dict[str, float]) -> bool:
        nonlocal reaps
        reaps += 1
        if case not in {"process_limit", "deadline", "owner_closed", "after_fork_error"} and (
            case != "owner_data" or reaps == 2
        ):
            exits[42] = 7
        return False

    def cleanup(
        owned: dict[tuple[int, int], Any], exits: dict[int, int], usage: dict[str, float]
    ) -> bool:
        nonlocal cleanups
        cleanups += 1
        assert cleanups == 1 and owned
        for fd in owned_fds:
            os.fstat(fd)
        exits[42] = 9
        return case != "cleanup_failed"

    class ProtocolOS:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def fork(self) -> int:
            return fork()

        def read(self, fd: int, count: int) -> bytes:
            nonlocal life_reads
            if launched and fd == life_r:
                life_reads += 1
                assert not os.get_blocking(fd)
            return os.read(fd, count)

        def write(self, fd: int, payload: bytes) -> int:
            assert fd == status_w and not os.get_blocking(fd)
            for descriptor in owned_fds:
                closed(descriptor)
            payloads.append(json.loads(payload))
            return os.write(fd, payload)

    monkeypatch.setattr(module, "os", ProtocolOS())
    monkeypatch.setattr(module, "_prctl", prctl)
    monkeypatch.setattr(module, "_discover", discover)
    monkeypatch.setattr(module, "_reap", reap)
    monkeypatch.setattr(module, "_cleanup", cleanup)

    def now() -> int:
        nonlocal postfork_clock_reads
        if launched:
            postfork_clock_reads += 1
        return 7 if case == "deadline" and postfork_clock_reads > 1 else 0

    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=now))
    try:
        result = module.supervise(config_r, life_r, status_w, executable)
        successful = case not in {"before_fork_error", "cleanup_failed"}
        assert result == (0 if successful else 1)
        assert len(payloads) == 1
        expected_reason = {
            "before_fork_error": "startup_failed",
            "process_limit": "process_limit",
            "deadline": "deadline",
            "owner_closed": "owner_closed",
        }.get(case, "tool_exited")
        assert payloads[0] == dict(
            schema="posix-tool-job/2",
            reason=expected_reason,
            exit_code=None if case in {"before_fork_error", "after_fork_error"} else 9,
            cleanup_succeeded=successful,
            limits_verified=False,
            usage=dict(cpu_seconds=0.0, max_rss_kib=0.0),
        )
        assert cleanups == (0 if case == "before_fork_error" else 1)
        if case == "owner_data":
            assert reaps == 2 and life_reads == 1
        if case == "status_closed":
            assert payloads[0]["cleanup_succeeded"] is True
    finally:
        for fd in acquired:
            try:
                os.close(fd)
            except OSError:
                pass


@pytest.mark.parametrize(
    "case", ["normal", "children_remain", "pidfd_alive", "inspection_failed", "deadline"]
)
def test_cleanup_requires_two_lineage_observations_and_both_empty_signals(
    monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    from types import SimpleNamespace

    if sys.platform != "linux":
        pytest.skip("native Linux signal constants")
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    events: list[str] = []
    alive = {11: True, 22: True}
    owned: dict[tuple[int, int], supervisor._OwnedProcess] = {}
    discovers = 0
    clock_reads = 0
    clock = [1.8 if case == "deadline" else 0.2]

    def now() -> float:
        nonlocal clock_reads
        clock_reads += 1
        assert clock_reads < 15, "cleanup did not enforce its finite deadline"
        return 0.0 if clock_reads == 1 else clock[0]

    def send(pid: int, sig: int) -> None:
        events.append(f"{pid}:{sig}")
        if sig == signal.SIGKILL and case != "pidfd_alive":
            alive[pid] = False

    def discover(current: dict[tuple[int, int], supervisor._OwnedProcess]) -> None:
        nonlocal discovers
        discovers += 1
        events.append("discover")
        if case == "inspection_failed" and discovers == 1:
            raise OSError("injected uninspectable lineage")
        pid = 11 if discovers == 1 else 22
        current[(pid, pid)] = cast(
            supervisor._OwnedProcess,
            SimpleNamespace(alive=lambda: alive[pid], send=lambda sig: send(pid, sig)),
        )

    def reap(exits: dict[int, int], usage: dict[str, float]) -> bool:
        events.append("reap")
        return case != "children_remain"

    def sleep(seconds: float) -> None:
        assert seconds > 0
        events.append("sleep")
        clock[0] += 2

    monkeypatch.setattr(supervisor, "time", SimpleNamespace(monotonic=now, sleep=sleep))
    monkeypatch.setattr(supervisor, "_discover", discover)
    monkeypatch.setattr(supervisor, "_reap", reap)
    assert supervisor._cleanup(owned, {}, {}) is (case == "normal")
    if case == "deadline":
        assert events == []
    elif case == "inspection_failed":
        assert events == ["discover", "reap"]
    else:
        expected = ["discover", "11:19", "discover", "11:9", "22:9", "reap"]
        if case != "normal":
            expected.append("sleep")
        assert events == expected


def test_scope_admission_refuses_unstarted_job_with_its_closed_error() -> None:
    import comfyui_h3_context.adapters.posix_containment as containment

    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    try:
        with pytest.raises(RuntimeError, match="^job_not_started$"):
            job._admit_scope()
    finally:
        job.close()


@pytest.mark.parametrize("missing", ["identity", "platform"])
def test_scope_teardown_refuses_missing_authority_before_control_io(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_containment as containment

    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    group = tmp_path / "unadmitted-scope"
    group.mkdir()
    (group / "cgroup.kill").write_bytes(b"untouched")
    job._cgroup = group
    if missing == "platform":
        observed = group.stat()
        job._cgroup_identity = observed.st_dev, observed.st_ino
        monkeypatch.setattr(containment, "sys", SimpleNamespace(platform="win32"))
    opened: list[object] = []

    class ObservedOS:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def open(self, *args: Any, **kwargs: Any) -> int:
            opened.append(args[0])
            return os.open(*args, **kwargs)

    monkeypatch.setattr(containment, "os", ObservedOS())
    assert job._teardown_scope() is False
    assert opened == []
    assert (group / "cgroup.kill").read_bytes() == b"untouched"


@pytest.mark.parametrize(
    "case",
    [
        "tree",
        "duplicate",
        "cycle",
        "tasks_gone",
        "children_gone",
        "child_gone",
        "parent_gone",
        "dead_parent",
    ],
)
def test_discovery_handles_proc_races_cycles_and_duplicate_owned_descriptors(
    monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    import errno
    from pathlib import PurePosixPath

    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    root, child, grandchild = os.getpid(), 900001, 900002
    reader, writer = os.pipe()
    if case == "dead_parent":
        os.write(writer, b"exited")
    owned: dict[tuple[int, int], supervisor._OwnedProcess] = {}
    if case == "dead_parent":
        owned[(child, 200)] = supervisor._OwnedProcess(child, 200, reader)
    allocated: list[int] = []
    closed: list[int] = []
    task_reads: list[int] = []
    identities = 0

    def identity(pid: int) -> tuple[int, int]:
        nonlocal identities
        if pid == root:
            identities += 1
            if case == "parent_gone" and identities >= 3:
                raise ProcessLookupError("parent vanished after admission")
        return (0, 100) if pid == root else (root, 200 if pid == child else 300)

    class ProcEntry:
        def __init__(self, name: str) -> None:
            self.name = PurePosixPath(name)

        def __truediv__(self, name: str) -> ProcEntry:
            return ProcEntry(str(self.name / name))

        def iterdir(self) -> Iterator[ProcEntry]:
            pid = int(self.name.parts[2])
            task_reads.append(pid)
            assert len(task_reads) < 8, "discovery revisited a process identity"
            if case == "tasks_gone":
                raise FileNotFoundError("task list disappeared")
            yield self / str(pid)

        def read_text(self, *, encoding: str) -> str:
            pid = int(self.name.parts[2])
            if case == "children_gone":
                raise FileNotFoundError("task exited during snapshot")
            values = (
                (
                    []
                    if case == "dead_parent"
                    else [root]
                    if case == "cycle"
                    else [child, child]
                    if case == "duplicate"
                    else [child]
                )
                if pid == root
                else [grandchild]
                if case == "tree" and pid == child
                else []
            )
            return " ".join(map(str, values)).encode("ascii").decode(encoding)

    def admit(pid: int, parent: int) -> supervisor._OwnedProcess | None:
        if case == "child_gone":
            return None
        assert parent in {root, child}
        fd = os.dup(reader)
        allocated.append(fd)
        return supervisor._OwnedProcess(
            pid, 100 if pid == root else 200 if pid == child else 300, fd
        )

    class Descriptors:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def close(self, fd: int) -> None:
            closed.append(fd)
            os.close(fd)

    monkeypatch.setattr(supervisor, "Path", ProcEntry)
    monkeypatch.setattr(supervisor, "os", Descriptors())
    monkeypatch.setattr(supervisor, "_identity", identity)
    monkeypatch.setattr(supervisor, "_admit_child", admit)
    try:
        supervisor._discover(owned)
        expected = (
            {child, grandchild}
            if case == "tree"
            else {child}
            if case in {"duplicate", "dead_parent"}
            else {root}
            if case == "cycle"
            else set()
        )
        assert {process.pid for process in owned.values()} == expected
        if case in {"duplicate", "parent_gone"}:
            assert len(closed) == 1
        else:
            assert closed == []
        if case in {"cycle", "dead_parent"}:
            assert task_reads == [root]
        for fd in closed:
            with pytest.raises(OSError) as caught:
                os.fstat(fd)
            assert caught.value.errno == errno.EBADF
    finally:
        for fd in {reader, writer, *allocated}:
            try:
                os.close(fd)
            except OSError as error:
                assert error.errno == errno.EBADF


def test_owned_pidfd_signal_tolerates_an_actual_child_exit_without_signalling_a_pid() -> None:
    if sys.platform != "linux":
        pytest.skip("native pidfd lifecycle")
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    process = subprocess.Popen(
        [sys.executable, "-I", "-S", "-B", "-c", "import sys;sys.stdin.buffer.read(1)"],
        stdin=subprocess.PIPE,
    )
    descriptor = os.pidfd_open(process.pid)
    try:
        owned = supervisor._OwnedProcess(
            process.pid, supervisor._identity(process.pid)[1], descriptor
        )
        process.communicate(b"x", timeout=3)
        assert process.returncode == 0
        assert owned.alive() is False
        owned.send(signal.SIGSTOP)
        owned.send(signal.SIGKILL)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=3)
        os.close(descriptor)


@pytest.mark.parametrize(
    "case",
    [
        "valid",
        "valid_other_execute",
        "valid_other_only",
        "writable",
        "not_executable",
        "multiple_links",
        "directory",
        "fifo",
        "foreign",
        "sealed_valid",
        "sealed_missing",
    ],
)
def test_tool_child_checks_actual_descriptor_metadata_before_entering_exec_seam(
    tmp_path: Path, case: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native descriptor and prctl boundary")
    import fcntl

    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    source = tmp_path / "metadata-tool"
    if case == "directory":
        source.mkdir(mode=0o700)
    elif case == "fifo":
        os.mkfifo(source, 0o500)
    else:
        shutil.copyfile("/usr/bin/true", source)
        source.chmod(
            0o777
            if case == "writable"
            else 0o400
            if case == "not_executable"
            else 0o501
            if case == "valid_other_execute"
            else 0o401
            if case == "valid_other_only"
            else 0o500
        )
    if case == "multiple_links":
        os.link(source, tmp_path / "other-link")
    if case == "foreign":
        if os.geteuid() == 0:
            pytest.skip("foreign root-owned descriptor requires a non-root runner")
        source = Path("/usr/bin/true")
    if case.startswith("sealed"):
        fd = os.memfd_create("owned-metadata-test", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
        os.write(fd, source.read_bytes())
        if case == "sealed_valid":
            fcntl.fcntl(
                fd,
                fcntl.F_ADD_SEALS,
                fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL,
            )
    else:
        fd = os.open(source, os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK)
    marker = tmp_path / "exec-boundary.json"
    observed = os.fstat(fd)
    config = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment=dict(_TOOL_ENVIRONMENT),
        cwd="/",
        argv=[str(source)],
        limits=JobLimits().to_config(),
        execution=dict(
            mode="sealed_memfd" if case.startswith("sealed") else "fd_verified",
            identity=[
                observed.st_dev,
                observed.st_ino,
                observed.st_size,
                observed.st_mtime_ns,
                observed.st_ctime_ns,
            ],
        ),
    )
    code = (
        "import json,os,runpy,sys\nfrom pathlib import Path\n"
        "entry=runpy.run_path(sys.argv[1])['_tool_child']\n"
        "def observed_exec(fd,argv,environment):\n"
        " for standard in (0,1,2): os.fstat(standard)\n"
        " try: os.fstat(3)\n"
        " except OSError: pass\n"
        " else: raise ValueError('unexpected inherited descriptor')\n"
        " Path(sys.argv[2]).write_text(json.dumps(dict(fd=fd,argv=argv)))\n"
        " os._exit(0)\n"
        "class NativeOS:\n"
        " def __getattr__(self,name): return getattr(os,name)\n"
        " def execve(self,fd,argv,environment): return observed_exec(fd,argv,environment)\n"
        "entry.__globals__['os']=NativeOS()\n"
        "import fcntl\n"
        "executable=fcntl.fcntl(int(sys.argv[3]),fcntl.F_DUPFD_CLOEXEC,32)\n"
        "assert executable==32\n"
        "os.close(int(sys.argv[3]))\n"
        "extra=os.open('/dev/null',os.O_RDONLY)\n"
        "os.dup2(extra,3)\n"
        "if extra!=3: os.close(extra)\n"
        "report=os.open('/dev/null',os.O_WRONLY)\n"
        "entry(executable,os.getppid(),json.loads(sys.argv[4]),report)\n"
    )
    process = None
    try:
        process = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-S",
                "-B",
                "-c",
                code,
                str(Path(supervisor.__file__).absolute()),
                str(marker),
                str(fd),
                json.dumps(config),
            ],
            pass_fds=(fd,),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        _, stderr = process.communicate(timeout=4)
        accepted = case in {"valid", "valid_other_execute", "valid_other_only", "sealed_valid"}
        assert process.returncode == (0 if accepted else 126), stderr.decode(errors="replace")
        assert marker.exists() is accepted
        if accepted:
            assert json.loads(marker.read_text()) == dict(fd="/proc/self/fd/32", argv=[str(source)])
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait(timeout=3)
        os.close(fd)


@pytest.mark.parametrize(
    "case", ["foreign", "moved", "gone_before", "gone_after", "abort", "error"]
)
def test_child_admission_rechecks_parent_and_closes_pidfd_on_every_failed_identity(
    monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    import errno
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    class CallerAbort(BaseException):
        pass

    calls = 0
    opened: list[int] = []
    reader, writer = os.pipe()

    def identity(pid: int) -> tuple[int, int]:
        nonlocal calls
        assert pid == 4242
        calls += 1
        if case == "gone_before" or calls == 2 and case == "gone_after":
            raise FileNotFoundError
        if calls == 2 and case == "abort":
            raise CallerAbort
        if calls == 2 and case == "error":
            raise OSError(errno.EIO, "identity unavailable")
        return (9999 if case == "foreign" or calls == 2 and case == "moved" else 3131, 77)

    def pidfd_open(pid: int) -> int:
        assert pid == 4242
        fd = os.dup(reader)
        opened.append(fd)
        return fd

    monkeypatch.setattr(supervisor, "_identity", identity)
    monkeypatch.setattr(supervisor, "os", SimpleNamespace(pidfd_open=pidfd_open, close=os.close))
    try:
        if case in {"abort", "error"}:
            with pytest.raises(CallerAbort if case == "abort" else OSError):
                supervisor._admit_child(4242, 3131)
        else:
            assert supervisor._admit_child(4242, 3131) is None
        assert len(opened) == (0 if case in {"foreign", "gone_before"} else 1)
        for fd in opened:
            with pytest.raises(OSError) as caught:
                os.fstat(fd)
            assert caught.value.errno == errno.EBADF
    finally:
        for fd in opened:
            try:
                os.close(fd)
            except OSError:
                pass
        os.close(reader)
        os.close(writer)


@pytest.mark.parametrize("state", ["new", "closed", "used"])
@pytest.mark.parametrize("arguments", ["empty", "list", "different"])
def test_job_spawn_refuses_invalid_argv_and_reuse_before_creating_a_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, state: str, arguments: str
) -> None:
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_containment as containment

    source, digest = _python(tmp_path)
    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    if state == "closed":
        job.close()
    elif state == "used":
        job.process = SimpleNamespace()  # type: ignore[assignment]

    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("invalid job reached process creation")

    monkeypatch.setattr(containment, "subprocess", SimpleNamespace(Popen=forbidden))
    argv = () if arguments == "empty" else [str(source)] if arguments == "list" else ("other",)
    with pin_posix_executable(source, digest) as pin:
        with pytest.raises(
            ValueError if state == "new" else RuntimeError,
            match="^job_executable_mismatch$" if state == "new" else "^job_already_used$",
        ):
            job.spawn(pin, argv, **_context())  # type: ignore[arg-type]


@pytest.mark.parametrize("missing", ["both", "process", "status"])
def test_wait_refuses_incomplete_start_before_status_io(missing: str) -> None:
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_containment as containment

    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    if missing == "status":
        job.process = SimpleNamespace()  # type: ignore[assignment]
    elif missing == "process":
        job._status = -1
    with pytest.raises(RuntimeError, match="^job_not_started$"):
        job.wait()


@pytest.mark.parametrize("size", [65536, 65537])
def test_spawn_enforces_exact_encoded_config_limit_before_process_creation(
    posix_tool: PosixTool, size: int
) -> None:
    source, digest = posix_tool("true", "encoded-limit-tool")
    with pin_posix_executable(source, digest) as pin:
        with open_job(JobLimits(wall_seconds=2), prefer="supervisor") as job:
            observed = os.fstat(pin.fd)
            argv = [str(source), *(["z" * 8000] * 8), ""]
            config = dict(
                schema="posix-tool-job/2",
                descriptors=[],
                environment=dict(_TOOL_ENVIRONMENT),
                cwd=os.getcwd(),
                argv=argv,
                limits=job.limits.to_config(),
                execution=dict(
                    mode=pin.mode,
                    identity=[
                        observed.st_dev,
                        observed.st_ino,
                        observed.st_size,
                        observed.st_mtime_ns,
                        observed.st_ctime_ns,
                    ],
                ),
            )
            overhead = len(
                json.dumps(config, allow_nan=False, separators=(",", ":")).encode("utf-8")
            )
            assert 0 < size - overhead <= 8192
            argv[-1] = "z" * (size - overhead)
            if size == 65537:
                with pytest.raises(ValueError, match="^job_config_too_large$"):
                    job.spawn(pin, tuple(argv), **_context())
                assert job.process is None
            else:
                job.spawn(pin, tuple(argv), **_context())
                stats = job.wait(timeout=4)
                assert stats.cleanup_succeeded is True and stats.exit_code == 0


@pytest.mark.parametrize("scope", [False, True])
def test_spawn_transport_orders_admission_and_transfers_only_owned_capabilities(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scope: bool
) -> None:
    if sys.platform != "linux":
        pytest.skip("native pipe ownership")
    from contextlib import contextmanager
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_containment as containment

    source, digest = _python(tmp_path)
    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    if scope:
        job.mode = "cgroup_scope"
    pairs: list[tuple[int, int]] = []
    child_readers: list[int] = []
    pidfds: list[int] = []
    events: list[str] = []
    launches: list[tuple[tuple[str, ...], dict[str, object]]] = []

    class NativeOS:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def pipe2(self, flags: int) -> tuple[int, int]:
            pair = os.pipe2(flags)
            pairs.append(pair)
            return pair

        def pidfd_open(self, pid: int) -> int:
            assert pid == 4242
            for descriptor in (pairs[0][0], pairs[1][0], pairs[2][1]):
                with pytest.raises(OSError):
                    os.fstat(descriptor)
            descriptor = os.dup(child_readers[0])
            pidfds.append(descriptor)
            return descriptor

    def popen(command: tuple[str, ...], **kwargs: object) -> SimpleNamespace:
        events.append("popen")
        launches.append((command, kwargs))
        child_readers.append(os.dup(pairs[0][0]))
        status = dict(
            schema="posix-tool-job/2",
            reason="tool_exited",
            exit_code=0,
            cleanup_succeeded=True,
            limits_verified=False,
            usage=dict(cpu_seconds=0, max_rss_kib=0),
        )
        os.write(pairs[2][1], json.dumps(status).encode())
        return SimpleNamespace(pid=4242, returncode=0, poll=lambda: 0, wait=lambda **kwargs: 0)

    helper_fd = os.open("/usr/bin/true", os.O_RDONLY | os.O_CLOEXEC)

    def validate_helper() -> None:
        os.fstat(helper_fd)
        events.append("helper")

    @contextmanager
    def helper(name: str) -> Iterator[SimpleNamespace]:
        assert name == "systemd-run"
        yield SimpleNamespace(
            fd=helper_fd, exec_path=f"/proc/self/fd/{helper_fd}", validate=validate_helper
        )

    monkeypatch.setattr(containment, "os", NativeOS())
    monkeypatch.setattr(containment, "subprocess", SimpleNamespace(Popen=popen))
    monkeypatch.setattr(containment, "pin_system_helper", helper)
    monkeypatch.setattr(job, "_admit_scope", lambda: events.append("admit"))
    write_config = containment._write_config

    def send_config(fd: int, payload: bytes) -> None:
        for descriptor in (pairs[0][0], pairs[1][0], pairs[2][1]):
            if descriptor != job._pidfd:
                with pytest.raises(OSError):
                    os.fstat(descriptor)
        assert job._pidfd is not None
        os.fstat(job._pidfd)
        assert job._lifeline == pairs[1][1] and job._status == pairs[2][0]
        events.append("write")
        write_config(fd, payload)

    monkeypatch.setattr(containment, "_write_config", send_config)
    try:
        with pin_posix_executable(source, digest) as pin:

            class ObservedPin:
                path, fd, mode = pin.path, pin.fd, pin.mode

                def validate(self) -> None:
                    pin.validate()
                    events.append("pin")

            job.spawn(
                cast(PosixPinnedExecutable, ObservedPin()),
                (str(source), "argument"),
                **_context(),
                stdin=0,
                stdout=1,
                stderr=2,
            )
            command, kwargs = launches[0]
            plain = (
                sys.executable,
                "-I",
                "-S",
                "-B",
                str(Path(containment.__file__).with_name("posix_job_supervisor.py").absolute()),
                str(pairs[0][0]),
                str(pairs[1][0]),
                str(pairs[2][1]),
                str(pin.fd),
            )
            prefix = (
                (
                    f"/proc/self/fd/{helper_fd}",
                    *containment.cgroup_prefix(job._unit, job.limits)[1:],
                )
                if scope
                else ()
            )
            assert command == (*prefix, *plain)
            transferred = (pairs[0][0], pairs[1][0], pairs[2][1], pin.fd)
            assert kwargs == dict(
                stdin=0,
                stdout=1,
                stderr=2,
                close_fds=True,
                start_new_session=True,
                pass_fds=(*transferred, helper_fd) if scope else transferred,
            )
            assert events == (
                ["pin", "helper", "popen", "admit", "pin", "write"]
                if scope
                else ["pin", "popen", "pin", "write"]
            )
            received = json.loads(os.read(child_readers[0], 65537))
            assert received["argv"] == [str(source), "argument"]
            assert received["execution"]["mode"] == pin.mode
            assert job.wait(timeout=2).cleanup_succeeded is True
            job.close()
            for descriptor in (*pidfds, *(fd for pair in pairs for fd in pair)):
                with pytest.raises(OSError):
                    os.fstat(descriptor)
    finally:
        for descriptor in (*child_readers, helper_fd):
            os.close(descriptor)


@pytest.mark.parametrize(
    "failure_phase",
    ["before_popen", "partial_config", "complete_config", "unreaped", "supervisor_admission"],
)
def test_scope_fallback_never_replays_a_config_attempt_or_an_unreaped_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure_phase: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native configuration pipe ownership")
    from contextlib import contextmanager
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_containment as containment

    path, digest = _python(tmp_path)
    failure = OSError("injected delivery failure")
    pairs: list[tuple[int, int]] = []
    acquired: set[int] = set()
    readers: list[int] = []
    launches: list[tuple[str, ...]] = []
    mode = "supervisor" if failure_phase == "supervisor_admission" else "cgroup_scope"
    monkeypatch.setattr(
        containment, "probe_containment", lambda: containment.ContainmentCapability(mode, "model")
    )
    job = containment.PosixJob(JobLimits(), prefer="auto")

    class NativeOS:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def pipe2(self, flags: int) -> tuple[int, int]:
            pair = os.pipe2(flags)
            pairs.append(pair)
            acquired.update(pair)
            return pair

        def pidfd_open(self, pid: int) -> int:
            descriptor = os.open("/dev/null", os.O_RDONLY | os.O_CLOEXEC)
            acquired.add(descriptor)
            return descriptor

    def popen(command: tuple[str, ...], **kwargs: object) -> SimpleNamespace:
        launches.append(command)
        assert len(launches) <= 2, "configuration replay did not stop"
        if failure_phase == "before_popen":
            raise failure
        reader = os.dup(pairs[-3][0])
        readers.append(reader)
        payload = dict(
            schema="posix-tool-job/2",
            reason="startup_failed",
            exit_code=None,
            cleanup_succeeded=True,
            limits_verified=False,
            usage=dict(cpu_seconds=0, max_rss_kib=0),
        )
        os.write(pairs[-1][1], json.dumps(payload).encode())
        return SimpleNamespace(
            pid=4242,
            returncode=0,
            poll=lambda: None if failure_phase == "unreaped" else 0,
            wait=lambda **kwargs: 0,
        )

    @contextmanager
    def helper(name: str) -> Iterator[SimpleNamespace]:
        with pin_posix_executable(path, digest) as pin:
            yield SimpleNamespace(fd=pin.fd, exec_path=pin.exec_path, validate=pin.validate)

    write_config = containment._write_config

    def deliver(fd: int, payload: bytes) -> None:
        if failure_phase == "partial_config":
            assert os.write(fd, payload[:1]) == 1
        elif failure_phase == "complete_config":
            write_config(fd, payload)
        else:
            assert failure_phase == "unreaped"
        raise failure

    monkeypatch.setattr(containment, "os", NativeOS())
    monkeypatch.setattr(
        containment,
        "subprocess",
        SimpleNamespace(
            Popen=popen,
            TimeoutExpired=subprocess.TimeoutExpired,
        ),
    )
    monkeypatch.setattr(containment, "pin_system_helper", helper)
    monkeypatch.setattr(job, "_admit_scope", lambda: None)
    monkeypatch.setattr(containment, "_write_config", deliver)
    if failure_phase == "unreaped":

        def failed_close() -> None:
            raise TimeoutError("owner is not reaped")

        monkeypatch.setattr(job, "close", failed_close)
    try:
        with pin_posix_executable(path, digest) as pin:
            validations = 0

            class ObservedPin:
                path, fd, mode = pin.path, pin.fd, pin.mode

                def validate(self) -> None:
                    nonlocal validations
                    pin.validate()
                    validations += 1
                    if failure_phase == "supervisor_admission" and validations == 2:
                        raise failure

            with pytest.raises(OSError) as error:
                job.spawn(cast(PosixPinnedExecutable, ObservedPin()), (str(path),), **_context())
            assert error.value is failure
        assert len(launches) == 1
        if failure_phase == "partial_config":
            assert os.read(readers[0], 65536) == b"{"
        elif failure_phase == "complete_config":
            assert json.loads(os.read(readers[0], 65536))["argv"] == [str(path)]
        if failure_phase != "unreaped":
            for descriptor in acquired:
                with pytest.raises(OSError):
                    os.fstat(descriptor)
    finally:
        for descriptor in acquired | set(readers):
            try:
                os.close(descriptor)
            except OSError:
                pass


@pytest.mark.parametrize("phase", ["pipe", "popen", "pidfd", "pin", "write"])
def test_aborted_spawn_reaps_its_real_supervisor_and_closes_all_acquired_descriptors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native supervisor startup cancellation")
    import errno

    import comfyui_h3_context.adapters.posix_containment as containment

    class CallerAbort(BaseException):
        pass

    failure = CallerAbort("injected startup abort")
    source, digest = _python(tmp_path)
    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    descriptors: set[int] = set()
    pipes = 0
    closes: list[bool] = []
    close_job = job.close

    def close() -> None:
        closes.append(True)
        close_job()

    class NativeOS:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def pipe2(self, flags: int) -> tuple[int, int]:
            nonlocal pipes
            pipes += 1
            if phase == "pipe" and pipes == 2:
                raise failure
            pair = os.pipe2(flags)
            descriptors.update(pair)
            return pair

        def pidfd_open(self, pid: int) -> int:
            if phase == "pidfd":
                raise failure
            fd = os.pidfd_open(pid)
            descriptors.add(fd)
            return fd

    class Spawn:
        def __getattr__(self, name: str) -> object:
            return getattr(subprocess, name)

        def Popen(self, *args: Any, **kwargs: Any) -> subprocess.Popen[bytes]:
            if phase == "popen":
                raise failure
            return cast(subprocess.Popen[bytes], subprocess.Popen(*args, **kwargs))

    def write(fd: int, payload: bytes) -> None:
        raise failure

    monkeypatch.setattr(containment, "os", NativeOS())
    monkeypatch.setattr(containment, "subprocess", Spawn())
    monkeypatch.setattr(job, "close", close)
    if phase == "write":
        monkeypatch.setattr(containment, "_write_config", write)
    with pin_posix_executable(source, digest) as pin:
        validations = 0

        class ObservedPin:
            path, fd, mode = pin.path, pin.fd, pin.mode

            def validate(self) -> None:
                nonlocal validations
                validations += 1
                pin.validate()
                if phase == "pin" and validations == 2:
                    raise failure

        try:
            with pytest.raises(CallerAbort) as caught:
                job.spawn(cast(PosixPinnedExecutable, ObservedPin()), (str(source),), **_context())
            assert caught.value is failure
            assert closes == [True]
            assert job.process is None or job.process.poll() is not None
            for fd in descriptors:
                with pytest.raises(OSError) as closed:
                    os.fstat(fd)
                assert closed.value.errno == errno.EBADF
            with pytest.raises(RuntimeError, match="^job_already_used$"):
                job.spawn(pin, (str(source),), **_context())
        finally:
            close_job()
            for fd in descriptors:
                try:
                    os.close(fd)
                except OSError as error:
                    assert error.errno == errno.EBADF


@pytest.mark.parametrize(
    "case",
    [
        "normal",
        "no_peak",
        "no_cpu",
        "gone",
        "gone_failed",
        "invalid_peak",
        "invalid_cpu",
        "missing_usage",
        "supervisor_failed",
        "report_failed",
        "scope_busy",
    ],
)
def test_wait_combines_status_and_synthetic_scope_counters_without_claiming_kernel_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_containment as containment

    scope = tmp_path / "synthetic-counters"
    scope.mkdir()
    if case != "no_peak":
        (scope / "memory.peak").write_text("invalid" if case == "invalid_peak" else "314159")
    if case != "no_cpu":
        (scope / "cpu.stat").write_text(
            "usage_usec invalid"
            if case == "invalid_cpu"
            else "user_usec 9"
            if case == "missing_usage"
            else "usage_usec 271828\nuser_usec 9\n"
        )
    if case in {"gone", "gone_failed"}:
        for child in scope.iterdir():
            child.unlink()
        scope.rmdir()
    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    reader, writer = os.pipe()
    payload = dict(
        schema="posix-tool-job/2",
        reason="tool_exited",
        exit_code=17,
        cleanup_succeeded=case not in {"report_failed", "gone_failed"},
        limits_verified=False,
        usage=dict(cpu_seconds=1.25, max_rss_kib=29),
    )
    os.write(writer, json.dumps(payload).encode())
    os.close(writer)
    waits: list[float] = []
    job.process = SimpleNamespace(  # type: ignore[assignment]
        returncode=7 if case == "supervisor_failed" else 0,
        wait=lambda *, timeout: waits.append(timeout),
        poll=lambda: 0,
    )
    job._status, job._cgroup = reader, scope
    monkeypatch.setattr(job, "_teardown_scope", lambda: case != "scope_busy")
    try:
        stats = job.wait(timeout=2)
        assert waits and 0 < waits[0] <= 2
        assert stats.reason == "tool_exited" and stats.exit_code == 17
        assert stats.cpu_seconds == 1.25 and stats.max_rss_kib == 29
        expected = case in {"normal", "no_peak", "gone"}
        assert stats.cleanup_succeeded is expected
        expected_peak = (
            None if case in {"no_peak", "gone", "gone_failed", "invalid_peak"} else 314159
        )
        expected_cpu = (
            None
            if case
            in {"gone", "gone_failed", "invalid_peak", "no_cpu", "invalid_cpu", "missing_usage"}
            else 271828
        )
        assert stats.cgroup_memory_peak == expected_peak
        assert stats.cgroup_cpu_usec == expected_cpu
        assert job.wait() is stats and len(waits) == 1
    finally:
        if case == "scope_busy":
            with pytest.raises(RuntimeError, match="^cgroup_cleanup_failed$"):
                job.close()
        else:
            job.close()


def test_failed_prctl_preserves_real_errno_and_closed_diagnostic() -> None:
    import ctypes
    import errno

    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    previous = ctypes.get_errno()
    ctypes.set_errno(0)
    try:
        with pytest.raises(OSError) as caught:
            supervisor._prctl(-1, 0)
        assert caught.value.errno == errno.EINVAL
        assert caught.value.strerror == "prctl_failed"
    finally:
        ctypes.set_errno(previous)


def test_process_start_identity_is_stable_across_owned_child_memory_growth() -> None:
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    code = (
        "import sys\nprint('ready',flush=True)\nsys.stdin.buffer.read(1)\n"
        "held=bytearray(8*1024**2)\nprint('grown',flush=True)\nsys.stdin.buffer.read(1)"
    )
    process = subprocess.Popen(
        [sys.executable, "-I", "-S", "-B", "-c", code],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert process.stdout is not None and process.stdin is not None
        assert select.select([process.stdout], [], [], 3)[0]
        assert process.stdout.readline() == b"ready\n"
        before = supervisor._identity(process.pid)
        assert before[0] == os.getpid() and before[1] > 0
        process.stdin.write(b"x")
        process.stdin.flush()
        assert select.select([process.stdout], [], [], 3)[0]
        assert process.stdout.readline() == b"grown\n"
        assert process.poll() is None
        assert supervisor._identity(process.pid) == before
    finally:
        try:
            process.communicate(input=b"x", timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate(timeout=3)


def test_source_drift_during_supervisor_startup_refuses_before_valid_elf_exec(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    import comfyui_h3_context.adapters.posix_containment as containment
    from comfyui_h3_context.adapters.posix_exec_pin import PosixPinError

    path, digest = _python(tmp_path)
    original = containment._write_config

    def delayed_write(fd: int, payload: bytes) -> None:
        path.chmod(0o700)
        with path.open("ab") as stream:
            stream.write(b"changed but still a valid executable")
        path.chmod(0o500)
        original(fd, payload)

    monkeypatch.setattr(containment, "_write_config", delayed_write)
    with pytest.raises(PosixPinError):
        with (
            pin_posix_executable(path, digest) as pin,
            open_job(JobLimits(), prefer="supervisor") as job,
        ):
            process = job.spawn(
                pin,
                (str(path), "-I", "-S", "-B", "-c", "print('unverified')"),
                **_context(),
                stdout=subprocess.PIPE,
            )
            stats = job.wait(timeout=4)
            assert stats.cleanup_succeeded and stats.exit_code == 126
            assert process.stdout is not None
            assert process.stdout.read() == b""
            process.stdout.close()


TREE = """
import os,signal,time,json
signal.signal(signal.SIGTERM,signal.SIG_IGN)
r,w=os.pipe()
child=os.fork()
if child==0:
    os.close(r)
    os.setsid()
    os.write(w,b'R')
    os.close(w)
    while True: time.sleep(.1)
os.close(w)
assert os.read(r,1)==b'R'
os.close(r)
print(json.dumps([os.getpid(),child]),flush=True)
while True: time.sleep(.1)
"""


def _python(tmp_path: Path) -> tuple[Path, str]:
    path = tmp_path / "python-tool"
    shutil.copyfile(getattr(sys, "_base_executable", sys.executable), path)
    path.chmod(0o500)
    return path, hashlib.sha256(path.read_bytes()).hexdigest()


def test_supervisor_kernel_hardening_and_config_release_precede_actual_fork(
    tmp_path: Path,
    posix_tool: PosixTool,
) -> None:
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    report = tmp_path / "supervisor-kernel-state.json"
    source, digest = posix_tool("true", "true-tool")
    config_r, config_w = os.pipe()
    life_r, life_w = os.pipe()
    status_r, status_w = os.pipe()
    code = (
        "import ctypes,errno,json,os,runpy,sys\n"
        "from pathlib import Path\n"
        "entry=runpy.run_path(sys.argv[1])['supervise']\n"
        "namespace=entry.__globals__\n"
        "original=os.fork\n"
        "libc=ctypes.CDLL(None,use_errno=True)\n"
        "def observed_fork():\n"
        " subreaper=ctypes.c_int(-1)\n"
        " assert libc.prctl(37,ctypes.byref(subreaper),0,0,0)==0\n"
        " try: os.fstat(int(sys.argv[3])); config_closed=False\n"
        " except OSError as exc: config_closed=exc.errno==errno.EBADF\n"
        " value=dict(dumpable=libc.prctl(3,0,0,0,0),"
        "no_new_privs=libc.prctl(39,0,0,0,0),subreaper=subreaper.value,"
        "config_closed=config_closed)\n"
        " Path(sys.argv[2]).write_text(json.dumps(value))\n"
        " return original()\n"
        "class NativeOS:\n"
        " def __getattr__(self,name): return getattr(os,name)\n"
        " def fork(self): return observed_fork()\n"
        "namespace['os']=NativeOS()\n"
        "raise SystemExit(entry(*(int(value) for value in sys.argv[3:])))\n"
    )
    process = None
    try:
        with pin_posix_executable(source, digest) as pin:
            observed = os.fstat(pin.fd)
            payload = dict(
                schema="posix-tool-job/2",
                descriptors=[],
                environment=dict(_TOOL_ENVIRONMENT),
                cwd="/",
                argv=[str(source)],
                limits=JobLimits().to_config(),
                execution=dict(
                    mode=pin.mode,
                    identity=[
                        observed.st_dev,
                        observed.st_ino,
                        observed.st_size,
                        observed.st_mtime_ns,
                        observed.st_ctime_ns,
                    ],
                ),
            )
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-I",
                    "-S",
                    "-B",
                    "-c",
                    code,
                    str(Path(supervisor.__file__).absolute()),
                    str(report),
                    str(config_r),
                    str(life_r),
                    str(status_w),
                    str(pin.fd),
                ],
                pass_fds=(config_r, life_r, status_w, pin.fd),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            assert os.write(config_w, json.dumps(payload).encode()) > 0
            os.close(config_w)
            config_w = -1
            _, stderr = process.communicate(timeout=6)
            assert process.returncode == 0, stderr.decode(errors="replace")
            assert report.is_file()
            assert json.loads(report.read_text()) == dict(
                dumpable=0, no_new_privs=1, subreaper=1, config_closed=True
            )
            assert select.select([status_r], [], [], 1)[0]
            status = json.loads(os.read(status_r, 4097))
            assert status["cleanup_succeeded"] is True and status["exit_code"] == 0
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait(timeout=3)
        for fd in (config_r, config_w, life_r, life_w, status_r, status_w):
            if fd >= 0:
                os.close(fd)


def test_sealed_supervisor_executes_original_bytes_and_all_arguments_after_path_replacement(
    posix_tool: PosixTool,
) -> None:
    path, digest = posix_tool("echo", "echo-tool")
    replacement, _ = posix_tool("true", "replacement")
    with pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
        assert pin.mode == "sealed_memfd"
        os.replace(replacement, path)
        with open_job(JobLimits(), prefer="supervisor") as job:
            process = job.spawn(
                pin,
                (str(path), "first-argument", "second argument"),
                **_context(),
                stdout=subprocess.PIPE,
            )
            try:
                stats = job.wait(timeout=4)
                assert (
                    stats.exit_code == 0
                    and stats.reason == "tool_exited"
                    and stats.cleanup_succeeded
                )
                assert process.stdout is not None
                assert process.stdout.read() == b"first-argument second argument\n"
            finally:
                if process.stdout is not None:
                    process.stdout.close()


def test_actual_file_size_limit_stops_owned_file_at_exact_byte_boundary(tmp_path: Path) -> None:
    path, digest = _python(tmp_path)
    output = tmp_path / "bounded-output"
    code = """
import errno,json,os,resource,signal,sys
signal.signal(signal.SIGXFSZ,signal.SIG_IGN)
fd=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
try:
    first=os.write(fd,b'x'*8192)
    try:
        os.write(fd,b'y')
    except OSError as exc:
        print(json.dumps(dict(limit=resource.getrlimit(resource.RLIMIT_FSIZE),written=first,errno=exc.errno)),flush=True)
        sys.exit(7 if exc.errno==errno.EFBIG else 8)
    sys.exit(9)
finally:
    os.close(fd)
"""
    with (
        pin_posix_executable(path, digest) as pin,
        open_job(JobLimits(file_size_bytes=4096), prefer="supervisor") as job,
    ):
        process = job.spawn(
            pin,
            (str(path), "-I", "-S", "-B", "-c", code, str(output)),
            **_context(),
            stdout=subprocess.PIPE,
        )
        try:
            assert process.stdout is not None
            observed = json.loads(_line(process.stdout))
            stats = job.wait(timeout=4)
            assert stats.exit_code == 7 and stats.cleanup_succeeded
            assert observed["limit"] == [4096, 4096] and observed["written"] == 4096
            import errno

            assert observed["errno"] == errno.EFBIG
            assert output.read_bytes() == b"x" * 4096
        finally:
            if process.stdout is not None:
                process.stdout.close()


def test_default_job_stdio_is_devnull_and_omitted_wait_uses_wall_budget(tmp_path: Path) -> None:
    path, digest = _python(tmp_path)
    report = tmp_path / "stdio-report.json"
    child_code = """
import json,os,sys
from pathlib import Path
Path(sys.argv[1]).write_text(json.dumps([os.readlink('/proc/self/fd/'+str(fd)) for fd in range(3)]))
"""
    owner_code = """
import json,os,sys
from pathlib import Path
from comfyui_h3_context.adapters.posix_exec_pin import pin_posix_executable
from comfyui_h3_context.adapters.posix_containment import open_job,JobLimits
with (
    pin_posix_executable(Path(sys.argv[1]),sys.argv[2]) as pin,
    open_job(JobLimits(wall_seconds=3),prefer='supervisor') as job,
):
    job.spawn(pin,(sys.argv[1],'-I','-S','-B','-c',sys.argv[3],sys.argv[4]),
              descriptors=(),environment={'PATH':'/usr/bin:/bin'},cwd=os.getcwd())
    stats=job.wait()
    assert stats.exit_code==0 and stats.cleanup_succeeded
print('owner-completed',flush=True)
"""
    owner = subprocess.Popen(
        [sys.executable, "-B", "-c", owner_code, str(path), digest, child_code, str(report)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        stdout, stderr = owner.communicate(input=b"parent-input", timeout=8)
        assert owner.returncode == 0, stderr.decode("utf-8", errors="replace")
        assert stdout == b"owner-completed\n" and stderr == b""
        assert json.loads(report.read_text()) == ["/dev/null"] * 3
    finally:
        if owner.poll() is None:
            owner.kill()
            owner.communicate(timeout=3)


def test_tool_child_refuses_a_different_parent_before_any_executable_runs(tmp_path: Path) -> None:
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    path = tmp_path / "true-tool"
    shutil.copyfile("/usr/bin/true", path)
    path.chmod(0o500)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    with pin_posix_executable(path, digest) as pin:
        observed = os.fstat(pin.fd)
        config = dict(
            limits=JobLimits().to_config(),
            argv=[str(path)],
            execution=dict(
                mode=pin.mode,
                identity=[
                    observed.st_dev,
                    observed.st_ino,
                    observed.st_size,
                    observed.st_mtime_ns,
                    observed.st_ctime_ns,
                ],
            ),
        )
        code = (
            "import runpy,sys,json; runpy.run_path(sys.argv[1])['_tool_child']"
            "(int(sys.argv[2]),0,json.loads(sys.argv[3]),-1)"
        )
        child = subprocess.run(
            [
                sys.executable,
                "-I",
                "-S",
                "-B",
                "-c",
                code,
                str(Path(supervisor.__file__).absolute()),
                str(pin.fd),
                json.dumps(config),
            ],
            pass_fds=(pin.fd,),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=4,
        )
        assert child.returncode == 126 and child.stdout == child.stderr == b""


def _line(pipe: IO[bytes], timeout: float = 4) -> bytes:
    data = bytearray()
    deadline = time.monotonic() + timeout
    fd = pipe.fileno()
    while time.monotonic() < deadline:
        if select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
            chunk = os.read(fd, 4096)
            if not chunk:
                raise AssertionError("tool exited before bounded readiness")
            data.extend(chunk)
            if b"\n" in data:
                return bytes(data).split(b"\n", 1)[0]
            assert len(data) <= 4096
    raise AssertionError("bounded tool readiness expired")


def _gone(fds: list[int], timeout: float = 2) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if all(select.select([fd], [], [], 0)[0] for fd in fds):
            return True
        time.sleep(0.01)
    return False


@pytest.mark.parametrize("cause", ["lifeline", "deadline"])
def test_supervisor_reaps_setsid_escape_and_preserves_unrelated_sentinel(
    tmp_path: Path, cause: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = _python(tmp_path)
    sentinel = subprocess.Popen(
        [sys.executable, "-I", "-S", "-B", "-c", "import time; time.sleep(30)"],
        start_new_session=True,
    )
    fds = []
    try:
        with (
            pin_posix_executable(path, digest) as pin,
            open_job(
                JobLimits(wall_seconds=1 if cause == "deadline" else 10, max_processes=3),
                prefer="supervisor",
            ) as job,
        ):
            process = job.spawn(
                pin, (str(path), "-I", "-S", "-B", "-c", TREE), **_context(), stdout=subprocess.PIPE
            )
            assert process.stdout is not None
            pids = json.loads(_line(process.stdout))
            fds = [os.pidfd_open(pid) for pid in pids]
            if cause == "lifeline":
                job.close_lifeline()
            stats = job.wait(timeout=4)
            assert stats.reason == ("owner_closed" if cause == "lifeline" else "deadline")
            assert stats.cleanup_succeeded and _gone(fds)
            assert all(not Path(f"/proc/{pid}").exists() for pid in pids)
            assert sentinel.poll() is None
            process.stdout.close()
    finally:
        for fd in fds:
            try:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.close(fd)
        sentinel.kill()
        sentinel.wait(timeout=2)


def test_child_reports_no_new_privileges_limits_and_no_protocol_fd_leak(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = _python(tmp_path)
    code = """
import os,resource,json,ctypes
from pathlib import Path
status=Path('/proc/self/status').read_text()
death=ctypes.c_int()
assert ctypes.CDLL(None).prctl(2,ctypes.byref(death),0,0,0)==0
extra=[]
for fd in range(3,128):
    try: extra.append([fd,os.readlink('/proc/self/fd/'+str(fd))])
    except FileNotFoundError: pass
print(json.dumps(dict(nnp='NoNewPrivs:\\t1' in status,pdeath=death.value,
    own_session=os.getsid(0)==os.getpid(),
    cpu=resource.getrlimit(resource.RLIMIT_CPU),aspace=resource.getrlimit(resource.RLIMIT_AS),
    core=resource.getrlimit(resource.RLIMIT_CORE),nofile=resource.getrlimit(resource.RLIMIT_NOFILE),
    extra=extra)),flush=True)
"""
    limits = JobLimits(cpu_seconds=2, address_space_bytes=128 * 1024**2, open_files=32)
    with pin_posix_executable(path, digest) as pin, open_job(limits, prefer="supervisor") as job:
        process = job.spawn(
            pin, (str(path), "-I", "-S", "-B", "-c", code), **_context(), stdout=subprocess.PIPE
        )
        assert process.stdout is not None
        observed = json.loads(_line(process.stdout))
        stats = job.wait(timeout=4)
        assert stats.exit_code == 0 and stats.cleanup_succeeded
        assert observed["nnp"] and observed["cpu"] == [2, 2]
        assert observed["pdeath"] == signal.SIGKILL and observed["own_session"]
        assert observed["aspace"] == [128 * 1024**2] * 2
        assert observed["core"] == [0, 0] and observed["nofile"] == [32, 32]
        assert len(observed["extra"]) == 1 and observed["extra"][0][0] == pin.fd
        process.stdout.close()


@pytest.mark.parametrize("budget", ["cpu", "aspace"])
def test_actual_cpu_and_address_space_limits_are_enforced(tmp_path: Path, budget: str) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = _python(tmp_path)
    code = (
        "while True: pass"
        if budget == "cpu"
        else "import sys\ntry: x=bytearray(512*1024**2)\nexcept MemoryError: sys.exit(7)"
    )
    with (
        pin_posix_executable(path, digest) as pin,
        open_job(
            JobLimits(wall_seconds=5, cpu_seconds=1, address_space_bytes=128 * 1024**2),
            prefer="supervisor",
        ) as job,
    ):
        job.spawn(pin, (str(path), "-I", "-S", "-B", "-c", code), **_context())
        stats = job.wait(timeout=7)
        assert stats.cleanup_succeeded
        # The tool must end by itself: the supervisor's deadline kills with the same signal as the
        # CPU limit, so the exit code alone passes without that limit.
        assert stats.reason == "tool_exited"
        assert stats.exit_code == (-signal.SIGKILL if budget == "cpu" else 7)


def test_owner_sigkill_closes_only_writer_and_kills_escaped_descendants(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = _python(tmp_path)
    owner_code = """
import json,os,sys,time,subprocess
from pathlib import Path
from comfyui_h3_context.adapters.posix_exec_pin import pin_posix_executable
from comfyui_h3_context.adapters.posix_containment import open_job,JobLimits
with (
    pin_posix_executable(Path(sys.argv[1]),sys.argv[2]) as pin,
    open_job(JobLimits(wall_seconds=20,max_processes=3),prefer='supervisor') as job,
):
    p=job.spawn(pin,(sys.argv[1],'-I','-S','-B','-c',sys.argv[3]),stdout=subprocess.PIPE,
                descriptors=(),environment={'PATH':'/usr/bin:/bin'},cwd=os.getcwd())
    print(json.dumps([p.pid]+json.loads(p.stdout.readline())),flush=True)
    while True: time.sleep(.1)
"""
    owner = subprocess.Popen(
        [sys.executable, "-B", "-c", owner_code, str(path), digest, TREE],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    fds = []
    try:
        assert owner.stdout is not None
        pids = json.loads(_line(owner.stdout, timeout=6))
        fds = [os.pidfd_open(pid) for pid in pids]
        owner.kill()
        owner.wait(timeout=2)
        assert _gone(fds, timeout=2), "owner death left a supervisor/tool/setsid escape alive"
        assert all(not Path(f"/proc/{pid}").exists() for pid in pids[1:])
    finally:
        if owner.poll() is None:
            owner.kill()
            owner.wait(timeout=2)
        for fd in fds:
            try:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.close(fd)
        if owner.stdout is not None:
            owner.stdout.close()


def test_native_cgroup_limits_and_teardown_when_user_manager_exists(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    capability = probe_containment()
    if capability.mode != "cgroup_scope":
        pytest.skip(capability.reason)
    path, digest = _python(tmp_path)
    limits = JobLimits(memory_bytes=256 * 1024**2, tasks=16)
    with pin_posix_executable(path, digest) as pin, open_job(limits, prefer="cgroup_scope") as job:
        job.spawn(
            pin, (str(path), "-I", "-S", "-B", "-c", "import time; time.sleep(.1)"), **_context()
        )
        assert job._cgroup is not None
        assert (job._cgroup / "memory.max").read_text().strip() == str(limits.memory_bytes)
        assert (job._cgroup / "pids.max").read_text().strip() == str(limits.tasks)
        stats = job.wait(timeout=4)
        assert stats.mode == "cgroup_scope" and stats.cleanup_succeeded


def test_failed_scope_admission_falls_back_before_tool_config_is_sent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    import comfyui_h3_context.adapters.posix_containment as containment

    actual = probe_containment()
    if actual.mode == "cgroup_scope":
        pytest.skip("requires the actual unavailable user-manager failure path")
    monkeypatch.setattr(
        containment,
        "probe_containment",
        lambda: containment.ContainmentCapability("cgroup_scope", "injected_stale_probe"),
    )
    path, digest = _python(tmp_path)
    with pin_posix_executable(path, digest) as pin, open_job(JobLimits()) as job:
        process = job.spawn(
            pin,
            (str(path), "-I", "-S", "-B", "-c", "print('once')"),
            **_context(),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        stats = job.wait(timeout=5)
        assert stats.mode == "supervisor" and stats.cleanup_succeeded and stats.exit_code == 0
        assert job.reason == "cgroup_scope_unavailable"
        assert process.stdout is not None and process.stdout.read() == b"once\n"
        process.stdout.close()
    with pin_posix_executable(path, digest) as pin:
        job = containment.PosixJob(JobLimits(), prefer="cgroup_scope")
        with pytest.raises(RuntimeError, match="cgroup_scope_admission_failed"):
            job.spawn(
                pin, (str(path), "-I", "-S", "-B", "-c", "raise SystemExit(99)"), **_context()
            )
        assert job.process is not None and job.process.poll() is not None


@pytest.mark.parametrize("failure", ["scope", "preconfig_pin"])
def test_scope_transport_fallback_discards_the_failed_supervisor_status(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native supervisor configuration transport")
    import comfyui_h3_context.adapters.posix_containment as containment

    monkeypatch.setattr(
        containment,
        "probe_containment",
        lambda: containment.ContainmentCapability("cgroup_scope", "transport_model"),
    )
    processes: list[subprocess.Popen[bytes]] = []

    class Launcher:
        def __getattr__(self, name: str) -> object:
            return getattr(subprocess, name)

        def Popen(self, command: tuple[str, ...], **kwargs: Any) -> subprocess.Popen[bytes]:
            # Only the external scope launcher is modeled; both supervisors and pipes are real.
            process = subprocess.Popen(command[command.index(sys.executable) :], **kwargs)
            processes.append(process)
            return process

    monkeypatch.setattr(containment, "subprocess", Launcher())
    path, digest = _python(tmp_path)
    job = containment.PosixJob(JobLimits(), prefer="auto")

    def refused_scope() -> None:
        assert len(processes) == 1
        if failure == "scope":
            raise RuntimeError("scope was not admitted")
        group = tmp_path / "admitted-control-model"
        group.mkdir(mode=0o700)
        (group / "cgroup.kill").write_bytes(b"00")
        (group / "cgroup.events").write_bytes(b"populated 0\n")
        observed_group = group.stat()
        job._cgroup = group
        job._cgroup_identity = observed_group.st_dev, observed_group.st_ino

    monkeypatch.setattr(job, "_admit_scope", refused_scope)
    wait = job.wait
    observed: list[Any] = []

    def observed_wait(timeout: float | None = None) -> Any:
        stats = wait(timeout=timeout)
        observed.append(stats)
        return stats

    monkeypatch.setattr(job, "wait", observed_wait)
    with pin_posix_executable(path, digest) as pin:
        validate = pin.validate
        validations = 0

        def transient_refusal() -> None:
            nonlocal validations
            validations += 1
            validate()
            if failure == "preconfig_pin" and validations == 2:
                raise OSError("transient preconfiguration observation failure")

        monkeypatch.setattr(pin, "validate", transient_refusal)
        try:
            process = job.spawn(
                pin,
                (str(path), "-I", "-S", "-B", "-c", "print('once')"),
                **_context(),
                stdout=subprocess.PIPE,
            )
            stats = job.wait(timeout=4)
            assert len(processes) == len(observed) == 2
            assert observed[0].reason == "startup_failed" and not observed[0].cleanup_succeeded
            assert observed[0].mode == "cgroup_scope" and observed[0] is not stats
            assert stats.mode == "supervisor" and stats.cleanup_succeeded and stats.exit_code == 0
            assert process.stdout is not None and process.stdout.read() == b"once\n"
        finally:
            job.close_lifeline()
            for owned in processes:
                owned.wait(timeout=4)
            job.close()
            for owned in processes:
                if owned.stdout is not None:
                    owned.stdout.close()


def test_partial_pipe_creation_failure_closes_only_created_fds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    import comfyui_h3_context.adapters.posix_containment as containment

    path, digest = _python(tmp_path)
    created: list[int] = []
    original_pipe = os.pipe2

    def failing_second_pipe(flags: int) -> tuple[int, int]:
        if created:
            raise OSError("injected second pipe failure")
        pair = original_pipe(flags)
        created.extend(pair)
        return pair

    with pin_posix_executable(path, digest) as pin:
        monkeypatch.setattr(os, "pipe2", failing_second_pipe)
        job = containment.PosixJob(JobLimits(), prefer="supervisor")
        with pytest.raises(OSError, match="second pipe failure"):
            job.spawn(pin, (str(path),), **_context())
        assert job.process is None
        for fd in created:
            with pytest.raises(OSError):
                os.fstat(fd)


@pytest.mark.parametrize("cause", ["process_limit", "tool_exited"])
def test_process_budget_and_tool_exit_both_reap_remaining_descendants(
    tmp_path: Path, cause: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = _python(tmp_path)
    code = TREE if cause == "process_limit" else TREE.rsplit("while True:", 1)[0] + "os._exit(0)"
    with (
        pin_posix_executable(path, digest) as pin,
        open_job(
            JobLimits(wall_seconds=5, max_processes=1 if cause == "process_limit" else 3),
            prefer="supervisor",
        ) as job,
    ):
        job.spawn(pin, (str(path), "-I", "-S", "-B", "-c", code), **_context())
        stats = job.wait(timeout=7)
        assert stats.reason == cause and stats.cleanup_succeeded
        if cause == "tool_exited":
            assert stats.exit_code == 0


def test_cgroup_teardown_pins_directory_identity_before_control_write(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux descriptor I/O, synthetic cgroup files")
    import comfyui_h3_context.adapters.posix_containment as containment

    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    group = tmp_path / job._unit
    group.mkdir(mode=0o700)
    (group / "cgroup.kill").write_text("00")
    (group / "cgroup.events").write_text("populated 0\nfrozen 0\n")
    job._cgroup = group
    observed = group.stat()
    job._cgroup_identity = observed.st_dev, observed.st_ino
    try:
        assert job._teardown_scope()
        assert (group / "cgroup.kill").read_text() == "1\n"
        job._scope_teardown_done = False
        group.rename(tmp_path / "previous")
        group.mkdir(mode=0o700)
        (group / "cgroup.kill").write_text("must remain untouched")
        (group / "cgroup.events").write_text("populated 0\n")
        assert not job._teardown_scope()
        assert (group / "cgroup.kill").read_text() == "must remain untouched"
    finally:
        job._cgroup = None
        job.close()


@pytest.mark.parametrize("finish", ["wait", "close"])
def test_job_lifecycle_tears_down_scope_control_files(tmp_path: Path, finish: str) -> None:
    """Synthetic control files cover lifecycle wiring, not native cgroup capability."""
    path, digest = _python(tmp_path)
    with (
        pin_posix_executable(path, digest) as pin,
        open_job(JobLimits(), prefer="supervisor") as job,
    ):
        job.spawn(pin, (str(path), "-I", "-S", "-B", "-c", "pass"), **_context())
        group = tmp_path / job._unit
        group.mkdir(mode=0o700)
        (group / "cgroup.kill").write_text("00")
        (group / "cgroup.events").write_text("populated 0\n")
        (group / "cpu.stat").write_text("usage_usec 123\n")
        (group / "memory.peak").write_text("4096\n")
        job._cgroup = group
        observed = group.stat()
        job._cgroup_identity = observed.st_dev, observed.st_ino
        if finish == "wait":
            stats = job.wait(timeout=4)
            assert stats.cleanup_succeeded and stats.cgroup_cpu_usec == 123
        else:
            job.close()
        assert (group / "cgroup.kill").read_text() == "1\n"


@pytest.mark.parametrize(
    "case",
    [
        "empty",
        "populated",
        "exact-limit",
        "oversized",
        "malformed",
        "non-ascii",
        "short-write",
        "denied",
        "fstat-failed",
        "missing",
        "events-missing",
        "events-reappear",
        "events-disappeared",
        "fallback-success",
        "fallback-failed",
        "fallback-failed-collected",
    ],
)
def test_scope_control_protocol_bounds_errors_and_closes_every_owned_descriptor(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    from contextlib import contextmanager
    from types import SimpleNamespace

    import comfyui_h3_context.adapters.posix_containment as containment

    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    group = tmp_path / "scope-controls"
    group.mkdir(mode=0o700)
    (group / "cgroup.kill").write_bytes(b"00")
    payload = b"populated 0\n"
    if case == "populated":
        payload = b"populated 1\n"
    elif case in {"exact-limit", "oversized"}:
        payload += b"x " + b"y" * (4096 - len(payload) - 3) + b"\n"
        assert len(payload) == 4096
        if case == "oversized":
            payload = payload[:-1] + b"y\n"
    elif case == "malformed":
        payload = b"invalid\n"
    elif case == "non-ascii":
        payload = b"\xff\n"
    (group / "cgroup.events").write_bytes(payload)
    job._cgroup = group
    observed = group.stat()
    job._cgroup_identity = observed.st_dev, observed.st_ino
    if case.startswith("fallback-") or case == "missing":
        (group / "cgroup.kill").unlink()
    if case in {"events-missing", "events-reappear", "missing"}:
        (group / "cgroup.events").unlink()
    if case == "missing":
        group.rmdir()
    opened: list[int] = []
    validated: list[int] = []
    calls: list[tuple[str, ...]] = []

    class Controls:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def fstat(self, fd: int) -> os.stat_result:
            if case == "fstat-failed":
                raise OSError("injected control identity inspection failure")
            return os.fstat(fd)

        def open(self, path: str | Path, flags: int, *, dir_fd: int | None = None) -> int:
            if case == "denied":
                raise PermissionError("injected control refusal")
            if case == "events-disappeared" and path == "cgroup.events":
                (group / "cgroup.events").unlink()
                (group / "cgroup.kill").unlink()
                group.rmdir()
                raise FileNotFoundError("owned synthetic group was collected")
            fd = os.open(path, flags, dir_fd=dir_fd)
            opened.append(fd)
            return fd

        def write(self, fd: int, data: bytes) -> int:
            return os.write(fd, data[:1] if case == "short-write" else data)

    @contextmanager
    def helper(name: str) -> Iterator[SimpleNamespace]:
        assert name == "systemctl"
        fd = os.open(sys.executable, os.O_RDONLY)
        try:
            yield SimpleNamespace(
                fd=fd, exec_path=f"/proc/self/fd/{fd}", validate=lambda: validated.append(fd)
            )
        finally:
            os.close(fd)

    class Query:
        def __getattr__(self, name: str) -> object:
            return getattr(subprocess, name)

        def run(
            self, argv: tuple[str, ...], **kwargs: object
        ) -> subprocess.CompletedProcess[bytes]:
            assert validated
            assert argv == (
                f"/proc/self/fd/{validated[-1]}",
                "--user",
                "kill",
                "--signal=SIGKILL",
                job._unit,
            )
            assert kwargs == dict(
                pass_fds=(validated[-1],),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2,
                check=False,
            )
            calls.append(argv)
            if case == "fallback-failed-collected":
                (group / "cgroup.events").unlink()
                group.rmdir()
            return subprocess.CompletedProcess(argv, 1 if case.startswith("fallback-failed") else 0)

    clock = [0.0]
    reads = 0

    def now() -> float:
        nonlocal reads
        reads += 1
        assert reads < 10, "scope cleanup repeated without bounded progress"
        return clock[0]

    def sleep(seconds: float) -> None:
        assert seconds > 0
        if case == "events-reappear":
            (group / "cgroup.events").write_bytes(b"populated 0\n")
            clock[0] += seconds
        else:
            clock[0] += 2

    monkeypatch.setattr(containment, "os", Controls())
    monkeypatch.setattr(containment, "time", SimpleNamespace(monotonic=now, sleep=sleep))
    monkeypatch.setattr(containment, "pin_system_helper", helper)
    monkeypatch.setattr(containment, "subprocess", Query())
    success = case in {
        "empty",
        "exact-limit",
        "missing",
        "events-disappeared",
        "events-reappear",
        "fallback-success",
        "fallback-failed-collected",
    }
    try:
        assert job._teardown_scope() is success
        assert clock[0] <= 2, "scope cleanup exceeded its two-second observation budget"
        if success:
            assert job._scope_teardown_done
            before = list(opened), list(calls)
            if group.exists():
                (group / "cgroup.kill").write_bytes(b"already-complete")
            assert job._teardown_scope() is True
            assert (opened, calls) == before
    finally:
        for fd in set(opened):
            try:
                os.fstat(fd)
            except OSError:
                continue
            os.close(fd)
            pytest.fail("scope cleanup leaked an owned descriptor")


@pytest.mark.parametrize("authority", [True, False])
@pytest.mark.parametrize("scope_empty", [True, False])
def test_close_reaps_concurrent_exit_without_masking_status_failure(
    monkeypatch: pytest.MonkeyPatch,
    authority: bool,
    scope_empty: bool,
) -> None:
    from unittest.mock import Mock

    import comfyui_h3_context.adapters.posix_containment as containment

    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    status, writer = os.pipe()
    pidfd = os.dup(status)
    process = Mock()
    process.poll.return_value = None
    process.wait.return_value = 0
    monkeypatch.setattr(job, "process", process)
    job._status, job._pidfd = status, pidfd if authority else None
    sent: list[tuple[object, ...]] = []

    def invalid_status(timeout: float) -> None:
        raise RuntimeError("primary_status_failure")

    def exited(*args: object) -> None:
        sent.append(args)
        raise ProcessLookupError("owned process exited before signal")

    monkeypatch.setattr(job, "wait", invalid_status)
    monkeypatch.setattr(job, "_teardown_scope", lambda: scope_empty)
    monkeypatch.setattr(signal, "pidfd_send_signal", exited)
    try:
        with pytest.raises(RuntimeError, match="primary_status_failure"):
            job.close()
        if authority:
            process.wait.assert_called_once_with(timeout=2)
        else:
            process.wait.assert_not_called()
        assert sent == ([(pidfd, getattr(signal, "SIGKILL", 9))] if authority else [])
        job.close()
        if authority:
            process.wait.assert_called_once_with(timeout=2)
        else:
            process.wait.assert_not_called()
        assert sent == ([(pidfd, getattr(signal, "SIGKILL", 9))] if authority else [])
        for fd in (status, pidfd) if authority else (status,):
            with pytest.raises(OSError):
                os.fstat(fd)
    finally:
        os.close(writer)
        if not authority:
            os.close(pidfd)
        for field in ("_status", "_pidfd"):
            fd = getattr(job, field)
            if fd is not None:
                setattr(job, field, None)
                os.close(fd)


def _assert_lifeline_error_cleanup(directory: str, error_number: int, prefer: str) -> None:
    """Run in its own subreaper so a pre-fix RED cannot strand its descendants."""
    import ctypes
    import threading

    import comfyui_h3_context.adapters.posix_containment as containment

    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0

    def identity(pid: int) -> tuple[int, int]:
        values = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return int(values[1]), int(values[19])

    def admit(pid: int, parent: int) -> int:
        before = identity(pid)
        assert before[0] == parent
        descriptor = cast(Any, os).pidfd_open(pid)
        try:
            assert identity(pid) == before
            return cast(int, descriptor)
        except BaseException:
            os.close(descriptor)
            raise

    path, digest = _python(Path(directory))
    job = containment.PosixJob(JobLimits(wall_seconds=10, max_processes=3), prefer=prefer)
    release = _ReleasedCloseError()
    release.error = OSError(error_number, "close failed after releasing the sole writer")
    original_os = cast(Any, containment).os
    process = None
    child_fds: list[int] = []
    supervisor_fd = None
    resumer = None
    sentinel = subprocess.Popen(
        [sys.executable, "-I", "-S", "-B", "-c", "import time;time.sleep(20)"],
        start_new_session=True,
    )
    sentinel_fd = admit(sentinel.pid, os.getpid())
    try:
        with pin_posix_executable(path, digest) as pin:
            process = job.spawn(
                pin, (str(path), "-I", "-S", "-B", "-c", TREE), **_context(), stdout=subprocess.PIPE
            )
            assert process.stdout is not None
            root, escape = json.loads(_line(process.stdout))
            child_fds.append(admit(root, process.pid))
            child_fds.append(admit(escape, root))
            supervisor_fd = admit(process.pid, os.getpid())
            release.target = job._lifeline
            assert release.target is not None
            cast(Any, signal).pidfd_send_signal(supervisor_fd, cast(Any, signal).SIGSTOP)

            def resume() -> None:
                time.sleep(0.1)
                try:
                    cast(Any, signal).pidfd_send_signal(supervisor_fd, cast(Any, signal).SIGCONT)
                except ProcessLookupError:
                    pass

            resumer = threading.Thread(target=resume)
            resumer.start()
            cast(Any, containment).os = release
            try:
                with pytest.raises(OSError) as caught:
                    job.close()
                assert caught.value is release.error
            finally:
                cast(Any, containment).os = original_os
            resumer.join(timeout=2)
            assert not resumer.is_alive()
            assert release.reused == release.target and release.attempts.count(release.target) == 1
            os.fstat(release.target)
            job.close()
            os.fstat(release.target)
            assert sentinel.poll() is None
            cast(Any, signal).pidfd_send_signal(sentinel_fd, 0)
            assert _gone(child_fds, timeout=0.5), (
                "late lifeline close error stranded an escaped descendant"
            )
            assert job._stats is not None and job._stats.cleanup_succeeded
    finally:
        cast(Any, containment).os = original_os
        if resumer is not None:
            resumer.join(timeout=2)
        for descriptor in child_fds:
            try:
                cast(Any, signal).pidfd_send_signal(descriptor, cast(Any, signal).SIGKILL)
            except ProcessLookupError:
                pass
        if process is not None:
            if process.poll() is None and supervisor_fd is not None:
                try:
                    cast(Any, signal).pidfd_send_signal(supervisor_fd, cast(Any, signal).SIGKILL)
                except ProcessLookupError:
                    pass
            process.wait(timeout=3)
            if process.stdout is not None:
                process.stdout.close()
        assert _gone(child_fds)
        if sentinel.poll() is None:
            cast(Any, signal).pidfd_send_signal(sentinel_fd, cast(Any, signal).SIGKILL)
        sentinel.wait(timeout=3)
        deadline = time.monotonic() + 2
        while True:
            try:
                pid, _ = os.waitpid(-1, cast(Any, os).WNOHANG)
                if pid:
                    continue
                assert time.monotonic() < deadline
                time.sleep(0.01)
            except ChildProcessError:
                break
        for descriptor in [
            *child_fds,
            sentinel_fd,
            *([supervisor_fd] if supervisor_fd is not None else []),
        ]:
            os.close(descriptor)
        release.cleanup()


@pytest.mark.parametrize("error_number", [errno.EIO, errno.EINTR], ids=["eio", "eintr"])
@pytest.mark.parametrize("prefer", ["supervisor", "cgroup_scope"])
def test_late_lifeline_close_error_waits_for_real_escaped_descendant_cleanup(
    tmp_path: Path, error_number: int, prefer: str
) -> None:
    if prefer == "cgroup_scope":
        capability = probe_containment()
        if capability.mode != "cgroup_scope":
            pytest.skip(capability.reason)
    command = (
        "import runpy,sys;"
        "runpy.run_path(sys.argv[1])['_assert_lifeline_error_cleanup'](sys.argv[2],int(sys.argv[3]),sys.argv[4])"
    )
    process = subprocess.Popen(
        [
            sys.executable,
            "-B",
            "-c",
            command,
            str(Path(__file__).resolve()),
            str(tmp_path),
            str(error_number),
            prefer,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    fields = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
    before = int(fields[1]), int(fields[19])
    assert before[0] == os.getpid()
    descriptor = cast(Any, os).pidfd_open(process.pid)
    try:
        fields = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
        assert (int(fields[1]), int(fields[19])) == before
        output, _ = process.communicate(timeout=12)
        assert process.returncode == 0, output.decode("utf-8", errors="replace")
    finally:
        if process.poll() is None:
            cast(Any, signal).pidfd_send_signal(descriptor, cast(Any, signal).SIGKILL)
            process.wait(timeout=3)
        os.close(descriptor)


@pytest.mark.parametrize("error_number", [errno.EIO, errno.EINTR], ids=["eio", "eintr"])
@pytest.mark.parametrize("wait_outcome", ["success", "timeout", "status_error"])
def test_lifeline_close_error_preserves_primary_after_bounded_wait(
    monkeypatch: pytest.MonkeyPatch, error_number: int, wait_outcome: str
) -> None:
    from unittest.mock import Mock

    import comfyui_h3_context.adapters.posix_containment as containment

    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    primary = OSError(error_number, "late close failure")
    secondary = (
        subprocess.TimeoutExpired("owned supervisor", 4)
        if wait_outcome == "timeout"
        else RuntimeError("secondary status decode failure")
    )
    events: list[object] = []
    process = Mock()
    process.poll.return_value = None
    process.wait.return_value = 0
    monkeypatch.setattr(job, "process", process)
    job._pidfd = 777

    def close_lifeline() -> None:
        events.append("close")
        raise primary

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))
        if wait_outcome != "success":
            raise secondary
        process.poll.return_value = 0

    def scope() -> bool:
        events.append("scope")
        return False

    monkeypatch.setattr(job, "close_lifeline", close_lifeline)
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(
        signal, "pidfd_send_signal", lambda fd, sig: events.append(("kill", fd, sig))
    )
    monkeypatch.setattr(containment, "_close_descriptors", lambda fds: events.append(("fds", fds)))
    with pytest.raises(OSError) as caught:
        job.close()
    assert caught.value is primary
    assert events[:3] == ["close", ("wait", 4), "scope"]
    if wait_outcome != "success":
        assert ("kill", 777, cast(Any, signal).SIGKILL) in events
        assert caught.value.__context__ is secondary and caught.value.__cause__ is None
    else:
        assert ("kill", 777, cast(Any, signal).SIGKILL) not in events
        assert caught.value.__context__ is None
    assert job._pidfd is None and job._closed
    before = list(events)
    job.close()
    assert events == before


@pytest.mark.parametrize("failure", ["key", "abort"])
def test_forked_child_exception_cannot_emit_supervisor_status(
    tmp_path: Path,
    failure: str,
) -> None:
    import hashlib
    import json
    import os
    import select
    import shutil
    import subprocess
    import sys
    from pathlib import Path

    import comfyui_h3_context.adapters.posix_containment as containment
    import comfyui_h3_context.adapters.posix_exec_pin as pins
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    if sys.platform != "linux":
        pytest.skip("native isolated fork boundary")
    source = tmp_path / "child-refusal-tool"
    shutil.copyfile("/usr/bin/true", source)
    source.chmod(0o500)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    marker = tmp_path / "unexpected-child-cleanup"
    config_r, config_w = os.pipe()
    life_r, life_w = os.pipe()
    status_r, status_w = os.pipe()
    owned = [config_r, config_w, life_r, life_w, status_r, status_w]
    code = r"""
import os
import runpy
import sys
from pathlib import Path

entry = runpy.run_path(sys.argv[1])["supervise"]
namespace = entry.__globals__
parent = os.getpid()
real_prctl = namespace["_prctl"]
real_cleanup = namespace["_cleanup"]


class Abort(BaseException):
    pass


def prctl(option, value):
    if option == 1:
        if sys.argv[3] == "key":
            raise KeyError("unexpected child setup failure")
        raise Abort("unexpected child setup interrupt")
    return real_prctl(option, value)


def cleanup(owned, exits, usage):
    if os.getpid() != parent:
        Path(sys.argv[2]).write_bytes(b"unexpected child cleanup")
    return real_cleanup(owned, exits, usage)


namespace["_prctl"] = prctl
namespace["_cleanup"] = cleanup
raise SystemExit(entry(*(int(value) for value in sys.argv[4:])))
"""
    process = None
    try:
        with pins.pin_posix_executable(source, digest) as pin:
            observed = os.fstat(pin.fd)
            config = dict(
                schema="posix-tool-job/2",
                descriptors=[],
                environment=dict(_TOOL_ENVIRONMENT),
                cwd="/",
                argv=[str(source)],
                limits=containment.JobLimits(wall_seconds=1).to_config(),
                execution=dict(
                    mode=pin.mode,
                    identity=[
                        observed.st_dev,
                        observed.st_ino,
                        observed.st_size,
                        observed.st_mtime_ns,
                        observed.st_ctime_ns,
                    ],
                ),
            )
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-I",
                    "-S",
                    "-B",
                    "-c",
                    code,
                    str(Path(supervisor.__file__).absolute()),
                    str(marker),
                    failure,
                    str(config_r),
                    str(life_r),
                    str(status_w),
                    str(pin.fd),
                ],
                pass_fds=(config_r, life_r, status_w, pin.fd),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                close_fds=True,
                start_new_session=True,
            )
            for fd in (config_r, life_r, status_w):
                os.close(fd)
                owned.remove(fd)
            payload = json.dumps(config, allow_nan=False).encode("ascii")
            assert os.write(config_w, payload) == len(payload)
            os.close(config_w)
            owned.remove(config_w)
            _, stderr = process.communicate(timeout=6)
            assert process.returncode == 0, stderr.decode(errors="replace")
        assert not marker.exists(), "fork child entered the supervisor cleanup handler"
        os.set_blocking(status_r, False)
        reported = bytearray()
        while True:
            assert select.select([status_r], [], [], 0.5)[0], "status writer remained open"
            chunk = os.read(status_r, 4097)
            if not chunk:
                break
            reported.extend(chunk)
            assert len(reported) <= 8192, "unbounded supervisor status"
        value = json.loads(reported)
        assert set(value) == {
            "schema",
            "reason",
            "exit_code",
            "cleanup_succeeded",
            "limits_verified",
            "usage",
        }
        assert value["schema"] == "posix-tool-job/2"
        assert value["reason"] == "tool_exited"
        assert value["exit_code"] == 126
        assert value["cleanup_succeeded"] is True
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait(timeout=3)
        for fd in owned:
            os.close(fd)


@pytest.mark.parametrize("first_interrupt", ["close", "wait", "scope"])
def test_close_runs_every_cleanup_phase_and_preserves_first_interrupt(
    monkeypatch: pytest.MonkeyPatch,
    first_interrupt: str,
) -> None:
    import errno
    import importlib
    import os as real_os
    from unittest.mock import Mock

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pin_module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    close_abort, wait_abort, scope_abort, drain_abort = (
        Abort(name)
        for name in ("close interrupt", "wait interrupt", "scope interrupt", "drain interrupt")
    )
    expected = {"close": close_abort, "wait": wait_abort, "scope": scope_abort}[first_interrupt]
    lifeline, writer = real_os.pipe()
    status, status_writer = real_os.pipe()
    pidfd = real_os.dup(status)
    owned = [writer, status, pidfd]
    attempted: list[int] = []
    events: list[object] = []
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    process = Mock()
    process.poll.return_value = None
    process.wait.return_value = 0
    job.process = process
    job._lifeline, job._status, job._pidfd = writer, status, pidfd

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            events.append(("close", fd))
            real_os.close(fd)
            if fd == writer:
                assert job._lifeline is None
                if first_interrupt == "close":
                    raise close_abort
                raise OSError(errno.EIO, "released lifeline close failure")
            assert job._status is job._pidfd is None
            if fd == status:
                raise drain_abort

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))
        if first_interrupt in {"close", "wait"}:
            raise wait_abort
        raise RuntimeError("ordinary status failure")

    def scope() -> bool:
        events.append("scope")
        raise scope_abort

    def signal_owned(fd: int, number: int) -> None:
        assert fd == pidfd and number == cast(Any, signal).SIGKILL
        events.append("kill")

    def reap(timeout: float) -> int:
        events.append(("reap", timeout))
        process.returncode = 0
        return 0

    process.wait.side_effect = reap
    monkeypatch.setattr(module, "os", ClosingOS())
    monkeypatch.setattr(pin_module, "os", ClosingOS())
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(signal, "pidfd_send_signal", signal_owned)
    try:
        with pytest.raises(Abort) as caught:
            job.close()
        assert caught.value is expected
        assert attempted == owned
        assert events == [
            ("close", writer),
            ("wait", 4),
            "scope",
            "kill",
            ("reap", 2),
            ("close", status),
            ("close", pidfd),
        ]
        process.wait.assert_called_once_with(timeout=2)
        assert job._lifeline is job._status is job._pidfd is None and job._closed
        for fd in owned:
            with pytest.raises(OSError):
                real_os.fstat(fd)
        before = list(events)
        job.close()
        assert events == before
    finally:
        for fd in owned:
            if fd not in attempted:
                real_os.close(fd)
        real_os.close(lifeline)
        real_os.close(status_writer)


@pytest.mark.parametrize("error_number", [errno.EIO, errno.EINTR], ids=["eio", "eintr"])
def test_final_job_descriptors_are_detached_before_release_and_never_retried(
    monkeypatch: pytest.MonkeyPatch,
    error_number: int,
) -> None:
    import importlib
    import os as real_os

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pin_module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    status, writer = real_os.pipe()
    pidfd = real_os.dup(status)
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._status, job._pidfd = status, pidfd
    failure = OSError(error_number, "final descriptor close after release")
    attempted: list[int] = []
    reused: list[int] = []

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            assert job._status is job._pidfd is None
            attempted.append(fd)
            real_os.close(fd)
            if fd == status and not reused:
                replacement = real_os.open("/dev/null", real_os.O_RDONLY)
                if replacement != fd:
                    real_os.dup2(replacement, fd, inheritable=False)
                    real_os.close(replacement)
                reused.append(fd)
                raise failure

    monkeypatch.setattr(pin_module, "os", ClosingOS())
    try:
        with pytest.raises(OSError) as caught:
            job.close()
        assert caught.value is failure
        assert attempted == [status, pidfd]
        assert job._status is job._pidfd is None
        real_os.fstat(status)
        with pytest.raises(OSError):
            real_os.fstat(pidfd)
        job.close()
        assert attempted == [status, pidfd]
        real_os.fstat(status)
    finally:
        real_os.close(writer)
        for fd in (status, pidfd):
            if fd not in attempted:
                real_os.close(fd)
        for fd in reused:
            real_os.close(fd)


@pytest.mark.parametrize("fault_kind", ["dispatch_oserror", "dispatch_abort"])
def test_close_dispatch_failure_still_reaps_the_exact_live_supervisor(
    tmp_path: Path,
    fault_kind: str,
) -> None:
    import os
    import signal
    import subprocess
    import sys

    assert fault_kind.startswith("dispatch_")
    code = r"""
import ctypes
import errno
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import time
import comfyui_h3_context.adapters.posix_containment as containment
import comfyui_h3_context.adapters.posix_exec_pin as native

ns = runpy.run_path(sys.argv[1])
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0
fault = sys.argv[3]


class Abort(BaseException):
    pass


def identity(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return int(fields[1]), int(fields[19])


def admit(pid, parent):
    before = identity(pid)
    assert before[0] == parent
    fd = os.pidfd_open(pid)
    try:
        assert identity(pid) == before
        return fd
    except BaseException:
        os.close(fd)
        raise


source, digest = ns["_python"](Path(sys.argv[2]))
job = containment.PosixJob(
    containment.JobLimits(wall_seconds=10, max_processes=1), prefer="supervisor"
)
selected = (
    OSError(errno.EIO, "reported after real kill") if fault == "dispatch_oserror" else Abort(fault)
)
wait_error = RuntimeError("modeled status-read failure before emergency cleanup")
real_send = signal.pidfd_send_signal
process = None
real_poll = None
owner_fd = tool_fd = None
events = []
job_fds = []
sentinel = subprocess.Popen(
    [sys.executable, "-I", "-S", "-B", "-c", "import time; time.sleep(20)"], start_new_session=True
)
sentinel_fd = admit(sentinel.pid, os.getpid())
try:
    with native.pin_posix_executable(source, digest) as pin:
        process = job.spawn(
            pin,
            (
                str(source),
                "-I",
                "-S",
                "-B",
                "-c",
                "import os,time; print(os.getpid(),flush=True); time.sleep(20)",
            ), descriptors=(), environment={'PATH':'/usr/bin:/bin'}, cwd=os.getcwd(),
            stdout=subprocess.PIPE,
        )
        tool_pid = int(ns["_line"](process.stdout))
        tool_fd = admit(tool_pid, process.pid)
        owner_fd = admit(process.pid, os.getpid())
        job_fds = [job._lifeline, job._status, job._pidfd]
        assert all(fd is not None for fd in job_fds)
        real_send(owner_fd, signal.SIGSTOP)
        deadline = time.monotonic() + 1
        while True:
            state = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            if state in {"T", "t"}:
                break
            assert time.monotonic() < deadline
            time.sleep(0.001)

        def wait(timeout):
            assert timeout == 4
            events.append("bounded_wait")
            raise wait_error

        real_poll = process.poll
        poll_calls = 0

        def poll():
            global poll_calls
            poll_calls += 1
            events.append("poll")
            assert poll_calls == 1
            if fault == "poll_abort":
                raise selected
            assert real_poll() is None
            return None

        def dispatch(fd, number):
            assert fd == job._pidfd and number == signal.SIGKILL
            events.append("dispatch")
            # The exact stopped supervisor was alive; actually deliver SIGKILL before raising.
            real_send(fd, number)
            if fault.startswith("dispatch_"):
                raise selected

        job.wait = wait
        process.poll = poll
        signal.pidfd_send_signal = dispatch
        try:
            try:
                job.close()
            except BaseException as caught:
                assert caught is selected
            else:
                raise AssertionError("close discarded the emergency-phase error")
            # Do not call poll/wait first: close itself must already have reaped this exact owner.
            assert process.returncode == -signal.SIGKILL, "close skipped the mandatory reap"
            assert events == ["bounded_wait", "poll", "dispatch"]
            assert job._closed and job._lifeline is job._status is job._pidfd is None
            for fd in job_fds:
                try:
                    os.fstat(fd)
                except OSError as error:
                    assert error.errno == errno.EBADF
                else:
                    raise AssertionError("final job descriptor remained open")
            assert ns["_gone"]([tool_fd], timeout=1), "tool missed its parent-death teardown"
            assert sentinel.poll() is None
            real_send(sentinel_fd, 0)
            before = list(events)
            job.close()
            assert events == before
        finally:
            signal.pidfd_send_signal = real_send
            process.poll = real_poll
finally:
    signal.pidfd_send_signal = real_send
    if process is not None and real_poll is not None:
        process.poll = real_poll
    if tool_fd is not None:
        try:
            real_send(tool_fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if process is not None:
        if process.poll() is None and owner_fd is not None:
            try:
                real_send(owner_fd, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.wait(timeout=3)
        if process.stdout is not None:
            process.stdout.close()
    if sentinel.poll() is None:
        real_send(sentinel_fd, signal.SIGKILL)
    sentinel.wait(timeout=3)
    deadline = time.monotonic() + 2
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
            if pid:
                continue
            assert time.monotonic() < deadline
            time.sleep(0.01)
        except ChildProcessError:
            break
    for field in ("_lifeline", "_status", "_pidfd"):
        fd = getattr(job, field)
        if fd is not None:
            setattr(job, field, None)
            os.close(fd)
    for fd in [
        sentinel_fd,
        *([tool_fd] if tool_fd is not None else []),
        *([owner_fd] if owner_fd is not None else []),
    ]:
        os.close(fd)
"""
    process = subprocess.Popen(
        [
            sys.executable,
            "-B",
            "-c",
            code,
            str(Path(__file__).resolve()),
            str(tmp_path),
            fault_kind,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    before = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
    observed = int(before[1]), int(before[19])
    assert observed[0] == os.getpid()
    # CRITICAL: keep dynamic pidfd lookup for the Windows3.10 type-stub view.
    descriptor = getattr(os, "pidfd_open")(process.pid)  # noqa: B009
    try:
        after = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
        assert (int(after[1]), int(after[19])) == observed
        output, _ = process.communicate(timeout=12)
        assert process.returncode == 0, output.decode("utf-8", errors="replace")
    finally:
        if process.poll() is None:
            getattr(signal, "pidfd_send_signal")(descriptor, cast(Any, signal).SIGKILL)  # noqa: B009
            process.wait(timeout=3)
        os.close(descriptor)


def test_close_poll_abort_still_dispatches_and_reaps_the_exact_live_supervisor(
    tmp_path: Path,
) -> None:
    import os
    import signal
    import subprocess
    import sys

    fault_kind = "poll_abort"
    code = r"""
import ctypes
import errno
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import time
import comfyui_h3_context.adapters.posix_containment as containment
import comfyui_h3_context.adapters.posix_exec_pin as native

ns = runpy.run_path(sys.argv[1])
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0
fault = sys.argv[3]


class Abort(BaseException):
    pass


def identity(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return int(fields[1]), int(fields[19])


def admit(pid, parent):
    before = identity(pid)
    assert before[0] == parent
    fd = os.pidfd_open(pid)
    try:
        assert identity(pid) == before
        return fd
    except BaseException:
        os.close(fd)
        raise


source, digest = ns["_python"](Path(sys.argv[2]))
job = containment.PosixJob(
    containment.JobLimits(wall_seconds=10, max_processes=1), prefer="supervisor"
)
selected = (
    OSError(errno.EIO, "reported after real kill") if fault == "dispatch_oserror" else Abort(fault)
)
wait_error = RuntimeError("modeled status-read failure before emergency cleanup")
real_send = signal.pidfd_send_signal
process = None
real_poll = None
owner_fd = tool_fd = None
events = []
job_fds = []
sentinel = subprocess.Popen(
    [sys.executable, "-I", "-S", "-B", "-c", "import time; time.sleep(20)"], start_new_session=True
)
sentinel_fd = admit(sentinel.pid, os.getpid())
try:
    with native.pin_posix_executable(source, digest) as pin:
        process = job.spawn(
            pin,
            (
                str(source),
                "-I",
                "-S",
                "-B",
                "-c",
                "import os,time; print(os.getpid(),flush=True); time.sleep(20)",
            ), descriptors=(), environment={'PATH':'/usr/bin:/bin'}, cwd=os.getcwd(),
            stdout=subprocess.PIPE,
        )
        tool_pid = int(ns["_line"](process.stdout))
        tool_fd = admit(tool_pid, process.pid)
        owner_fd = admit(process.pid, os.getpid())
        job_fds = [job._lifeline, job._status, job._pidfd]
        assert all(fd is not None for fd in job_fds)
        real_send(owner_fd, signal.SIGSTOP)
        deadline = time.monotonic() + 1
        while True:
            state = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            if state in {"T", "t"}:
                break
            assert time.monotonic() < deadline
            time.sleep(0.001)

        def wait(timeout):
            assert timeout == 4
            events.append("bounded_wait")
            raise wait_error

        real_poll = process.poll
        poll_calls = 0

        def poll():
            global poll_calls
            poll_calls += 1
            events.append("poll")
            assert poll_calls == 1
            if fault == "poll_abort":
                raise selected
            assert real_poll() is None
            return None

        def dispatch(fd, number):
            assert fd == job._pidfd and number == signal.SIGKILL
            events.append("dispatch")
            # The exact stopped supervisor was alive; actually deliver SIGKILL before raising.
            real_send(fd, number)
            if fault.startswith("dispatch_"):
                raise selected

        job.wait = wait
        process.poll = poll
        signal.pidfd_send_signal = dispatch
        try:
            try:
                job.close()
            except BaseException as caught:
                assert caught is selected
            else:
                raise AssertionError("close discarded the emergency-phase error")
            # Do not call poll/wait first: close itself must already have reaped this exact owner.
            assert process.returncode == -signal.SIGKILL, "close skipped the mandatory reap"
            assert events == ["bounded_wait", "poll", "dispatch"]
            assert job._closed and job._lifeline is job._status is job._pidfd is None
            for fd in job_fds:
                try:
                    os.fstat(fd)
                except OSError as error:
                    assert error.errno == errno.EBADF
                else:
                    raise AssertionError("final job descriptor remained open")
            assert ns["_gone"]([tool_fd], timeout=1), "tool missed its parent-death teardown"
            assert sentinel.poll() is None
            real_send(sentinel_fd, 0)
            before = list(events)
            job.close()
            assert events == before
        finally:
            signal.pidfd_send_signal = real_send
            process.poll = real_poll
finally:
    signal.pidfd_send_signal = real_send
    if process is not None and real_poll is not None:
        process.poll = real_poll
    if tool_fd is not None:
        try:
            real_send(tool_fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if process is not None:
        if process.poll() is None and owner_fd is not None:
            try:
                real_send(owner_fd, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.wait(timeout=3)
        if process.stdout is not None:
            process.stdout.close()
    if sentinel.poll() is None:
        real_send(sentinel_fd, signal.SIGKILL)
    sentinel.wait(timeout=3)
    deadline = time.monotonic() + 2
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
            if pid:
                continue
            assert time.monotonic() < deadline
            time.sleep(0.01)
        except ChildProcessError:
            break
    for field in ("_lifeline", "_status", "_pidfd"):
        fd = getattr(job, field)
        if fd is not None:
            setattr(job, field, None)
            os.close(fd)
    for fd in [
        sentinel_fd,
        *([tool_fd] if tool_fd is not None else []),
        *([owner_fd] if owner_fd is not None else []),
    ]:
        os.close(fd)
"""
    process = subprocess.Popen(
        [
            sys.executable,
            "-B",
            "-c",
            code,
            str(Path(__file__).resolve()),
            str(tmp_path),
            fault_kind,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    before = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
    observed = int(before[1]), int(before[19])
    assert observed[0] == os.getpid()
    # CRITICAL: keep dynamic pidfd lookup for the Windows3.10 type-stub view.
    descriptor = getattr(os, "pidfd_open")(process.pid)  # noqa: B009
    try:
        after = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
        assert (int(after[1]), int(after[19])) == observed
        output, _ = process.communicate(timeout=12)
        assert process.returncode == 0, output.decode("utf-8", errors="replace")
    finally:
        if process.poll() is None:
            getattr(signal, "pidfd_send_signal")(descriptor, cast(Any, signal).SIGKILL)  # noqa: B009
            process.wait(timeout=3)
        os.close(descriptor)


def test_late_lifeline_abort_keeps_real_escaped_descendant_cleanup(
    tmp_path: Path,
) -> None:
    import os
    import signal
    import subprocess
    import sys

    code = r"""
import ctypes
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import threading
import time
import comfyui_h3_context.adapters.posix_containment as containment
import comfyui_h3_context.adapters.posix_exec_pin as native

ns = runpy.run_path(sys.argv[1])
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0


class Abort(BaseException):
    pass


def identity(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return int(fields[1]), int(fields[19])


def admit(pid, parent):
    before = identity(pid)
    assert before[0] == parent
    fd = os.pidfd_open(pid)
    try:
        assert identity(pid) == before
        return fd
    except BaseException:
        os.close(fd)
        raise


source, digest = ns["_python"](Path(sys.argv[2]))
job = containment.PosixJob(
    containment.JobLimits(wall_seconds=10, max_processes=3), prefer="supervisor"
)
release = ns["_ReleasedCloseError"]()
abort = Abort("released sole writer interrupted")
release.error = abort
real_os = containment.os
process = None
owner_fd = None
children = []
resumer = None
sentinel = subprocess.Popen(
    [sys.executable, "-I", "-S", "-B", "-c", "import time;time.sleep(20)"], start_new_session=True
)
sentinel_fd = admit(sentinel.pid, os.getpid())
try:
    with native.pin_posix_executable(source, digest) as pin:
        process = job.spawn(
            pin, (str(source), "-I", "-S", "-B", "-c", ns["TREE"]),
            descriptors=(), environment={'PATH':'/usr/bin:/bin'}, cwd=os.getcwd(),
            stdout=subprocess.PIPE
        )
        root, escaped = json.loads(ns["_line"](process.stdout))
        children.append(admit(root, process.pid))
        children.append(admit(escaped, root))
        owner_fd = admit(process.pid, os.getpid())
        release.target = job._lifeline
        assert release.target is not None
        signal.pidfd_send_signal(owner_fd, signal.SIGSTOP)

        def resume():
            time.sleep(0.1)
            try:
                signal.pidfd_send_signal(owner_fd, signal.SIGCONT)
            except ProcessLookupError:
                pass

        resumer = threading.Thread(target=resume)
        resumer.start()
        containment.os = release
        try:
            try:
                job.close()
            except Abort as caught:
                assert caught is abort
            else:
                raise AssertionError("close discarded its interrupt")
        finally:
            containment.os = real_os
        resumer.join(timeout=2)
        assert not resumer.is_alive()
        assert release.reused == release.target and release.attempts.count(release.target) == 1
        os.fstat(release.target)
        assert job._stats is not None and job._stats.cleanup_succeeded
        assert ns["_gone"](children, timeout=0.5), "interrupt stranded escaped descendants"
        assert sentinel.poll() is None
        signal.pidfd_send_signal(sentinel_fd, 0)
        job.close()
        os.fstat(release.target)
finally:
    containment.os = real_os
    if resumer is not None:
        resumer.join(timeout=2)
    for fd in children:
        try:
            signal.pidfd_send_signal(fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if process is not None:
        if process.poll() is None and owner_fd is not None:
            try:
                signal.pidfd_send_signal(owner_fd, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.wait(timeout=3)
        if process.stdout is not None:
            process.stdout.close()
    if sentinel.poll() is None:
        signal.pidfd_send_signal(sentinel_fd, signal.SIGKILL)
    sentinel.wait(timeout=3)
    deadline = time.monotonic() + 2
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
            if pid:
                continue
            assert time.monotonic() < deadline
            time.sleep(0.01)
        except ChildProcessError:
            break
    for fd in [*children, sentinel_fd, *([owner_fd] if owner_fd is not None else [])]:
        os.close(fd)
    release.cleanup()
"""
    process = subprocess.Popen(
        [sys.executable, "-B", "-c", code, str(Path(__file__).resolve()), str(tmp_path)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    before = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
    identity = int(before[1]), int(before[19])
    assert identity[0] == os.getpid()
    # CRITICAL: Windows3.10 stubs omit Linux pidfd APIs; retain dynamic lookup.
    descriptor = getattr(os, "pidfd_open")(process.pid)  # noqa: B009
    try:
        after = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
        assert (int(after[1]), int(after[19])) == identity
        output, _ = process.communicate(timeout=12)
        assert process.returncode == 0, output.decode("utf-8", errors="replace")
    finally:
        if process.poll() is None:
            getattr(signal, "pidfd_send_signal")(descriptor, cast(Any, signal).SIGKILL)  # noqa: B009
            process.wait(timeout=3)
        os.close(descriptor)


def test_active_caller_interrupt_survives_every_close_phase_interrupt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib
    import os as real_os
    from unittest.mock import Mock

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pins = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    primary = Abort("primary caller unwind")
    lifeline, writer = real_os.pipe()
    status, status_writer = real_os.pipe()
    pidfd = real_os.dup(status)
    owned = [writer, status, pidfd]
    attempted: list[int] = []
    events: list[object] = []
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._lifeline, job._status, job._pidfd = writer, status, pidfd
    process = Mock()
    process.poll.return_value = None
    process.wait.return_value = 0
    job.process = process

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            events.append(("close", fd))
            real_os.close(fd)
            if fd in {writer, status}:
                raise Abort("subordinate released close interrupt")

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))
        raise Abort("subordinate wait interrupt")

    def scope() -> bool:
        events.append("scope")
        raise Abort("subordinate scope interrupt")

    def send(fd: int, number: int) -> None:
        assert fd == pidfd and number == cast(Any, signal).SIGKILL
        events.append("kill")

    def reap(timeout: float) -> int:
        events.append(("reap", timeout))
        return 0

    process.wait.side_effect = reap
    monkeypatch.setattr(module, "os", ClosingOS())
    monkeypatch.setattr(pins, "os", ClosingOS())
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(signal, "pidfd_send_signal", send)
    try:
        with pytest.raises(Abort) as caught:
            try:
                raise primary
            finally:
                job.close()
        assert caught.value is primary
        assert attempted == owned
        assert events == [
            ("close", writer),
            ("wait", 4),
            "scope",
            "kill",
            ("reap", 2),
            ("close", status),
            ("close", pidfd),
        ]
        process.wait.assert_called_once_with(timeout=2)
        assert job._lifeline is job._status is job._pidfd is None
        before = list(events)
        job.close()
        assert events == before
    finally:
        for fd in owned:
            if fd not in attempted:
                real_os.close(fd)
        real_os.close(lifeline)
        real_os.close(status_writer)


def test_ordinary_scope_failure_still_kills_and_reaps_the_owned_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib
    import os as real_os
    from unittest.mock import Mock

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pins = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    scope_error = RuntimeError("ordinary scope teardown failure")
    reader, writer = real_os.pipe()
    status, status_writer = real_os.pipe()
    pidfd = real_os.dup(status)
    owned = [writer, status, pidfd]
    attempted: list[int] = []
    events: list[object] = []
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._lifeline, job._status, job._pidfd = writer, status, pidfd
    process = Mock()
    process.poll.return_value = None
    job.process = process

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            events.append(("close", fd))
            real_os.close(fd)

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))

    def scope() -> bool:
        events.append("scope")
        raise scope_error

    def send(fd: int, number: int) -> None:
        assert fd == pidfd and number == cast(Any, signal).SIGKILL
        events.append("kill")

    def reap(timeout: float) -> int:
        events.append(("reap", timeout))
        process.returncode = 0
        return 0

    process.wait.side_effect = reap
    monkeypatch.setattr(module, "os", ClosingOS())
    monkeypatch.setattr(pins, "os", ClosingOS())
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(signal, "pidfd_send_signal", send)
    try:
        with pytest.raises(RuntimeError) as caught:
            job.close()
        assert caught.value is scope_error
        assert events == [
            ("close", writer),
            ("wait", 4),
            "scope",
            "kill",
            ("reap", 2),
            ("close", status),
            ("close", pidfd),
        ]
        process.wait.assert_called_once_with(timeout=2)
        assert attempted == owned
        assert job._closed and job._lifeline is job._status is job._pidfd is None
        for fd in owned:
            with pytest.raises(OSError):
                real_os.fstat(fd)
        before = list(events)
        job.close()
        assert events == before
    finally:
        for fd in owned:
            if fd not in attempted:
                real_os.close(fd)
        real_os.close(reader)
        real_os.close(status_writer)


@pytest.mark.parametrize("final_ordinary", [False, True])
def test_ordinary_scope_error_wins_when_the_required_reap_also_fails(
    monkeypatch: pytest.MonkeyPatch,
    final_ordinary: bool,
) -> None:
    import importlib
    import os as real_os
    from unittest.mock import Mock

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pins = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    scope_error = RuntimeError("first ordinary scope failure")
    reap_error = ValueError("later ordinary reap failure")
    final_error = RuntimeError("final descriptor ordinary failure")
    reader, writer = real_os.pipe()
    status, status_writer = real_os.pipe()
    pidfd = real_os.dup(status)
    owned = [writer, status, pidfd]
    attempted: list[int] = []
    events: list[object] = []
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._lifeline, job._status, job._pidfd = writer, status, pidfd
    process = Mock()
    process.poll.return_value = None
    job.process = process

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            events.append(("close", fd))
            real_os.close(fd)
            if final_ordinary and fd == status:
                raise final_error

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))

    def scope() -> bool:
        events.append("scope")
        raise scope_error

    def send(fd: int, number: int) -> None:
        assert fd == pidfd and number == cast(Any, signal).SIGKILL
        events.append("kill")

    def reap(timeout: float) -> int:
        events.append(("reap", timeout))
        raise reap_error

    process.wait.side_effect = reap
    monkeypatch.setattr(module, "os", ClosingOS())
    monkeypatch.setattr(pins, "os", ClosingOS())
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(signal, "pidfd_send_signal", send)
    try:
        with pytest.raises(RuntimeError) as caught:
            job.close()
        # Preserve the final non-OSError drain's native replacement priority (R23/R24).
        assert caught.value is (final_error if final_ordinary else scope_error)
        assert events == [
            ("close", writer),
            ("wait", 4),
            "scope",
            "kill",
            ("reap", 2),
            ("close", status),
            ("close", pidfd),
        ]
        process.wait.assert_called_once_with(timeout=2)
        assert attempted == owned
        assert job._closed and job._lifeline is job._status is job._pidfd is None
        for fd in owned:
            with pytest.raises(OSError):
                real_os.fstat(fd)
        before = list(events)
        job.close()
        assert events == before
    finally:
        for fd in owned:
            if fd not in attempted:
                real_os.close(fd)
        real_os.close(reader)
        real_os.close(status_writer)


def test_close_abort_still_waits_before_releasing_job_ownership(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from unittest.mock import Mock

    import comfyui_h3_context.adapters.posix_containment as containment

    class Abort(BaseException):
        pass

    abort = Abort("caller aborted while closing the lifeline")
    events: list[object] = []
    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    process = Mock()
    process.poll.return_value = None
    monkeypatch.setattr(job, "process", process)
    job._pidfd = 777
    job._status = 778

    def close_lifeline() -> None:
        events.append("close")
        raise abort

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))
        process.poll.return_value = 0

    def scope() -> bool:
        events.append("scope")
        return False

    monkeypatch.setattr(job, "close_lifeline", close_lifeline)
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(
        signal, "pidfd_send_signal", lambda fd, sig: events.append(("kill", fd, sig))
    )
    monkeypatch.setattr(containment, "_close_descriptors", lambda fds: events.append(("fds", fds)))
    with pytest.raises(Abort) as caught:
        job.close()
    assert caught.value is abort
    assert events == ["close", ("wait", 4), "scope", ("fds", [778, 777])]
    process.wait.assert_not_called()
    assert job._pidfd is None and job._status is None and job._closed
    before = list(events)
    job.close()
    assert events == before


def test_wait_abort_is_not_masked_by_lifeline_close_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from unittest.mock import Mock

    import comfyui_h3_context.adapters.posix_containment as containment

    class Abort(BaseException):
        pass

    abort = Abort("caller aborted during the bounded supervisor wait")
    close_error = OSError(errno.EIO, "late close failure before caller abort")
    events: list[object] = []
    job = containment.PosixJob(JobLimits(), prefer="supervisor")
    process = Mock()
    process.poll.return_value = None

    def reap(timeout: float) -> int:
        events.append(("reap", timeout))
        return 0

    process.wait.side_effect = reap
    monkeypatch.setattr(job, "process", process)
    job._pidfd = 777
    job._status = 778

    def close_lifeline() -> None:
        events.append("close")
        raise close_error

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))
        raise abort

    def scope() -> bool:
        events.append("scope")
        return False

    monkeypatch.setattr(job, "close_lifeline", close_lifeline)
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(
        signal, "pidfd_send_signal", lambda fd, sig: events.append(("kill", fd, sig))
    )
    monkeypatch.setattr(containment, "_close_descriptors", lambda fds: events.append(("fds", fds)))
    with pytest.raises(Abort) as caught:
        job.close()
    assert caught.value is abort
    assert events == [
        "close",
        ("wait", 4),
        "scope",
        ("kill", 777, cast(Any, signal).SIGKILL),
        ("reap", 2),
        ("fds", [778, 777]),
    ]
    process.wait.assert_called_once_with(timeout=2)
    assert job._pidfd is None and job._status is None and job._closed
    before = list(events)
    job.close()
    assert events == before


@pytest.mark.parametrize("case", ["forced", "unreaped", "scope_retry", "pin_retry"])
def test_preconfig_scope_fallback_requires_auto_reaped_owner_and_sets_exact_reason(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    import hashlib
    import importlib
    import os as real_os
    import shutil
    import signal as real_signal
    import subprocess as real_subprocess
    import sys
    import time
    from contextlib import contextmanager
    from types import SimpleNamespace

    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    native = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    source = tmp_path / "scope-model-tool"
    shutil.copyfile("/usr/bin/true", source)
    source.chmod(0o500)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    failure = RuntimeError("modeled preconfig admission refusal")
    launches: list[tuple[str, ...]] = []
    processes: list[Any] = []
    admissions: list[bool] = []
    validations = 0
    stopped = False
    monkeypatch.setattr(
        containment,
        "probe_containment",
        lambda: containment.ContainmentCapability("cgroup_scope", "modeled_scope_candidate"),
    )
    job = containment.PosixJob(
        containment.JobLimits(wall_seconds=1),
        prefer="cgroup_scope" if case == "forced" else "auto",
    )
    real_close_job = job.close

    with native.pin_posix_executable(source, digest) as pin:

        class ObservedPin:
            path, fd, mode = pin.path, pin.fd, pin.mode

            def validate(self) -> None:
                nonlocal validations
                validations += 1
                pin.validate()
                if case == "pin_retry" and validations == 2:
                    raise failure

        @contextmanager
        def helper(name: str) -> Iterator[Any]:
            assert name == "systemd-run"
            yield SimpleNamespace(fd=pin.fd, exec_path=pin.exec_path, validate=pin.validate)

        class Spawn:
            def __getattr__(self, name: str) -> object:
                return getattr(real_subprocess, name)

            def Popen(self, command: tuple[str, ...], **kwargs: Any) -> Any:
                launches.append(command)
                assert len(launches) <= 2, "preconfig fallback repeated"
                if len(launches) == 1:
                    prefix = (
                        pin.exec_path,
                        *containment.cgroup_prefix(job._unit, job.limits)[1:],
                    )
                    assert command[: len(prefix)] == prefix
                    plain = command[len(prefix) :]
                else:
                    assert case in {"scope_retry", "pin_retry"}
                    plain = command
                assert plain[0] == sys.executable and plain[1:4] == ("-I", "-S", "-B")
                process = real_subprocess.Popen(plain, **kwargs)
                processes.append(process)
                return process

        def admit_scope() -> None:
            nonlocal stopped
            admissions.append(True)
            assert len(admissions) == 1
            assert job.process is processes[0] and job._pidfd is not None
            if case == "unreaped":
                # Hold this exact admitted child alive so poll cannot incidentally reap it.
                # CRITICAL: dynamic lookup preserves Windows3.10 stubs without pidfd APIs.
                getattr(real_signal, "pidfd_send_signal")(  # noqa: B009
                    job._pidfd, cast(Any, real_signal).SIGSTOP
                )
                deadline = time.monotonic() + 1
                while True:
                    state = (
                        Path(f"/proc/{job.process.pid}/stat")
                        .read_text()
                        .rsplit(")", 1)[1]
                        .split()[0]
                    )
                    if state in {"T", "t"}:
                        break
                    assert time.monotonic() < deadline, "owned supervisor did not stop"
                    time.sleep(0.001)
                stopped = True
            if case != "pin_retry":
                raise failure

        try:
            with monkeypatch.context() as patch:
                patch.setattr(containment, "subprocess", Spawn())
                patch.setattr(containment, "pin_system_helper", helper)
                patch.setattr(job, "_admit_scope", admit_scope)
                if case == "unreaped":
                    patch.setattr(job, "close", lambda: None)
                if case in {"forced", "unreaped"}:
                    with pytest.raises(RuntimeError) as caught:
                        job.spawn(ObservedPin(), (str(source),), **_context())
                    assert caught.value is failure and len(launches) == 1
                    assert job.mode == "cgroup_scope"
                    if case == "unreaped":
                        assert stopped and processes[0].poll() is None
                    else:
                        assert processes[0].returncode is not None
                else:
                    process = job.spawn(ObservedPin(), (str(source),), **_context())
                    assert len(launches) == 2 and process is processes[1]
                    assert processes[0].returncode is not None
                    assert job.mode == "supervisor" and job.reason == "cgroup_scope_unavailable"
                    stats = job.wait(timeout=3)
                    assert stats.cleanup_succeeded and stats.exit_code == 0
                    job.close()
                assert admissions == [True]
        finally:
            # Restore the real close before cleaning only our exact supervisor owner.
            if stopped and job._pidfd is not None:
                try:
                    getattr(real_signal, "pidfd_send_signal")(  # noqa: B009
                        job._pidfd, cast(Any, real_signal).SIGCONT
                    )
                except ProcessLookupError:
                    pass
            try:
                real_close_job()
            except (OSError, RuntimeError, TimeoutError, real_subprocess.TimeoutExpired):
                pass
            for process in processes:
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=3)
            for field in ("_lifeline", "_status", "_pidfd"):
                fd = getattr(job, field)
                if fd is not None:
                    setattr(job, field, None)
                    real_os.close(fd)


@pytest.mark.parametrize("cleanup_kind", ["abort", "ordinary", "oserror"])
@pytest.mark.parametrize("primary_abort", [False, True])
def test_spawn_cleanup_interrupt_drains_transferred_job_after_real_popen(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    primary_abort: bool,
    cleanup_kind: str,
) -> None:
    import hashlib
    import importlib
    import os as real_os
    import shutil

    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pin_module = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")

    class Abort(BaseException):
        pass

    primary = (
        Abort("primary startup interrupt") if primary_abort else RuntimeError("startup failed")
    )
    cleanup_error: BaseException
    if cleanup_kind == "abort":
        cleanup_error = Abort("pending descriptor cleanup interrupt")
    elif cleanup_kind == "ordinary":
        cleanup_error = ValueError("pending descriptor cleanup ordinary error")
    else:
        assert cleanup_kind == "oserror"
        cleanup_error = OSError(errno.EIO, "pending descriptor cleanup OS error")
    expected = primary if primary_abort or cleanup_kind == "oserror" else cleanup_error
    path = tmp_path / "tool"
    shutil.copyfile("/usr/bin/true", path)
    path.chmod(0o500)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    job = containment.PosixJob(containment.JobLimits(wall_seconds=1), prefer="supervisor")
    active: dict[int, int] = {}
    acquired: list[tuple[int, int]] = []
    attempts: list[tuple[int, int]] = []
    duplicates: list[int] = []
    pairs: list[tuple[int, int]] = []
    sentinel: list[int] = []
    sentinel_open = False
    close_calls: list[bool] = []
    real_close_job = job.close

    def register(fd: int) -> int:
        assert fd not in active
        generation = len(acquired)
        active[fd] = generation
        acquired.append((fd, generation))
        return fd

    class OwnedOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def pipe2(self, flags: int) -> tuple[int, int]:
            # CRITICAL: dynamic lookup keeps Linux-only APIs valid with Windows3.10 stubs.
            pair: tuple[int, int] = getattr(real_os, "pipe2")(flags)  # noqa: B009
            pairs.append(pair)
            for fd in pair:
                register(fd)
            return pair

        def pidfd_open(self, pid: int) -> int:
            return register(getattr(real_os, "pidfd_open")(pid))  # noqa: B009

        def close(self, fd: int) -> None:
            nonlocal sentinel_open
            generation = active.pop(fd, None)
            if generation is None:
                duplicates.append(fd)
                # A pre-fix numeric retry really closes our replacement, never another owner.
                if sentinel_open and fd == sentinel[0]:
                    real_os.close(fd)
                    sentinel_open = False
                return
            attempts.append((fd, generation))
            real_os.close(fd)
            if fd == pairs[0][1] and not sentinel:
                replacement = real_os.open("/dev/null", real_os.O_RDONLY)
                if replacement != fd:
                    real_os.dup2(replacement, fd, inheritable=False)
                    real_os.close(replacement)
                sentinel.append(fd)
                sentinel_open = True
                raise cleanup_error

    def fail_after_transfer(fd: int, payload: bytes) -> None:
        assert len(pairs) == 3 and fd == pairs[0][1] and payload
        assert job.process is not None and job.process.returncode is None
        assert job._lifeline == pairs[1][1] and job._status == pairs[2][0]
        assert job._pidfd is not None and job._pidfd in active
        assert len(acquired) == 7
        raise primary

    def close_job() -> None:
        close_calls.append(True)
        real_close_job()

    with pin_module.pin_posix_executable(path, digest) as pin:
        try:
            with monkeypatch.context() as patch:
                owned_os = OwnedOS()
                patch.setattr(containment, "os", owned_os)
                patch.setattr(pin_module, "os", owned_os)
                patch.setattr(containment, "_write_config", fail_after_transfer)
                patch.setattr(job, "close", close_job)
                with pytest.raises(type(expected)) as caught:
                    job.spawn(pin, (str(path),), **_context())
                assert caught.value is expected
                assert close_calls == [True]
                # No wait/poll in the assertion: cleanup itself must already have reaped it.
                assert job.process is not None and job.process.returncode is not None
                assert job._lifeline is job._status is job._pidfd is None
                assert job._closed and not active and not duplicates
                assert len(attempts) == len(acquired) == len(set(attempts)) == 7
                assert set(attempts) == set(acquired)
                assert sentinel_open
                real_os.fstat(sentinel[0])
                before = list(attempts)
                job.close()
                assert attempts == before
                real_os.fstat(sentinel[0])
        finally:
            # Patches are restored before cleaning a RED. No config bytes were sent, so
            # this exact child supervisor cannot have forked a tool or descendants.
            if job.process is not None:
                if job.process.poll() is None:
                    job.process.kill()
                job.process.wait(timeout=3)
            for fd in tuple(active):
                real_os.close(fd)
                del active[fd]
            job._lifeline = job._status = job._pidfd = None
            if sentinel_open:
                real_os.close(sentinel[0])


def test_status_producer_honors_the_exact_encoded_byte_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import errno
    import json
    import os as real_os
    import sys

    import comfyui_h3_context.adapters.posix_containment as containment
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    if sys.platform != "linux":
        pytest.skip("native protocol pipes")
    expected = dict(
        schema="posix-tool-job/2",
        reason="startup_failed",
        exit_code=None,
        cleanup_succeeded=False,
        limits_verified=False,
        usage=dict(cpu_seconds=0.0, max_rss_kib=0.0),
    )
    encoded = json.dumps(expected, allow_nan=False, separators=(",", ":")).encode("ascii")
    config = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment=dict(_TOOL_ENVIRONMENT),
        cwd="/",
        argv=["unused-refused-tool"],
        limits=containment.JobLimits().to_config(),
        execution=dict(mode="fd_verified", identity=[0, 1, 1, 0, 0]),
    )
    config_bytes = json.dumps(config, allow_nan=False).encode("ascii")

    def refuse_before_fork(option: int, value: int) -> None:
        assert (option, value) == (4, 0)
        raise OSError(errno.EPERM, "isolated pre-fork refusal")

    monkeypatch.setattr(supervisor, "_prctl", refuse_before_fork)
    for cap in (len(encoded), len(encoded) - 1):
        config_r, config_w = real_os.pipe()
        life_r, life_w = real_os.pipe()
        status_r, status_w = real_os.pipe()
        executable = real_os.open("/dev/null", real_os.O_RDONLY)
        owned = [config_r, config_w, life_r, life_w, status_r, status_w, executable]
        writes: list[bytes] = []

        # This owner is consumed synchronously before the next cap iteration.
        class ProtocolOS:
            def __getattr__(self, name: str) -> object:
                return getattr(real_os, name)

            def close(self, fd: int) -> None:
                owned.remove(fd)  # noqa: B023
                real_os.close(fd)

            def fork(self) -> int:
                raise AssertionError("the refused supervisor must not fork")

            def write(self, fd: int, payload: bytes) -> int:
                assert fd == status_w  # noqa: B023
                assert not real_os.get_blocking(fd)
                writes.append(bytes(payload))  # noqa: B023
                return real_os.write(fd, payload)

        monkeypatch.setattr(supervisor, "os", ProtocolOS())
        monkeypatch.setattr(supervisor, "STATUS_LIMIT", cap)
        try:
            assert real_os.write(config_w, config_bytes) == len(config_bytes)
            real_os.close(config_w)
            owned.remove(config_w)
            assert supervisor.supervise(config_r, life_r, status_w, executable) == 1
            real_os.close(status_w)
            owned.remove(status_w)
            reported = real_os.read(status_r, len(encoded) + 1)
            assert writes == ([encoded] if cap == len(encoded) else [])
            assert reported == (encoded if cap == len(encoded) else b"")
            if reported:
                assert json.loads(reported) == expected
        finally:
            for fd in owned:
                real_os.close(fd)


@pytest.mark.parametrize("origin", ["lifeline", "wait"])
def test_nested_scope_descriptor_oserror_preserves_the_earlier_ordinary_close_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    origin: str,
) -> None:
    import errno
    import importlib
    import os as real_os
    import stat
    from unittest.mock import Mock

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pins = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    scope = tmp_path / "modeled-cgroup"
    scope.mkdir(mode=0o700)
    (scope / "cgroup.kill").write_bytes(b"")
    (scope / "cgroup.events").write_text("populated 0\n", encoding="ascii")
    identity = scope.stat()
    primary = RuntimeError("earlier ordinary " + origin + " error")
    secondary = OSError(errno.EIO, "scope directory close after release")
    reader, writer = real_os.pipe()
    status, status_writer = real_os.pipe()
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._lifeline, job._status = writer, status
    job._cgroup = scope
    job._cgroup_identity = identity.st_dev, identity.st_ino
    process = Mock()
    process.poll.return_value = 0
    job.process = process
    lifeline_closed = False
    status_closed = False
    scope_closed: list[int] = []
    reused: list[int] = []

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            nonlocal lifeline_closed, status_closed
            directory = stat.S_ISDIR(real_os.fstat(fd).st_mode)
            real_os.close(fd)
            if directory:
                scope_closed.append(fd)
                replacement = real_os.open("/dev/null", real_os.O_RDONLY)
                if replacement != fd:
                    real_os.dup2(replacement, fd, inheritable=False)
                    real_os.close(replacement)
                reused.append(fd)
                raise secondary
            if fd == writer and not lifeline_closed:
                lifeline_closed = True
                if origin == "lifeline":
                    raise primary
            elif fd == status:
                status_closed = True

    def wait(timeout: float) -> None:
        assert timeout == 4
        if origin == "wait":
            raise primary

    proxy = ClosingOS()
    monkeypatch.setattr(module, "os", proxy)
    monkeypatch.setattr(pins, "os", proxy)
    monkeypatch.setattr(job, "wait", wait)
    try:
        with pytest.raises(RuntimeError) as caught:
            job.close()
        assert caught.value is primary
        assert lifeline_closed and status_closed and len(scope_closed) == 1
        assert job._scope_teardown_done
        assert (scope / "cgroup.kill").read_bytes() == b"1\n"
        assert job._lifeline is job._status is job._pidfd is None
        for fd in reused:
            real_os.fstat(fd)
        with pytest.raises(OSError):
            real_os.fstat(status)
        job.close()
        assert len(scope_closed) == 1
        for fd in reused:
            real_os.fstat(fd)
    finally:
        if not lifeline_closed:
            real_os.close(writer)
        if not status_closed:
            real_os.close(status)
        for fd in reused:
            real_os.close(fd)
        real_os.close(reader)
        real_os.close(status_writer)


def test_final_ordinary_descriptor_error_replaces_the_active_ordinary_close_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib
    import os as real_os
    import sys

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pins = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    primary = RuntimeError("earlier ordinary lifeline error")
    final_error = RuntimeError("later ordinary final descriptor error")
    reader, writer = real_os.pipe()
    status, status_writer = real_os.pipe()
    attempted: list[int] = []
    reused: list[int] = []
    active_at_status: list[BaseException | None] = []
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._lifeline, job._status = writer, status

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            real_os.close(fd)
            if fd == writer:
                assert job._lifeline is None
                raise primary
            assert fd == status and job._status is job._pidfd is None
            active_at_status.append(sys.exc_info()[1])
            replacement = real_os.open("/dev/null", real_os.O_RDONLY)
            if replacement != fd:
                real_os.dup2(replacement, fd, inheritable=False)
                real_os.close(replacement)
            reused.append(fd)
            raise final_error

    monkeypatch.setattr(module, "os", ClosingOS())
    monkeypatch.setattr(pins, "os", ClosingOS())
    try:
        with pytest.raises(RuntimeError) as caught:
            job.close()
        assert caught.value is final_error
        assert active_at_status == [primary]
        assert attempted == [writer, status]
        assert job._closed and job._lifeline is job._status is job._pidfd is None
        with pytest.raises(OSError):
            real_os.fstat(writer)
        real_os.fstat(status)
        job.close()
        assert attempted == [writer, status]
        real_os.fstat(status)
    finally:
        for fd in (writer, status):
            if fd not in attempted:
                real_os.close(fd)
        for fd in reused:
            real_os.close(fd)
        real_os.close(reader)
        real_os.close(status_writer)


@pytest.mark.parametrize("faults", ["dispatch_reap", "poll_dispatch"])
def test_emergency_cleanup_preserves_the_first_ordinary_error_and_attempts_one_reap(
    monkeypatch: pytest.MonkeyPatch,
    faults: str,
) -> None:
    import importlib
    import os as real_os
    import subprocess
    from unittest.mock import Mock

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    pins = importlib.import_module("comfyui_h3_context.adapters.posix_exec_pin")
    poll_error = RuntimeError("first ordinary poll error")
    dispatch_error = ValueError("ordinary dispatch error")
    reap_error = subprocess.TimeoutExpired("modeled owned process", 2)
    first_error = dispatch_error if faults == "dispatch_reap" else poll_error
    reader, writer = real_os.pipe()
    status, status_writer = real_os.pipe()
    pidfd = real_os.dup(status)
    owned = [writer, status, pidfd]
    attempted: list[int] = []
    events: list[object] = []
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._lifeline, job._status, job._pidfd = writer, status, pidfd
    process = Mock()
    job.process = process

    class ClosingOS:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def close(self, fd: int) -> None:
            attempted.append(fd)
            events.append(("close", fd))
            if fd == writer:
                assert job._lifeline is None
            else:
                assert job._status is job._pidfd is None
            real_os.close(fd)

    def wait(timeout: float) -> None:
        events.append(("wait", timeout))

    def scope() -> bool:
        events.append("scope")
        return True

    def poll() -> None:
        events.append("poll")
        if faults == "poll_dispatch":
            raise poll_error

    def send(fd: int, number: int) -> None:
        assert fd == pidfd and number == cast(Any, signal).SIGKILL
        events.append("kill")
        raise dispatch_error

    def reap(timeout: float) -> int:
        events.append(("reap", timeout))
        if faults == "dispatch_reap":
            raise reap_error
        process.returncode = 0
        return 0

    process.poll.side_effect = poll
    process.wait.side_effect = reap
    monkeypatch.setattr(module, "os", ClosingOS())
    monkeypatch.setattr(pins, "os", ClosingOS())
    monkeypatch.setattr(job, "wait", wait)
    monkeypatch.setattr(job, "_teardown_scope", scope)
    monkeypatch.setattr(signal, "pidfd_send_signal", send)
    try:
        with pytest.raises(type(first_error)) as caught:
            job.close()
        assert caught.value is first_error
        assert events == [
            ("close", writer),
            ("wait", 4),
            "scope",
            "poll",
            "kill",
            ("reap", 2),
            ("close", status),
            ("close", pidfd),
        ]
        process.wait.assert_called_once_with(timeout=2)
        assert attempted == owned
        assert job._closed and job._lifeline is job._status is job._pidfd is None
        for fd in owned:
            with pytest.raises(OSError):
                real_os.fstat(fd)
        before = list(events)
        job.close()
        assert events == before
    finally:
        for fd in owned:
            if fd not in attempted:
                real_os.close(fd)
        real_os.close(reader)
        real_os.close(status_writer)


# The job context (13j): what the tool receives is exactly what the job names.
_CONTEXT_REPORT = (
    "import json,os,sys\n"
    "def is_open(number):\n"
    "    try: os.fstat(number)\n"
    "    except OSError: return False\n"
    "    return True\n"
    "listed,unlisted=int(sys.argv[1]),int(sys.argv[2])\n"
    "seen=[is_open(listed),is_open(unlisted)]\n"
    "data=open(f'/proc/self/fd/{listed}','rb').read().decode()\n"
    "print(json.dumps(dict(seen=seen,data=data,env=dict(os.environ),cwd=os.getcwd())))\n"
)


@pytest.mark.parametrize("mode", ["supervisor", "cgroup_scope"])
def test_the_tool_receives_only_the_listed_context(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    import fcntl

    capability = probe_containment()
    if mode == "cgroup_scope" and capability.mode != "cgroup_scope":
        pytest.skip(capability.reason)
    monkeypatch.setenv("H3_JOB_SENTINEL", "server-secret")
    path, digest = _python(tmp_path)
    work = tmp_path / "job"
    work.mkdir(mode=0o700)
    held = tmp_path / "input.bin"
    held.write_bytes(b"held-input")
    # High numbers, so the tool's own opens cannot take them over and answer for them.
    opened = os.open(held, os.O_RDONLY)
    listed = fcntl.fcntl(opened, fcntl.F_DUPFD_CLOEXEC, 100)
    unlisted = fcntl.fcntl(opened, fcntl.F_DUPFD, 110)
    os.close(opened)
    environment = {"LC_ALL": "C", "H3_JOB_ROW": "listed"}
    limits = JobLimits(address_space_bytes=2**34, memory_bytes=2**30, tasks=16)
    try:
        with pin_posix_executable(path, digest) as pin, open_job(limits, prefer=mode) as job:
            process = job.spawn(
                pin,
                (str(path), "-I", "-S", "-B", "-c", _CONTEXT_REPORT, str(listed), str(unlisted)),
                descriptors=(listed,),
                environment=environment,
                cwd=work,
                stdout=subprocess.PIPE,
            )
            stats = job.wait(timeout=10)
            assert process.stdout is not None
            with process.stdout:
                seen = json.loads(process.stdout.read())
    finally:
        os.close(listed)
        os.close(unlisted)
    assert stats.exit_code == 0 and stats.cleanup_succeeded
    assert seen == dict(seen=[True, False], data="held-input", env=environment, cwd=str(work))
    assert stats.limits_verified is True
    assert stats.peak_committed_bytes > 0


def test_a_job_without_a_memory_limit_is_not_reported_as_verified(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = _python(tmp_path)
    limits = JobLimits(memory_bytes=2**30)
    with pin_posix_executable(path, digest) as pin, open_job(limits, prefer="supervisor") as job:
        job.spawn(pin, (str(path), "-I", "-S", "-B", "-c", "pass"), **_context())
        stats = job.wait(timeout=10)
    assert stats.exit_code == 0 and stats.limits_verified is False


def test_a_closed_descriptor_is_refused_before_anything_starts(tmp_path: Path) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    path, digest = _python(tmp_path)
    import fcntl

    # A high number: a low one would be taken again by whatever the spawn opens first.
    opened = os.open(os.devnull, os.O_RDONLY)
    closed = fcntl.fcntl(opened, fcntl.F_DUPFD_CLOEXEC, 200)
    os.close(opened)
    os.close(closed)
    with pin_posix_executable(path, digest) as pin:
        for descriptors, expected in (((closed,), OSError), ((pin.fd,), ValueError)):
            with open_job(JobLimits(), prefer="supervisor") as job:
                with pytest.raises(expected):
                    job.spawn(
                        pin, (str(path),), descriptors=descriptors, environment={}, cwd=tmp_path
                    )
                assert job.process is None


@pytest.mark.parametrize("read_back", ["true", "different"])
def test_the_tool_child_reports_only_limits_it_read_back(tmp_path: Path, read_back: str) -> None:
    if sys.platform != "linux":
        pytest.skip("native Linux boundary")
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    path, digest = _python(tmp_path)
    code = (
        "import json,os,resource,runpy,sys,types\n"
        "entry=runpy.run_path(sys.argv[1])['_tool_child']\n"
        "if sys.argv[5]=='different':\n"
        "    names={n:getattr(resource,n) for n in dir(resource) if not n.startswith('__')}\n"
        "    names['getrlimit']=lambda kind:(0,0)\n"
        "    sys.modules['resource']=types.SimpleNamespace(**names)\n"
        "entry(int(sys.argv[2]),os.getppid(),json.loads(sys.argv[3]),int(sys.argv[4]))\n"
    )
    report_r, report_w = os.pipe()
    try:
        with pin_posix_executable(path, digest) as pin:
            observed = os.fstat(pin.fd)
            config = dict(
                argv=[str(path)],
                limits=JobLimits().to_config(),
                execution=dict(
                    mode=pin.mode,
                    identity=[
                        observed.st_dev,
                        observed.st_ino,
                        observed.st_size,
                        observed.st_mtime_ns,
                        observed.st_ctime_ns,
                    ],
                ),
                descriptors=[],
                environment={"LC_ALL": "C"},
                cwd=str(tmp_path),
            )
            child = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-S",
                    "-B",
                    "-c",
                    code,
                    str(Path(supervisor.__file__).absolute()),
                    str(pin.fd),
                    json.dumps(config),
                    str(report_w),
                    read_back,
                ],
                pass_fds=(pin.fd, report_w),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=10,
                check=False,
            )
        os.close(report_w)
        report_w = -1
        assert child.returncode == 0, child.stderr
        assert os.read(report_r, 1) == (b"1" if read_back == "true" else b"")
    finally:
        os.close(report_r)
        if report_w >= 0:
            os.close(report_w)


@pytest.mark.parametrize("inheritable", [False, True])
def test_a_pipe_end_on_a_reserved_number_moves_above_it_and_keeps_its_inheritance(
    inheritable: bool,
) -> None:
    if sys.platform != "linux":
        pytest.skip("native descriptor flags")
    import comfyui_h3_context.adapters.posix_job_supervisor as supervisor

    reader, writer = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    os.set_inheritable(writer, inheritable)
    moved = writer
    try:
        moved = supervisor._off_number(writer, writer)
        assert moved > writer
        with pytest.raises(OSError):
            os.fstat(writer)  # The reserved number is free again.
        assert os.get_inheritable(moved) is inheritable and not os.get_blocking(moved)
        assert supervisor._off_number(moved, writer) == moved
    finally:
        os.close(reader)
        os.close(moved)


@pytest.fixture
def descriptors_past_the_select_limit() -> Iterator[None]:
    """Hold every descriptor below 1024, as a busy server process with a raised limit would."""
    if sys.platform != "linux":
        pytest.skip("native Linux descriptors")
    import resource

    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    if hard != resource.RLIM_INFINITY and hard < 1200:
        pytest.skip("the hard descriptor limit is below this row")
    raised = soft if soft == resource.RLIM_INFINITY or soft >= 1200 else 1200
    resource.setrlimit(resource.RLIMIT_NOFILE, (raised, hard))
    held: list[int] = []
    try:
        while not held or held[-1] < 1023:
            held.append(os.open(os.devnull, os.O_RDONLY))
        yield
    finally:
        for fd in held:
            os.close(fd)
        resource.setrlimit(resource.RLIMIT_NOFILE, (soft, hard))


def test_a_job_runs_from_a_process_whose_descriptors_pass_the_select_limit(
    posix_tool: PosixTool, descriptors_past_the_select_limit: None
) -> None:
    path, digest = posix_tool("true", "tool")
    with pin_posix_executable(path, digest) as pin:
        with open_job(JobLimits(wall_seconds=10), prefer="supervisor") as job:
            job.spawn(pin, (str(path),), **_context())
            stats = job.wait(timeout=10)
    assert stats.reason == "tool_exited" and stats.exit_code == 0 and stats.cleanup_succeeded


@pytest.mark.parametrize("write", [False, True])
def test_waiting_serves_a_descriptor_that_select_refuses(
    descriptors_past_the_select_limit: None, write: bool
) -> None:
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    reader, writer = os.pipe()
    subject = writer if write else reader
    try:
        assert subject >= 1024
        # Control: the limit this row is about is real here.
        with pytest.raises(ValueError):
            select.select([subject], [], [], 0)
        if not write:
            assert supervisor.wait_ready((subject,), 0) == []
            os.write(writer, b"x")
        assert supervisor.wait_ready((subject,), 1.0, write=write) == [subject]
    finally:
        os.close(reader)
        os.close(writer)
    # A closed number is an error, as it was with `select`, never a silent "not ready".
    with pytest.raises(OSError) as caught:
        supervisor.wait_ready((subject,), 0)
    assert caught.value.errno == errno.EBADF


# The names a CPython built against headers older than these calls lacks (uv's standalone builds).
_ABSENT_ON_OLD_HEADER_BUILDS = {
    "os": ("pidfd_open", "memfd_create", "MFD_CLOEXEC", "MFD_ALLOW_SEALING"),
    "signal": ("pidfd_send_signal",),
    "fcntl": (
        "F_ADD_SEALS",
        "F_GET_SEALS",
        "F_SEAL_SEAL",
        "F_SEAL_SHRINK",
        "F_SEAL_GROW",
        "F_SEAL_WRITE",
    ),
}


@pytest.fixture
def without_wrappers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The owner and the job's process both run without any of the absent names."""
    import shlex

    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    for module_name, names in _ABSENT_ON_OLD_HEADER_BUILDS.items():
        for name in names:
            monkeypatch.delattr(importlib.import_module(module_name), name, raising=False)
    strip = tmp_path / "without_wrappers.py"
    strip.write_text(
        "import importlib, runpy, sys\n"
        f"for module, names in {_ABSENT_ON_OLD_HEADER_BUILDS!r}.items():\n"
        "    for name in names:\n"
        "        if hasattr(importlib.import_module(module), name):\n"
        "            delattr(importlib.import_module(module), name)\n"
        "sys.argv = sys.argv[1:]\n"
        'runpy.run_path(sys.argv[0], run_name="__main__")\n',
        encoding="utf-8",
    )
    # The job starts `<python> -I -S -B <supervisor> ...`: the stand-in puts the strip in front.
    interpreter = tmp_path / "python-without-wrappers"
    interpreter.write_text(
        "#!/bin/sh\nshift 3\n"
        f'exec {shlex.quote(sys.executable)} -I -S -B {shlex.quote(str(strip))} "$@"\n',
        encoding="utf-8",
    )
    interpreter.chmod(0o500)
    monkeypatch.setattr(sys, "executable", str(interpreter))
    monkeypatch.setattr(containment, "_PROBE", None)


def _count_fallback_calls(monkeypatch: pytest.MonkeyPatch) -> list[object]:
    """Every direct call the process makes, by number or by libc name."""
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    calls: list[object] = []
    real_call, real_create = supervisor._pidfd_call, supervisor.libc_memfd_create

    def counted_call(number: int, argtypes: tuple[Any, ...], *arguments: object) -> int:
        calls.append(number)
        return int(real_call(number, argtypes, *arguments))

    def counted_create() -> Any:
        calls.append("memfd_create")
        return real_create()

    monkeypatch.setattr(supervisor, "_pidfd_call", counted_call)
    monkeypatch.setattr(supervisor, "libc_memfd_create", counted_create)
    return calls


def _run_a_sealed_job(tmp_path: Path, ending: str) -> None:
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    # A job to be cancelled runs a tool that says it runs. Closing the lifeline sooner can find the
    # supervisor still reading its configuration, which rightly ends as a failed start.
    name, arguments = (
        ("true", ()) if ending == "completed" else ("dash", ("-c", "echo ready; exec sleep 60"))
    )
    path = tmp_path / name
    shutil.copyfile(Path("/usr/bin") / name, path)
    path.chmod(0o500)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    with pin_posix_executable(path, digest, prefer="sealed_memfd") as pin:
        assert pin.mode == "sealed_memfd"
        job = containment.PosixJob(JobLimits(wall_seconds=30), prefer="supervisor")
        try:
            process = job.spawn(pin, (str(path), *arguments), **_context(), stdout=subprocess.PIPE)
            assert process.stdout is not None
            try:
                if ending == "cancelled":
                    assert _line(process.stdout) == b"ready"
                    job.close_lifeline()
                stats = job.wait(timeout=10)
            finally:
                process.stdout.close()
        finally:
            job.close()
    assert stats.reason == ("tool_exited" if ending == "completed" else "owner_closed")
    assert stats.cleanup_succeeded
    if ending == "completed":
        assert stats.exit_code == 0


@pytest.mark.parametrize("ending", ["completed", "cancelled"])
def test_a_sealed_job_runs_and_is_cancelled_without_the_interpreters_wrappers(
    without_wrappers: None, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ending: str
) -> None:
    calls = _count_fallback_calls(monkeypatch)
    _run_a_sealed_job(tmp_path, ending)
    assert {434, 424, "memfd_create"} <= set(calls)


@pytest.mark.parametrize("ending", ["completed", "cancelled"])
def test_a_sealed_job_makes_no_direct_call_where_the_wrappers_exist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ending: str
) -> None:
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    for module_name, names in _ABSENT_ON_OLD_HEADER_BUILDS.items():
        for name in names:
            if not hasattr(importlib.import_module(module_name), name):
                pytest.skip("this interpreter lacks a wrapper")
    monkeypatch.setattr(containment, "_PROBE", None)
    calls = _count_fallback_calls(monkeypatch)
    _run_a_sealed_job(tmp_path, ending)
    assert calls == []
