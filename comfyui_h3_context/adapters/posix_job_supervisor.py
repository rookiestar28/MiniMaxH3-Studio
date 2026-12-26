"""Isolated stdlib-only Linux job owner; executable by path with Python -I -S -B.

The host must not perform these fork/prctl operations in preexec_fn: a threaded Python host
can deadlock there. This supervisor starts single-threaded and owns only its fork descendants.
"""

from __future__ import annotations

import errno
import json
import math
import os
import select
import signal
import stat
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

CONFIG_LIMIT = 65536
STATUS_LIMIT = 4096
SCHEMA = "posix-tool-job/2"
DESCRIPTOR_LIMIT = 1024
# CRITICAL: never below what a caller admits: the render session sends up to this many, its
# executable included. CONFIG_LIMIT is the real size bound. A lower count here refuses an ordinary
# render only inside the job, where the caller sees a process failure.
ARGUMENT_LIMIT = 4096
_CONFIG_KEYS = frozenset(
    {"schema", "argv", "limits", "execution", "descriptors", "environment", "cwd"}
)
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
    if not isinstance(value, dict) or set(value) != _CONFIG_KEYS:
        raise ValueError("invalid_job_config")
    if value["schema"] != SCHEMA:
        raise ValueError("invalid_job_schema")
    _validate_tool_context(value["descriptors"], value["environment"], value["cwd"])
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
        or not 1 <= len(argv) <= ARGUMENT_LIMIT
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


def _validate_tool_context(descriptors: object, environment: object, cwd: object) -> None:
    if (
        not isinstance(descriptors, list)
        or len(descriptors) > DESCRIPTOR_LIMIT
        or any(type(fd) is not int or not 3 <= fd < 2**20 for fd in descriptors)
        or len(set(descriptors)) != len(descriptors)
    ):
        raise ValueError("invalid_job_descriptors")
    if (
        not isinstance(environment, dict)
        or len(environment) > 64
        or any(
            not isinstance(name, str)
            or not name
            or len(name) > 256
            or "=" in name
            or "\0" in name
            or not isinstance(text, str)
            or len(text) > 8192
            or "\0" in text
            for name, text in environment.items()
        )
    ):
        raise ValueError("invalid_job_environment")
    if not isinstance(cwd, str) or not cwd.startswith("/") or len(cwd) > 4096 or "\0" in cwd:
        raise ValueError("invalid_job_directory")


def wait_ready(fds: tuple[int, ...], timeout: float, *, write: bool = False) -> list[int]:
    """Return those of ``fds`` that can be read, or written, within ``timeout`` seconds."""
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    # CRITICAL: `poll`, never `select.select`. `select` raises for a descriptor numbered 1024 or
    # above, and `pass_fds` keeps the numbers of a server process that may hold that many files.
    poller = select.poll()
    for fd in fds:
        poller.register(fd, select.POLLOUT if write else select.POLLIN)
    events = poller.poll(math.ceil(max(0.0, timeout) * 1000))
    if any(event & select.POLLNVAL for _, event in events):
        raise OSError(errno.EBADF, "bad_descriptor")
    return [fd for fd, _ in events]


def _read_config(fd: int, lifeline: int) -> dict[str, Any]:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    os.set_blocking(fd, False)
    os.set_blocking(lifeline, False)
    payload = bytearray()
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        ready = wait_ready((fd, lifeline), deadline - time.monotonic())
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


# CRITICAL: a CPython compiled against old kernel headers (the standalone builds `uv` installs,
# among others) has neither `os.pidfd_open` nor `signal.pidfd_send_signal`, although the kernel has
# both calls. Without this fallback every job is refused on such an interpreter. Never replace it
# with `os.kill`: a process number can be reused between the observation and the signal, and only
# the descriptor names the process that was admitted.
_PIDFD_SEND_SIGNAL, _PIDFD_OPEN = 424, 434
# Only where these two numbers are known to be the kernel's; elsewhere nothing stands in.
_PIDFD_MACHINES = frozenset({"x86_64", "amd64", "aarch64", "arm64"})


def _pidfd_call(number: int, argtypes: tuple[Any, ...], *arguments: object) -> int:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    import ctypes

    if os.uname().machine not in _PIDFD_MACHINES:
        raise OSError(errno.ENOSYS, "pidfd_unavailable")
    # A fresh function object for each call: `syscall` is variadic and the two calls differ.
    call = ctypes.CDLL(None, use_errno=True)["syscall"]
    call.argtypes = [ctypes.c_long, *argtypes]
    call.restype = ctypes.c_long
    result = call(number, *arguments)
    if result < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return int(result)


def pidfd_open(pid: int, native: Any) -> int:
    """``native.pidfd_open``, or the kernel call where this interpreter lacks it.

    ``native`` is the caller's own ``os``, so a substitute for it stays in charge of the call.
    """
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    wrapper = getattr(native, "pidfd_open", None)
    if wrapper is not None:
        return int(wrapper(pid))
    import ctypes

    return _pidfd_call(_PIDFD_OPEN, (ctypes.c_int, ctypes.c_uint), pid, 0)


