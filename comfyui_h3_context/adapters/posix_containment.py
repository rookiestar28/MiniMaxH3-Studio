"""Owned Linux supervisor jobs with optional verified user-systemd cgroup scope."""

from __future__ import annotations

import errno
import json
import os
import re
import signal
import subprocess
import sys
import time
import uuid
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, BinaryIO

from .posix_exec_pin import PosixPinnedExecutable, _close_descriptors, pin_system_helper
from .posix_job_supervisor import (
    CONFIG_LIMIT,
    SCHEMA,
    STATUS_LIMIT,
    pidfd_fallback_probe,
    pidfd_open,
    pidfd_send_signal,
    validate_config,
    wait_ready,
)

# The process a job hands to its owner. This module is the seam that owns `subprocess`.
ToolProcess = subprocess.Popen[bytes]


def tool_environment(temporary: Path) -> dict[str, str]:
    """The only environment a media tool of the editor receives on Linux."""
    # CRITICAL: every ffmpeg and ffprobe child takes its map from here. The server's environment
    # (credentials, proxy settings, library paths) must not reach a tool; never merge os.environ.
    return {"LC_ALL": "C", "TMPDIR": str(temporary), "AV_LOG_FORCE_NOCOLOR": "1"}


@dataclass(frozen=True)
class JobLimits:
    wall_seconds: float = 30
    cpu_seconds: int = 30
    address_space_bytes: int | None = None
    file_size_bytes: int = 1024**3
    open_files: int = 128
    max_processes: int | None = None
    memory_bytes: int | None = None
    tasks: int = 256

    def __post_init__(self) -> None:
        validate_config(
            dict(
                schema=SCHEMA,
                argv=["tool"],
                limits=asdict(self),
                execution=dict(mode="fd_verified", identity=[0, 1, 1, 0, 0]),
                descriptors=[],
                environment={},
                cwd="/",
            )
        )

    def to_config(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class ContainmentCapability:
    mode: str
    reason: str


@dataclass(frozen=True)
class JobStats:
    mode: str
    reason: str
    exit_code: int | None
    cleanup_succeeded: bool
    cpu_seconds: float
    max_rss_kib: float
    cgroup_memory_peak: int | None = None
    cgroup_cpu_usec: int | None = None
    limits_verified: bool = False

    @property
    def peak_committed_bytes(self) -> int:
        """Linux has no committed-memory figure: the scope's `memory.peak`, else the tool's peak
        resident size. It is never compared with the Windows figure."""

        if self.cgroup_memory_peak is not None:
            return self.cgroup_memory_peak
        return int(self.max_rss_kib * 1024)


def cgroup_prefix(unit: str, limits: JobLimits) -> tuple[str, ...]:
    if not re.fullmatch(r"h3-tool-[0-9a-f]{16}\.scope", unit):
        raise ValueError("invalid_job_scope")
    return (
        "/usr/bin/systemd-run",
        "--user",
        "--scope",
        "--collect",
        "--quiet",
        "--unit=" + unit,
        "-p",
        "MemoryMax=" + ("infinity" if limits.memory_bytes is None else str(limits.memory_bytes)),
        "-p",
        "MemorySwapMax=0",
        "-p",
        "TasksMax=" + str(limits.tasks),
        "--",
    )


_PROBE: ContainmentCapability | None = None


def probe_containment() -> ContainmentCapability:
    global _PROBE
    if _PROBE is not None:
        return _PROBE
    if (
        sys.platform != "linux"
        or not hasattr(os, "fork")
        # Where the interpreter lacks a wrapper, the kernel call stands in if one real use works.
        or not (
            hasattr(os, "pidfd_open")
            and hasattr(signal, "pidfd_send_signal")
            or pidfd_fallback_probe()
        )
    ):
        return ContainmentCapability("unavailable", "native_primitives_unavailable")
    bus = Path(f"/run/user/{os.geteuid()}/bus")
    if not bus.exists():
        _PROBE = ContainmentCapability("supervisor", "user_manager_unavailable")
        return _PROBE
    try:
        with pin_system_helper("systemctl") as helper:
            helper.validate()
            result = subprocess.run(  # noqa: S603
                (helper.exec_path, "--user", "show", "--property=Version", "--value"),
                pass_fds=(helper.fd,),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
                check=False,
            )  # noqa: S603
        candidate = result.returncode == 0 and Path("/sys/fs/cgroup/cgroup.controllers").is_file()
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        candidate = False
    # This is candidate capability only. Spawn must observe the actual scope/limits before it
    # sends the config that lets the supervisor fork a tool. A reachable bus is not admission.
    _PROBE = ContainmentCapability(
        "cgroup_scope" if candidate else "supervisor",
        "scope_requires_native_admission" if candidate else "user_manager_unavailable",
    )
    return _PROBE


def _write_config(fd: int, payload: bytes) -> None:
    if sys.platform != "linux":
        raise RuntimeError("native_supervisor_unavailable")
    os.set_blocking(fd, False)
    deadline = time.monotonic() + 3
    view = memoryview(payload)
    while view:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not wait_ready((fd,), remaining, write=True):
            raise RuntimeError("job_startup_deadline")
        try:
            count = os.write(fd, view)
        except BlockingIOError:
            continue
        if count <= 0:
            raise RuntimeError("job_config_write_failed")
        view = view[count:]


class PosixJob:
    def __init__(self, limits: JobLimits, *, prefer: str = "auto") -> None:
        if not isinstance(limits, JobLimits) or prefer not in {
            "auto",
            "supervisor",
            "cgroup_scope",
        }:
            raise ValueError("invalid_job_request")
        capability = probe_containment()
        if capability.mode == "unavailable":
            raise RuntimeError(capability.reason)
        if prefer == "cgroup_scope" and capability.mode != "cgroup_scope":
            raise RuntimeError("cgroup_scope_unavailable")
        self.limits = limits
        self.mode = capability.mode if prefer == "auto" else prefer
        self.reason = capability.reason
        self._preference = prefer
        self.process: subprocess.Popen[bytes] | None = None
        self._lifeline: int | None = None
        self._status: int | None = None
        self._pidfd: int | None = None
        self._stats: JobStats | None = None
        self._closed = False
        self._unit = "h3-tool-" + uuid.uuid4().hex[:16] + ".scope"
        self._cgroup: Path | None = None
        self._cgroup_identity: tuple[int, int] | None = None
        self._scope_teardown_done = False

    def _admit_scope(self) -> None:
        if self.process is None:
            raise RuntimeError("job_not_started")
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                group = next(
                    row.split(":", 2)[2]
                    for row in Path(f"/proc/{self.process.pid}/cgroup")
                    .read_text(encoding="ascii")
                    .splitlines()
                    if row.startswith("0::")
                )
                parts = Path(group).parts
                if group.startswith("/") and ".." not in parts and parts[-1] == self._unit:
                    candidate = Path("/sys/fs/cgroup") / group.lstrip("/")
                    memory = (candidate / "memory.max").read_text(encoding="ascii").strip()
                    tasks = (candidate / "pids.max").read_text(encoding="ascii").strip()
                    swap = (candidate / "memory.swap.max").read_text(encoding="ascii").strip()
                    expected = (
                        "max" if self.limits.memory_bytes is None else str(self.limits.memory_bytes)
                    )
                    if memory != expected or tasks != str(self.limits.tasks) or swap != "0":
                        raise RuntimeError("cgroup_limits_mismatch")
                    observed = candidate.stat()
                    self._cgroup = candidate
                    self._cgroup_identity = observed.st_dev, observed.st_ino
                    return
            except (FileNotFoundError, StopIteration):
                pass
            time.sleep(0.01)
        raise RuntimeError("cgroup_scope_admission_failed")

    def _teardown_scope(self) -> bool:
        if self._cgroup is None or self._scope_teardown_done:
            return True
        if sys.platform != "linux" or self._cgroup_identity is None:
            return False
        descriptors: list[int] = []
        deadline = time.monotonic() + 2
        try:
            directory = os.open(
                self._cgroup, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            )
            descriptors.append(directory)
            observed = os.fstat(directory)
            # CRITICAL: retain the admitted directory identity through the control write.
            # Reopening a reused unit pathname could kill an unrelated job's processes.
            if (observed.st_dev, observed.st_ino) != self._cgroup_identity:
                return False
            try:
                control = os.open(
                    "cgroup.kill", os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory
                )
            except FileNotFoundError:
                try:
                    current = self._cgroup.lstat()
                except FileNotFoundError as missing:
                    if missing.errno != errno.ENOENT:
                        return False
                    self._scope_teardown_done = True
                    return True
                except OSError:
                    return False
                if (current.st_dev, current.st_ino) != self._cgroup_identity:
                    return False
                with pin_system_helper("systemctl") as helper:
                    helper.validate()
                    result = subprocess.run(  # noqa: S603
                        (helper.exec_path, "--user", "kill", "--signal=SIGKILL", self._unit),
                        pass_fds=(helper.fd,),
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=2,
                        check=False,
                    )  # noqa: S603
                if result.returncode != 0:
                    raise FileNotFoundError(errno.ENOENT, "scope_control_unavailable") from None
            else:
                descriptors.append(control)
                if os.write(control, b"1\n") != 2:
                    return False
            # IMPORTANT: control delivery can use the earlier collection budget. Keep
            # the full populated observation interval after a successful write or kill.
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                try:
                    events = os.open(
                        "cgroup.events",
                        os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC,
                        dir_fd=directory,
                    )
                    try:
                        payload = os.read(events, 4097)
                    finally:
                        os.close(events)
                    if len(payload) > 4096:
                        return False
                    values = dict(row.split() for row in payload.decode("ascii").splitlines())
                    if values.get("populated") == "0":
                        self._scope_teardown_done = True
                        return True
                except FileNotFoundError:
                    try:
                        current = self._cgroup.lstat()
                    except FileNotFoundError as missing:
                        if missing.errno != errno.ENOENT:
                            return False
                        self._scope_teardown_done = True
                        return True
                    except OSError:
                        return False
                    if (current.st_dev, current.st_ino) != self._cgroup_identity:
                        return False
                time.sleep(0.01)
            return False
        except OSError as error:
            # IMPORTANT: kernfs can return ENODEV while an empty scope is collected.
            # Only lstat ENOENT proves collection within the deadline. A replacement
            # can conceal a tool migrated to a sibling, so identity changes fail closed.
            if not isinstance(error, FileNotFoundError) and error.errno != errno.ENODEV:
                return False
            while True:
                try:
                    current = self._cgroup.lstat()
                except FileNotFoundError as missing:
                    if missing.errno != errno.ENOENT:
                        return False
                    self._scope_teardown_done = True
                    return True
                except OSError:
                    return False
                if (current.st_dev, current.st_ino) != self._cgroup_identity:
                    return False
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.01)
        except (ValueError, RuntimeError, subprocess.TimeoutExpired):
            return False
        finally:
            _close_descriptors(descriptors)

    def spawn(
        self,
        pin: PosixPinnedExecutable,
        argv: tuple[str, ...],
        *,
        descriptors: tuple[int, ...],
        environment: Mapping[str, str],
        cwd: str | os.PathLike[str],
        stdin: int | BinaryIO = subprocess.DEVNULL,
        stdout: int | BinaryIO = subprocess.DEVNULL,
        stderr: int | BinaryIO = subprocess.DEVNULL,
    ) -> subprocess.Popen[bytes]:
        if sys.platform != "linux":
            raise RuntimeError("native_supervisor_unavailable")
        if self._closed or self.process is not None:
            raise RuntimeError("job_already_used")
        pin.validate()
        if not isinstance(argv, tuple) or not argv or argv[0] != str(pin.path):
            raise ValueError("job_executable_mismatch")
        if not isinstance(descriptors, tuple) or pin.fd in descriptors:
            raise ValueError("invalid_job_descriptors")
        directory = os.fspath(cwd)
        observed = os.fstat(pin.fd)
        config = validate_config(
            dict(
                schema=SCHEMA,
                argv=list(argv),
                limits=self.limits.to_config(),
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
                descriptors=list(descriptors),
                environment=dict(environment),
                cwd=directory,
            )
        )
        # Checked before any pipe exists, so a closed number cannot be taken over by one of ours.
        for fd in descriptors:
            os.fstat(fd)
        payload = json.dumps(config, allow_nan=False, separators=(",", ":")).encode("utf-8")
        if len(payload) > CONFIG_LIMIT:
            raise ValueError("job_config_too_large")
        pending: set[int] = set()
        config_sent = False
        try:

            def pipe() -> tuple[int, int]:
                pair = os.pipe2(os.O_CLOEXEC)
                pending.update(pair)
                return pair

            config_r, config_w = pipe()
            life_r, life_w = pipe()
            status_r, status_w = pipe()
            script = Path(__file__).with_name("posix_job_supervisor.py").absolute()
            command: tuple[str, ...] = (
                sys.executable,
                "-I",
                "-S",
                "-B",
                str(script),
                str(config_r),
                str(life_r),
                str(status_w),
                str(pin.fd),
            )
            transferred = (config_r, life_r, status_w, pin.fd, *descriptors)
            # CRITICAL: owner-only life_w must never enter pass_fds. Otherwise owner SIGKILL
            # would leave another writer alive and suppress the supervisor's EOF teardown.
            if self.mode == "cgroup_scope":
                with pin_system_helper("systemd-run") as helper:
                    helper.validate()
                    command = (
                        helper.exec_path,
                        *cgroup_prefix(self._unit, self.limits)[1:],
                        *command,
                    )
                    self.process = subprocess.Popen(  # noqa: S603
                        command,
                        stdin=stdin,
                        stdout=stdout,
                        stderr=stderr,
                        close_fds=True,
                        pass_fds=(*transferred, helper.fd),
                        start_new_session=True,
                    )  # noqa: S603
            else:
                self.process = subprocess.Popen(  # noqa: S603
                    command,
                    stdin=stdin,
                    stdout=stdout,
                    stderr=stderr,
                    close_fds=True,
                    pass_fds=transferred,
                    start_new_session=True,
                )  # noqa: S603
            # CRITICAL: retire pending ownership before close; a Linux close error can
            # follow release, and startup cleanup must not retry a reused fd number.
            for fd in (config_r, life_r, status_w):
                pending.remove(fd)
                os.close(fd)
            self._lifeline, self._status = life_w, status_r
            pending.difference_update({life_w, status_r})
            self._pidfd = pidfd_open(self.process.pid, os)
            if self.mode == "cgroup_scope":
                self._admit_scope()
            pin.validate()
            config_sent = True
            _write_config(config_w, payload)
            pending.remove(config_w)
            os.close(config_w)
            return self.process
        except BaseException as primary_error:
            # CRITICAL: retire this ownership generation before draining; never retry numeric
            # fds after close errors. Still close the transferred job after any pending error.
            # Snapshot/clear/iteration bytecodes retain interrupt windows, not atomic cleanup.
            doomed = tuple(pending)
            pending.clear()
            pending_error: BaseException | None = None
            close_error: BaseException | None = None
            try:
                _close_descriptors(doomed)
            except BaseException as error:
                pending_error = error
            try:
                self.close()
            except BaseException as error:
                close_error = error
            # Interrupts are BaseException outside Exception. An interrupt primary wins;
            # otherwise the first cleanup interrupt wins, after every phase has run.
            if not isinstance(primary_error, Exception):
                raise
            for candidate_error in (pending_error, close_error):
                if candidate_error is not None and not isinstance(candidate_error, Exception):
                    raise candidate_error  # noqa: B904 - keep startup error as native context.
            if pending_error is not None:
                raise pending_error  # noqa: B904 - keep startup error as native context.
            if close_error is not None and not isinstance(
                close_error, (OSError, RuntimeError, TimeoutError, subprocess.TimeoutExpired)
            ):
                raise close_error  # noqa: B904 - keep startup error as native context.
            # No tool may fork until a complete config is sent. A failed systemd launch
            # can therefore select supervisor mode only after that exact owner is reaped.
            if (
                self.mode == "cgroup_scope"
                and self._preference == "auto"
                and not config_sent
                and self.process is not None
                and self.process.poll() is not None
            ):
                self.process = None
                self._stats = None
                self._closed = False
                self._cgroup = None
                self._cgroup_identity = None
                self._scope_teardown_done = False
                self.mode = "supervisor"
                self.reason = "cgroup_scope_unavailable"
                return self.spawn(
                    pin,
                    argv,
                    descriptors=descriptors,
                    environment=environment,
                    cwd=cwd,
                    stdin=stdin,
                    stdout=stdout,
                    stderr=stderr,
                )
            raise

    def close_lifeline(self) -> None:
        if self._lifeline is not None:
            # CRITICAL: Linux can release then report a close error; detach first so
            # a later close cannot close another resource that reused this fd.
            lifeline = self._lifeline
            self._lifeline = None
            os.close(lifeline)

    def wait(self, timeout: float | None = None) -> JobStats:
        if sys.platform != "linux":
            raise RuntimeError("native_supervisor_unavailable")
        if self._stats is not None:
            return self._stats
        if self.process is None or self._status is None:
            raise RuntimeError("job_not_started")
        deadline = time.monotonic() + (self.limits.wall_seconds + 5 if timeout is None else timeout)
        os.set_blocking(self._status, False)
        payload = bytearray()
        while time.monotonic() < deadline:
            if wait_ready((self._status,), min(0.1, max(0, deadline - time.monotonic()))):
                part = os.read(self._status, STATUS_LIMIT + 1 - len(payload))
                if not part:
                    break
                payload.extend(part)
                if len(payload) > STATUS_LIMIT:
                    raise RuntimeError("job_status_too_large")
        else:
            raise TimeoutError("job_status_deadline")
        remaining = max(0.01, deadline - time.monotonic())
        self.process.wait(timeout=remaining)
        try:
            value = json.loads(payload)
            if (
                not isinstance(value, dict)
                or set(value)
                != {
                    "schema",
                    "reason",
                    "exit_code",
                    "cleanup_succeeded",
                    "limits_verified",
                    "usage",
                }
                or value["schema"] != SCHEMA
            ):
                raise ValueError
            if value["reason"] not in {
                "startup_failed",
                "tool_exited",
                "deadline",
                "owner_closed",
                "process_limit",
            }:
                raise ValueError
            if (
                type(value["cleanup_succeeded"]) is not bool
                or type(value["limits_verified"]) is not bool
                or value["exit_code"] is not None
                and type(value["exit_code"]) is not int
            ):
                raise ValueError
            usage = value["usage"]
            if not isinstance(usage, dict) or set(usage) != {"cpu_seconds", "max_rss_kib"}:
                raise ValueError
            import math

            if any(
                type(x) not in {int, float} or not math.isfinite(x) or x < 0 for x in usage.values()
            ):
                raise ValueError
        except (ValueError, TypeError, KeyError):
            raise RuntimeError("invalid_job_status") from None
        cleanup = value["cleanup_succeeded"] and self.process.returncode == 0
        peak, cpu = None, None
        if self._cgroup is not None:
            try:
                while True:
                    try:
                        peak_path = self._cgroup / "memory.peak"
                        if peak_path.exists():
                            peak = int(peak_path.read_text(encoding="ascii"))
                        cgroup_usage = (self._cgroup / "cpu.stat").read_text(encoding="ascii")
                        counters = dict(row.split() for row in cgroup_usage.splitlines())
                        cpu = int(counters["usage_usec"])
                        break
                    except OSError as error:
                        # IMPORTANT: exists() cannot protect a kernfs read from ENODEV.
                        # Only confirmed collection within wait's deadline excuses it;
                        # the independent teardown result must still succeed below.
                        if error.errno not in {errno.ENOENT, errno.ENODEV}:
                            raise
                        try:
                            current = self._cgroup.lstat()
                        except FileNotFoundError:
                            break
                        if (
                            self._cgroup_identity is not None
                            and (current.st_dev, current.st_ino) != self._cgroup_identity
                        ):
                            break
                        if time.monotonic() >= deadline:
                            raise
                        time.sleep(0.01)
            except FileNotFoundError:
                # A collected kernel cgroup can be removed only after it is empty.
                cleanup = cleanup and not self._cgroup.exists()
            except (OSError, ValueError, KeyError):
                cleanup = False
        scope_empty = self._teardown_scope()
        cleanup = cleanup and scope_empty
        # CRITICAL: true only when every limit was read back where it is enforced. In a scope the
        # memory, swap and task limits were read at admission; without one the memory limit is
        # enforced by `RLIMIT_AS`, so a job that set none is not verified.
        verified = value["limits_verified"] and (
            self._cgroup is not None
            if self.mode == "cgroup_scope"
            else self.limits.address_space_bytes is not None
        )
        self._stats = JobStats(
            self.mode,
            value["reason"],
            value["exit_code"],
            cleanup,
            float(usage["cpu_seconds"]),
            float(usage["max_rss_kib"]),
            peak,
            cpu,
            verified,
        )
        return self._stats

    def close(self) -> None:
        try:
            self._release_owner()
        except subprocess.TimeoutExpired as error:
            # Callers catch built-in errors; only this module imports `subprocess`.
            raise TimeoutError("job_cleanup_timed_out") from error

    def _release_owner(self) -> None:
        if sys.platform != "linux":
            raise RuntimeError("native_supervisor_unavailable")
        if self._closed:
            return
        primary_error = sys.exc_info()[1]
        primary_interrupt = primary_error is not None and not isinstance(primary_error, Exception)
        self._closed = True
        errors: list[BaseException] = []
        close_error: BaseException | None = None
        scope_error: BaseException | None = None
        reap_error: BaseException | None = None
        drain_error: BaseException | None = None
        scope_empty = True
        try:
            try:
                self.close_lifeline()
            except BaseException as error:
                errors.append(error)
                close_error = error
            # CRITICAL: writer release can deliver EOF even when close raises. Always allow
            # the bounded wait before emergency kill, so escaped descendants get EOF cleanup.
            try:
                if self.process is not None and self._stats is None:
                    self.wait(timeout=4)
            except BaseException as error:
                errors.append(error)
                if not primary_interrupt:
                    if close_error is not None and (
                        not isinstance(close_error, Exception) or isinstance(error, Exception)
                    ):
                        raise close_error  # noqa: B904 - retain the wait error as native context.
                    raise
            if close_error is not None and not primary_interrupt:
                raise close_error
        finally:
            # CRITICAL: let the selected error propagate through finally. Holding it only in
            # a local clears sys.exc_info(), so nested scope drains wrongly surface OSError.
            # Protect every later phase; an active entry interrupt wins, otherwise the first
            # cleanup interrupt (BaseException outside Exception) wins after the full drain.
            try:
                try:
                    scope_empty = self._teardown_scope()
                except BaseException as error:
                    errors.append(error)
                    scope_error = error
                if self.process is not None:
                    needs_reap = True
                    try:
                        needs_reap = self.process.poll() is None
                    except BaseException as error:
                        errors.append(error)
                        reap_error = error
                    if needs_reap and self._pidfd is not None:
                        # CRITICAL: poll failure cannot skip identity-bound cleanup. Dispatch
                        # and reap are separate attempts: ESRCH or another dispatch fault
                        # still requires one bounded reap, never a signal retry. An interrupt
                        # before dispatch may prevent the signal and the reap may time out;
                        # lifeline EOF is the primary teardown.
                        try:
                            pidfd_send_signal(self._pidfd, signal.SIGKILL, signal)
                        except ProcessLookupError:
                            pass
                        except BaseException as error:
                            errors.append(error)
                            if reap_error is None:
                                reap_error = error
                        try:
                            self.process.wait(timeout=2)
                        except BaseException as error:
                            errors.append(error)
                            if reap_error is None:
                                reap_error = error
                if not primary_interrupt:
                    for candidate_error in errors:
                        if not isinstance(candidate_error, Exception):
                            raise candidate_error
                    selected = scope_error if scope_error is not None else reap_error
                    if selected is not None:
                        raise selected
                    if not scope_empty and sys.exc_info()[1] is None:
                        raise RuntimeError("cgroup_cleanup_failed")
            finally:
                active_error = sys.exc_info()[1]
                # Retire ownership before the complete no-retry drain; snapshot/assignment/
                # iteration remain interruptible bytecodes, not signal-atomic finalization.
                descriptors = [fd for fd in (self._status, self._pidfd) if fd is not None]
                self._status = self._pidfd = None
                try:
                    _close_descriptors(descriptors)
                except BaseException as error:
                    errors.append(error)
                    drain_error = error
                if not primary_interrupt:
                    for candidate_error in errors:
                        if not isinstance(candidate_error, Exception):
                            raise candidate_error
                    if drain_error is not None and (
                        not isinstance(drain_error, OSError) or active_error is None
                    ):
                        raise drain_error


@contextmanager
def open_job(limits: JobLimits, *, prefer: str = "auto") -> Iterator[PosixJob]:
    job = PosixJob(limits, prefer=prefer)
    try:
        yield job
    finally:
        job.close()
