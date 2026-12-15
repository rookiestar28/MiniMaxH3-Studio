"""Isolated stdlib-only Linux job owner; executable by path with Python -I -S -B.

The host must not perform these fork/prctl operations in preexec_fn: a threaded Python host
can deadlock there. This supervisor starts single-threaded and owns only its fork descendants.
"""

from __future__ import annotations

import json
import math
import os
import select
import signal
import stat
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

CONFIG_LIMIT = 65536
STATUS_LIMIT = 4096
SCHEMA = "posix-tool-job/1"
_LIMIT_KEYS = frozenset(
    {
        "wall_seconds",
        "cpu_seconds",
        "address_space_bytes",
        "file_size_bytes",
        "open_files",
        "max_processes",
        "memory_bytes",
        "tasks",
    }
)


def validate_config(value: object) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != {"schema", "argv", "limits", "execution"}:
        raise ValueError("invalid_job_config")
    if value["schema"] != SCHEMA:
        raise ValueError("invalid_job_schema")
    execution = value["execution"]
    if (
        not isinstance(execution, dict)
        or set(execution) != {"mode", "identity"}
        or not isinstance(execution["mode"], str)
        or execution["mode"] not in {"fd_verified", "sealed_memfd"}
        or not isinstance(execution["identity"], list)
        or len(execution["identity"]) != 5
        or any(type(part) is not int for part in execution["identity"])
    ):
        raise ValueError("invalid_execution_identity")
    argv, limits = value["argv"], value["limits"]
    if (
        not isinstance(argv, list)
        or not 1 <= len(argv) <= 256
        or any(
            not isinstance(arg, str) or not arg or len(arg) > 8192 or "\0" in arg for arg in argv
        )
    ):
        raise ValueError("invalid_job_argv")
    if not isinstance(limits, dict) or set(limits) != _LIMIT_KEYS:
        raise ValueError("invalid_job_limits")
    for key, limit in limits.items():
        if key in {"address_space_bytes", "max_processes", "memory_bytes"} and limit is None:
            continue
        if key == "wall_seconds":
            if (
                isinstance(limit, bool)
                or not isinstance(limit, (int, float))
                or not math.isfinite(limit)
                or not 0 < limit <= 86400
            ):
                raise ValueError("invalid_job_wall_limit")
        elif type(limit) is not int or not 0 < limit <= 2**60:
            raise ValueError("invalid_job_integer_limit")
    if not 16 <= limits["open_files"] <= 65536 or limits["tasks"] > 65536:
        raise ValueError("invalid_job_descriptor_limit")
    if limits["cpu_seconds"] > 86400:
        raise ValueError("invalid_job_cpu_limit")
    return value


def _read_config(fd: int, lifeline: int) -> dict[str, Any]:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    os.set_blocking(fd, False)
    os.set_blocking(lifeline, False)
    payload = bytearray()
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd, lifeline], [], [], max(0, deadline - time.monotonic()))
        if lifeline in ready and not os.read(lifeline, 1):
            raise ValueError("owner_closed_during_startup")
        if fd in ready:
            part = os.read(fd, min(4096, CONFIG_LIMIT + 1 - len(payload)))
            if not part:
                return validate_config(json.loads(payload))
            payload.extend(part)
            if len(payload) > CONFIG_LIMIT:
                raise ValueError("job_config_too_large")
    raise ValueError("job_startup_deadline")