def pidfd_send_signal(fd: int, sig: int, native: Any) -> None:
    """``native.pidfd_send_signal``, or the kernel call where this interpreter lacks it.

    ``native`` is the caller's own ``signal``.
    """
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    wrapper = getattr(native, "pidfd_send_signal", None)
    if wrapper is not None:
        wrapper(fd, sig)
        return
    import ctypes

    types = (ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint)
    _pidfd_call(_PIDFD_SEND_SIGNAL, types, fd, sig, None, 0)


def pidfd_fallback_probe() -> bool:
    """One real use of both calls on this process.

    An old kernel, or a filter that refuses them, reads False.
    """
    if sys.platform != "linux":
        return False
    try:
        descriptor = pidfd_open(os.getpid(), os)
        try:
            pidfd_send_signal(descriptor, 0, signal)
        finally:
            os.close(descriptor)
    except Exception:
        return False
    return True


# CRITICAL: the same old headers leave `os.memfd_create`, its two flags and the sealing commands of
# `fcntl` out of those interpreters. The values below are the kernel's, the same on every
# architecture, and the creation goes to libc's own function, never to a numbered call. A sealed
# file is never assumed: the seals are read back.
_SEAL_VALUES = {
    "MFD_CLOEXEC": 1,
    "MFD_ALLOW_SEALING": 2,
    "F_ADD_SEALS": 1033,
    "F_GET_SEALS": 1034,
    "F_SEAL_SEAL": 1,
    "F_SEAL_SHRINK": 2,
    "F_SEAL_GROW": 4,
    "F_SEAL_WRITE": 8,
}
_MEMFD_NAMES = frozenset({"memfd_create", "MFD_CLOEXEC", "MFD_ALLOW_SEALING"})


def seal_value(module: Any, name: str) -> int:
    """``module.name`` (``os`` or ``fcntl``), or the kernel's value where the name is missing."""
    return int(getattr(module, name, _SEAL_VALUES[name]))


def required_seals(commands: Any) -> int:
    """The four seals a sealed file of this package carries, read from the caller's ``fcntl``."""
    names = ("F_SEAL_WRITE", "F_SEAL_GROW", "F_SEAL_SHRINK", "F_SEAL_SEAL")
    return sum(seal_value(commands, name) for name in names)


def _sealed_names_present(system: Any, commands: Any) -> bool:
    return all(
        hasattr(system if name in _MEMFD_NAMES else commands, name)
        for name in ("memfd_create", *_SEAL_VALUES)
    )


def libc_memfd_create() -> Callable[[str, int], int] | None:
    """libc's ``memfd_create``, or ``None`` where this process cannot reach it."""
    if sys.platform != "linux":
        return None
    import ctypes

    try:
        call = ctypes.CDLL(None, use_errno=True)["memfd_create"]
    except (AttributeError, OSError):
        return None
    call.argtypes = [ctypes.c_char_p, ctypes.c_uint]
    call.restype = ctypes.c_int

    def create(name: str, flags: int) -> int:
        descriptor = call(os.fsencode(name), flags)
        if descriptor < 0:
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code))
        return int(descriptor)

    return create


def create_sealable_memfd(name: str, system: Any, commands: Any) -> int:
    """A new memory file that takes seals.

    ``system`` and ``commands`` are the caller's own ``os`` and ``fcntl``. With the whole set of
    names there, the interpreter's ``memfd_create`` makes it; with any of them missing, libc's
    function does.
    """
    flags = seal_value(system, "MFD_CLOEXEC") | seal_value(system, "MFD_ALLOW_SEALING")
    if _sealed_names_present(system, commands):
        return int(system.memfd_create(name, flags))
    create = libc_memfd_create()
    if create is None:
        raise OSError(errno.ENOSYS, "memfd_unavailable")
    return create(name, flags)


def sealed_memfd_usable(system: Any, commands: Any) -> bool:
    """Whether a sealed memory file can be made here. The fallback is proven by one real use."""
    if sys.platform != "linux":
        return False
    if _sealed_names_present(system, commands):
        return True
    try:
        descriptor = create_sealable_memfd("h3-seal-probe", system, commands)
        try:
            os.write(descriptor, b"probe")
            required = required_seals(commands)
            commands.fcntl(descriptor, seal_value(commands, "F_ADD_SEALS"), required)
            held = commands.fcntl(descriptor, seal_value(commands, "F_GET_SEALS"))
        finally:
            os.close(descriptor)
    except Exception:
        return False
    return int(held) & required == required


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
        return not wait_ready((self.fd,), 0)

    def send(self, sig: int) -> None:
        if sys.platform != "linux":
            raise RuntimeError("native_supervisor_unavailable")
        try:
            pidfd_send_signal(self.fd, sig, signal)
        except ProcessLookupError:
            pass


def _admit_child(pid: int, parent: int) -> _OwnedProcess | None:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    try:
        relation, start = _identity(pid)
        if relation != parent:
            return None
        fd = pidfd_open(pid, os)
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


def _tool_child(executable: int, parent: int, config: dict[str, Any], report: int) -> None:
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
        applied = [
            (kind, value)
            for kind, value in (
                (resource.RLIMIT_CPU, limits["cpu_seconds"]),
                (resource.RLIMIT_AS, limits["address_space_bytes"]),
                (resource.RLIMIT_FSIZE, limits["file_size_bytes"]),
                (resource.RLIMIT_NOFILE, limits["open_files"]),
                (resource.RLIMIT_CORE, 0),
            )
            if value is not None
        ]
        for kind, value in applied:
            resource.setrlimit(kind, (value, value))
        # The owner reports `limits_verified` from this read-back, never from the request alone.
        if all(resource.getrlimit(kind) == (value, value) for kind, value in applied):
            os.write(report, b"1")
        os.chdir(config["cwd"])
        keep = {executable, *config["descriptors"]}
        for fd in config["descriptors"]:
            os.set_inheritable(fd, True)
        # Only the executable, the listed descriptors and stdio may survive into the tool.
        for entry in Path("/proc/self/fd").iterdir():
            fd = int(entry.name)
            if fd > 2 and fd not in keep:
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

            seals = required_seals(fcntl)
            if fcntl.fcntl(executable, seal_value(fcntl, "F_GET_SEALS")) & seals != seals:
                raise ValueError("execution_seals_changed")
        elif (
            not stat.S_ISREG(observed.st_mode)
            or observed.st_nlink != 1
            or observed.st_uid != os.geteuid()
            or observed.st_mode & 0o022
            or not observed.st_mode & 0o111
        ):
            raise ValueError("execution_metadata_changed")
        # CRITICAL: the configured map replaces the environment. Passing `os.environ` here hands the
        # server's variables, secrets included, to the tool.
        os.execve(  # noqa: S606
            f"/proc/self/fd/{executable}", config["argv"], config["environment"]
        )
    except (OSError, ValueError):
        os._exit(126)


def _off_number(fd: int, reserved: int) -> int:
    """Return ``fd``, moved above ``reserved`` when it sits on that number; inheritance is kept."""

    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    if fd != reserved:
        return fd
    import fcntl

    command = fcntl.F_DUPFD if os.get_inheritable(fd) else fcntl.F_DUPFD_CLOEXEC
    moved = fcntl.fcntl(fd, command, reserved + 1)
    os.close(fd)
    return moved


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
        "limits_verified": False,
        "usage": usage,
    }
    tool_pid = None
    report_r = -1
    try:
        config = _read_config(config_fd, lifeline)
        if set(config["descriptors"]) & {config_fd, lifeline, status_fd, executable}:
            raise ValueError("job_descriptor_collision")
        for fd in config["descriptors"]:
            os.fstat(fd)  # Every listed descriptor must have arrived, before any new one is opened.
        os.close(config_fd)
        _prctl(4, 0)  # PR_SET_DUMPABLE; exec resets the tool's dumpability, not NoNewPrivs.
        _prctl(38, 1)  # PR_SET_NO_NEW_PRIVS
        _prctl(36, 1)  # PR_SET_CHILD_SUBREAPER
        parent = os.getpid()
        report_r, report_w = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        # CRITICAL: config_fd's number must stay free after its close, because the explicit
        # descriptor list and the refusal path reason by number; a pipe end on it would be closed,
        # or handed to the job, by mistake. Do not open the pipe before the close instead: the
        # refusal path would then close descriptors it was never given.
        report_r = _off_number(report_r, config_fd)
        report_w = _off_number(report_w, config_fd)
        tool_pid = os.fork()
        if tool_pid == 0:
            # CRITICAL: every child failure must exit here, never unwind into supervisor
            # cleanup/status writing. Do not narrow to except (OSError, ValueError) or move
            # _exit back after the call: an unexpected exception would forge a second status.
            try:
                _tool_child(executable, parent, config, report_w)
            finally:
                os._exit(126)
        os.close(executable)
        os.close(report_w)
        # The tool holds its own copies now. A second holder would keep a pipe's end of file away.
        for fd in config["descriptors"]:
            os.close(fd)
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
            if wait_ready((lifeline,), 0.01) and not os.read(lifeline, 1):
                result["reason"] = "owner_closed"
                break
        result["cleanup_succeeded"] = _cleanup(owned, exits, usage)
        result["exit_code"] = exits.get(tool_pid)
        try:
            result["limits_verified"] = os.read(report_r, 1) == b"1"
        except BlockingIOError:
            pass  # Nothing was reported: unverified.
    except (OSError, ValueError, KeyError, TypeError):
        if tool_pid is not None:
            result["cleanup_succeeded"] = _cleanup(owned, exits, usage)
    finally:
        if report_r >= 0:
            os.close(report_r)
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