def _prctl(option: int, value: int) -> None:
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    call = libc.prctl
    call.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
    call.restype = ctypes.c_int
    if call(option, value, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl_failed")


def _identity(pid: int) -> tuple[int, int]:
    data = Path(f"/proc/{pid}/stat").read_text(encoding="ascii")
    fields = data[data.rfind(")") + 2 :].split()
    return int(fields[1]), int(fields[19])  # ppid, starttime; comm may contain spaces/parentheses.


@dataclass
class _OwnedProcess:
    pid: int
    start: int
    fd: int

    def alive(self) -> bool:
        return not select.select([self.fd], [], [], 0)[0]

    def send(self, sig: int) -> None:
        if sys.platform != "linux":
            raise RuntimeError("native_supervisor_unavailable")
        try:
            signal.pidfd_send_signal(self.fd, sig)
        except ProcessLookupError:
            pass


def _admit_child(pid: int, parent: int) -> _OwnedProcess | None:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    try:
        relation, start = _identity(pid)
        if relation != parent:
            return None
        fd = os.pidfd_open(pid)
        try:
            current = _identity(pid)
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass  # Preserve the identity failure; the descriptor must not be retried.
            raise
        if current != (parent, start):
            # CRITICAL: keep close outside the identity-error handler. Linux can release
            # then raise, so that handler must not close a reused fd a second time.
            os.close(fd)
            return None
        return _OwnedProcess(pid, start, fd)
    except (FileNotFoundError, ProcessLookupError):
        return None


def _discover(owned: dict[tuple[int, int], _OwnedProcess]) -> None:
    root = os.getpid()
    parents = [(root, _identity(root)[1])] + [
        (process.pid, process.start) for process in owned.values() if process.alive()
    ]
    visited = set()
    while parents:
        parent, start = parents.pop()
        if (parent, start) in visited:
            continue
        visited.add((parent, start))
        try:
            if _identity(parent)[1] != start:
                continue
            tasks = list(Path(f"/proc/{parent}/task").iterdir())
        except (FileNotFoundError, ProcessLookupError):
            continue
        for task in tasks:
            try:
                children = (task / "children").read_text(encoding="ascii").split()
            except FileNotFoundError:
                continue
            for child in children:
                process = _admit_child(int(child), parent)
                if process is None:
                    continue
                # CRITICAL: a child pidfd alone does not prove ancestry if its numeric parent
                # exited and was reused. Bracket admission with the parent's start identity.
                try:
                    same_parent = _identity(parent)[1] == start
                except (FileNotFoundError, ProcessLookupError):
                    same_parent = False
                if not same_parent:
                    os.close(process.fd)
                    continue
                key = process.pid, process.start
                if key in owned:
                    os.close(process.fd)
                else:
                    owned[key] = process
                parents.append((process.pid, process.start))


def _reap(exits: dict[int, int], usage: dict[str, float]) -> bool:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    while True:
        try:
            pid, status, observed = os.wait4(-1, os.WNOHANG)
        except ChildProcessError:
            return True
        if pid == 0:
            return False
        exits[pid] = os.waitstatus_to_exitcode(status)
        usage["cpu_seconds"] += observed.ru_utime + observed.ru_stime
        usage["max_rss_kib"] = max(usage["max_rss_kib"], observed.ru_maxrss)


def _cleanup(
    owned: dict[tuple[int, int], _OwnedProcess], exits: dict[int, int], usage: dict[str, float]
) -> bool:
    # CRITICAL: one /proc snapshot misses concurrent exits/adoptions. Stop verified lineage via
    # pidfds, rediscover across all tasks, then kill/reap to an actual no-children observation.
    # Never replace pidfd sends with numeric PID kills: the number may already have been reused.
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    deadline = time.monotonic() + 1.8
    complete = True
    while time.monotonic() < deadline:
        try:
            _discover(owned)
            for process in owned.values():
                if process.alive():
                    process.send(signal.SIGSTOP)
            _discover(owned)
        except (OSError, ValueError):
            complete = False
        for process in owned.values():
            if process.alive():
                process.send(signal.SIGKILL)
        no_children = _reap(exits, usage)
        if no_children and not any(process.alive() for process in owned.values()):
            return complete
        time.sleep(0.01)
    return False


def _tool_child(executable: int, parent: int, config: dict[str, Any]) -> None:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    import resource

    try:
        _prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG
        # CRITICAL: parent death can precede PDEATHSIG installation; the recheck closes that race.
        if os.getppid() != parent:
            os._exit(126)
        os.setsid()
        limits = config["limits"]
        for kind, value in (
            (resource.RLIMIT_CPU, limits["cpu_seconds"]),
            (resource.RLIMIT_AS, limits["address_space_bytes"]),
            (resource.RLIMIT_FSIZE, limits["file_size_bytes"]),
            (resource.RLIMIT_NOFILE, limits["open_files"]),
            (resource.RLIMIT_CORE, 0),
        ):
            if value is not None:
                resource.setrlimit(kind, (value, value))
        # Only this invocation's executable capability and stdio may survive into the tool.
        for entry in Path("/proc/self/fd").iterdir():
            fd = int(entry.name)
            if fd > 2 and fd != executable:
                try:
                    os.close(fd)
                except OSError:
                    pass
        # CRITICAL: supervisor startup can be delayed after the pin check. Validate the
        # same descriptor immediately before exec; the initial parent check alone leaves a gap.
        observed = os.fstat(executable)
        if [
            observed.st_dev,
            observed.st_ino,
            observed.st_size,
            observed.st_mtime_ns,
            observed.st_ctime_ns,
        ] != config["execution"]["identity"]:
            raise ValueError("execution_identity_changed")
        if config["execution"]["mode"] == "sealed_memfd":
            import fcntl

            seals = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
            if fcntl.fcntl(executable, fcntl.F_GET_SEALS) & seals != seals:
                raise ValueError("execution_seals_changed")
        elif (
            not stat.S_ISREG(observed.st_mode)
            or observed.st_nlink != 1
            or observed.st_uid != os.geteuid()
            or observed.st_mode & 0o022
            or not observed.st_mode & 0o111
        ):
            raise ValueError("execution_metadata_changed")
        os.execve(f"/proc/self/fd/{executable}", config["argv"], os.environ)  # noqa: S606
    except (OSError, ValueError):
        os._exit(126)


def supervise(config_fd: int, lifeline: int, status_fd: int, executable: int) -> int:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    owned: dict[tuple[int, int], _OwnedProcess] = {}
    exits: dict[int, int] = {}
    usage = {"cpu_seconds": 0.0, "max_rss_kib": 0.0}
    result: dict[str, Any] = {
        "schema": SCHEMA,
        "reason": "startup_failed",
        "exit_code": None,
        "cleanup_succeeded": False,
        "usage": usage,
    }
    tool_pid = None
    try:
        config = _read_config(config_fd, lifeline)
        os.close(config_fd)
        _prctl(4, 0)  # PR_SET_DUMPABLE; exec resets the tool's dumpability, not NoNewPrivs.
        _prctl(38, 1)  # PR_SET_NO_NEW_PRIVS
        _prctl(36, 1)  # PR_SET_CHILD_SUBREAPER
        parent = os.getpid()
        tool_pid = os.fork()
        if tool_pid == 0:
            # CRITICAL: every child failure must exit here, never unwind into supervisor
            # cleanup/status writing. Do not narrow to except (OSError, ValueError) or move
            # _exit back after the call: an unexpected exception would forge a second status.
            try:
                _tool_child(executable, parent, config)
            finally:
                os._exit(126)
        os.close(executable)
        os.set_blocking(lifeline, False)
        deadline = time.monotonic() + config["limits"]["wall_seconds"]
        result["reason"] = "tool_exited"
        while True:
            _discover(owned)
            if (
                config["limits"]["max_processes"] is not None
                and sum(process.alive() for process in owned.values())
                > config["limits"]["max_processes"]
            ):
                result["reason"] = "process_limit"
                break
            _reap(exits, usage)
            if tool_pid in exits:
                break
            if time.monotonic() >= deadline:
                result["reason"] = "deadline"
                break
            if select.select([lifeline], [], [], 0.01)[0] and not os.read(lifeline, 1):
                result["reason"] = "owner_closed"
                break
        result["cleanup_succeeded"] = _cleanup(owned, exits, usage)
        result["exit_code"] = exits.get(tool_pid)
    except (OSError, ValueError, KeyError, TypeError):
        if tool_pid is not None:
            result["cleanup_succeeded"] = _cleanup(owned, exits, usage)
    finally:
        for process in owned.values():
            os.close(process.fd)
        payload = json.dumps(result, allow_nan=False, separators=(",", ":")).encode("ascii")
        try:
            os.set_blocking(status_fd, False)
            if len(payload) <= STATUS_LIMIT:
                os.write(status_fd, payload)  # <= PIPE_BUF on Linux: one atomic status write.
        except OSError:
            pass  # Owner may already be gone; descendant teardown still ran above.
    return 0 if result["cleanup_succeeded"] else 1


def main() -> int:
    if sys.platform != "linux" or len(sys.argv) != 5:
        return 2
    try:
        values = [int(value) for value in sys.argv[1:]]
        if len(set(values)) != 4 or any(value < 3 for value in values):
            return 2
        return supervise(*values)
    except (OSError, ValueError):
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
