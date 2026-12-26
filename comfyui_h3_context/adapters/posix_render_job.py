"""Linux render jobs: a pinned tool under the contained POSIX tool job.

The session offers what the Windows render session offers, so the render, probe and preview code
use either one. This is Linux-only code of the renderer's bound set.

POSIX has no share-deny handle. What is claimed here is detection, never exclusion: a replaced or
rewritten file is found and fails the job, and nothing stops the replacement itself.
"""

from __future__ import annotations

import hashlib
import math
import os
import re
import secrets
import stat
import sys
import threading
import time
from collections.abc import Callable, Collection, Iterator, Mapping
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import NoReturn, SupportsIndex

from ..core.authoring_render_jobs import RenderJobLimits
from ..core.authoring_render_receipts import MeasuredRenderOutput
from ..core.composition_contract import MAX_CLIPS
from ..core.render_planner import RenderPlanV1
from ..core.safe_paths import validate_directory, validate_regular_file
from .authoring_render_executor import (
    PreparedRenderAssets,
    RenderPreparationError,
    _prepared_fingerprints,
    _require_rendered_output,
)
from .authoring_render_graph import build_render_graph
from .authoring_render_probe import (
    _MP4_HEADER,
    RenderProbeError,
    _integer,
    _observe_output,
    _probe_answer,
    _probe_arguments,
)
from .authoring_render_process import (
    ProcessControl,
    RenderProcessError,
    RenderProcessObservation,
    RenderProcessResult,
    _guard,
)
from .posix_containment import JobLimits, JobStats, PosixJob, ToolProcess, tool_environment
from .posix_exec_pin import (
    PosixPinError,
    PosixPinnedExecutable,
    _has_sealed_memfd,
    _required_seals,
    pin_posix_executable,
)
from .posix_job_supervisor import (
    ARGUMENT_LIMIT,
    create_sealable_memfd,
    seal_value,
    wait_ready,
)

_DEFAULT_LIMITS = RenderJobLimits()
_PIN_TOKEN = object()
_DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
_TICKS_PER_SECOND = 10_000_000
# Linux signal numbers, spelled out because `signal` has no names for them on every platform.
_SIGKILL, _SIGXCPU, _SIGXFSZ = 9, 24, 25
# The share of its CPU budget that the figure read here shows at least when the kernel ended the
# tool for that budget on its own clock.
_CPU_STOP_SHARE = 0.9
# Set from a calibration of the accepted corpus in both containment modes on x86-64 Linux
# (32 CPUs). The address space is 1.25 times the largest virtual size a tool reached
# under the supervisor in the cases that pass under the 1 GiB scope, rounded up to a
# whole GiB. Measured: 3.02 GiB (long_run/); most threads 68.
# CRITICAL: where no user manager exists this is the only memory limit. Set lower, FFmpeg fails
# its allocations in the middle of a render; left unset, no job outside a cgroup scope is
# verified and the renderer refuses its output. Measure again before changing either value.
_ADDRESS_SPACE_BYTES: int | None = 4 * 1024**3
_TASKS = 256
_OPEN_FILES_FLOOR, _OPEN_FILES_SPARE = 128, 64
# A replay input serves at least two placements of one plan, and opens its file once more.
_MAX_REPLAY_INPUTS = MAX_CLIPS // 2
_MAX_STAGED_BYTES = 64 * 1024 * 1024
_BLOCK = 1024 * 1024


def render_job_limits(
    limits: RenderJobLimits, *, wall_seconds: float, cpu_seconds: int, held: int
) -> JobLimits:
    """The limits of one tool run. ``held`` is the number of descriptors the tool is handed."""
    return JobLimits(
        wall_seconds=min(86400.0, max(0.001, wall_seconds)),
        cpu_seconds=cpu_seconds,
        address_space_bytes=_ADDRESS_SPACE_BYTES,
        file_size_bytes=limits.max_staging_bytes,
        # CRITICAL: a held file is open twice in the tool: the descriptor it was handed, and the
        # one it opens itself from `/proc/self/fd/N`, once more for each replay. Counting each
        # file once runs out below the number of inputs a plan may have.
        open_files=max(_OPEN_FILES_FLOOR, 2 * held + _MAX_REPLAY_INPUTS + _OPEN_FILES_SPARE),
        max_processes=limits.child_processes,
        memory_bytes=limits.child_memory_bytes,
        tasks=_TASKS,
    )


def used_cpu_seconds(stats: JobStats) -> float:
    """The scope's figure where there is one, else what the supervisor read from the tool."""
    if stats.cgroup_cpu_usec is not None:
        return stats.cgroup_cpu_usec / 1_000_000
    return stats.cpu_seconds


def render_result(
    stats: JobStats, *, stdout: bytes, diagnostic_bytes: int, cpu_budget: int
) -> RenderProcessResult:
    """Read a finished job as the render session's result, refusing what it cannot report."""
    if not stats.cleanup_succeeded:
        raise RenderProcessError("cleanup_failed")
    if stats.reason == "deadline":
        raise RenderProcessError("deadline")
    if stats.reason == "process_limit":
        raise RenderProcessError("resource_limit")
    if stats.reason != "tool_exited" or stats.exit_code is None:
        raise RenderProcessError("process_failed")
    cpu = used_cpu_seconds(stats)
    # CRITICAL: the CPU budget is read from the figures, not from the signal. The soft and hard
    # limits are equal, so the kernel ends the tool with SIGKILL, as running out of memory does.
    # Two clocks are involved. The kernel holds the limit against its tick-sampled user and system
    # time; the figure here is the scheduler's run time (`rusage`, or the scope's `cpu.stat`), which
    # can be a little below the budget at that same moment. So a SIGKILL this job did not send (the
    # reason is still `tool_exited`) close under the budget is the CPU limit too. Comparing with the
    # whole budget alone names such a stop as an ordinary failed tool, now and then.
    if (
        cpu >= cpu_budget
        or (stats.exit_code == -_SIGKILL and cpu >= cpu_budget * _CPU_STOP_SHARE)
        or stats.exit_code in {-_SIGXCPU, -_SIGXFSZ}
    ):
        raise RenderProcessError("resource_limit")
    return RenderProcessResult(
        exit_code=stats.exit_code,
        stdout=stdout,
        diagnostic_bytes=diagnostic_bytes,
        active_processes=0,
        peak_committed_bytes=stats.peak_committed_bytes,
        cpu_ticks=int(cpu * _TICKS_PER_SECOND),
        limits_verified=stats.limits_verified,
    )


class PosixRenderExecutable:
    """One admitted tool. It stays usable while a run borrows it, as the Windows pin does."""

    def __init__(
        self, pin: PosixPinnedExecutable, fingerprint: str, scope: ExitStack, token: object
    ):
        if token is not _PIN_TOKEN:
            raise RenderProcessError("runtime_unavailable")
        self._pin = pin
        self.fingerprint = fingerprint
        self._scope = scope
        self._closed = False
        self._lock = threading.RLock()
        self._borrowers = 0

    def __repr__(self) -> str:
        return "<PinnedAuthoringRenderExecutable opaque>"

    def __copy__(self) -> NoReturn:
        raise TypeError("executable pins are not copyable")

    def __deepcopy__(self, _memo: object) -> NoReturn:
        raise TypeError("executable pins are not copyable")

    def __reduce_ex__(self, _protocol: SupportsIndex) -> NoReturn:
        raise TypeError("executable pins are not serializable")

    def require_current(self) -> None:
        with self._lock:
            if self._closed:
                raise RenderProcessError("runtime_unavailable")
            try:
                self._pin.validate()
            except (PosixPinError, OSError, RuntimeError):
                raise RenderProcessError("runtime_unavailable") from None

    def _borrow(self) -> None:
        with self._lock:
            self.require_current()
            self._borrowers += 1

    def _release(self) -> None:
        with self._lock:
            self._borrowers -= 1
            if self._closed and not self._borrowers:
                self._close_scope()

    def _close_scope(self) -> None:
        # The pin checks the file once more as it closes; a changed tool is reported, not ignored.
        try:
            self._scope.close()
        except (PosixPinError, OSError, RuntimeError):
            raise RenderProcessError("runtime_unavailable") from None

    def __enter__(self) -> PosixRenderExecutable:
        self.require_current()
        return self

    def __exit__(self, *_error: object) -> None:
        self.close()

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            if not self._borrowers:
                self._close_scope()


def pin_posix_render_executable(
    path: Path, fingerprint: str, *, control: ProcessControl
) -> PosixRenderExecutable:
    if sys.platform != "linux":
        raise RenderProcessError("runtime_unavailable")
    _guard(control)
    if type(fingerprint) is not str or _DIGEST.fullmatch(fingerprint) is None:
        raise RenderProcessError("runtime_unavailable")
    scope = ExitStack()
    try:
        pin = scope.enter_context(
            pin_posix_executable(
                path, fingerprint.removeprefix("sha256:"), charge=lambda _count: _guard(control)
            )
        )
        _guard(control)
        return PosixRenderExecutable(pin, fingerprint, scope, _PIN_TOKEN)
    except BaseException as exc:
        # The pin sees the failure and only closes: its closing check must not replace the reason.
        scope.__exit__(type(exc), exc, exc.__traceback__)
        if isinstance(exc, RenderProcessError):
            raise
        if isinstance(exc, Exception):
            raise RenderProcessError("runtime_unavailable") from None
        raise


class PosixRenderProcessSession:
    """Sequential tool runs under one cumulative CPU budget. Each run is its own contained job."""

    # Declared here so a check for another platform, where `__init__` refuses, still knows them.
    _limits: RenderJobLimits
    _observer: Callable[[RenderProcessObservation], None] | None
    _prefer: str
    _session_id: str
    _cpu_seconds: float
    _lock: threading.Lock
    _stop: threading.Event
    _closed: bool

    def __init__(
        self,
        *,
        limits: RenderJobLimits = _DEFAULT_LIMITS,
        observer: Callable[[RenderProcessObservation], None] | None = None,
        prefer: str = "auto",
    ) -> None:
        if sys.platform != "linux":
            raise RenderProcessError("runtime_unavailable")
        if type(limits) is not RenderJobLimits or (observer is not None and not callable(observer)):
            raise RenderProcessError("invalid_request")
        self._limits = limits
        self._observer = observer
        self._prefer = prefer
        self._session_id = secrets.token_hex(16)
        self._cpu_seconds = 0.0
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._closed = False

    def __repr__(self) -> str:
        return "<PosixAuthoringRenderProcessSession opaque>"

    def __copy__(self) -> NoReturn:
        raise TypeError("process sessions are not copyable")

    def __deepcopy__(self, _memo: object) -> NoReturn:
        raise TypeError("process sessions are not copyable")

    def __reduce_ex__(self, _protocol: SupportsIndex) -> NoReturn:
        raise TypeError("process sessions are not serializable")

    def __enter__(self) -> PosixRenderProcessSession:
        if self._closed:
            raise RenderProcessError("session_closed")
        return self

    def __exit__(self, *_error: object) -> None:
        self.close()

    @property
    def active_processes(self) -> int:
        # A run reaps its own job before it returns, so only a run in progress can hold a process.
        return int(self._lock.locked())

    def _check(self, control: ProcessControl) -> None:
        if self._stop.is_set():
            raise RenderProcessError("cancelled")
        _guard(control)
        if self._cpu_seconds >= self._limits.child_cpu_seconds:
            raise RenderProcessError("resource_limit")

    def run(
        self,
        executable: PosixRenderExecutable,
        arguments: tuple[str, ...],
        *,
        cwd: Path,
        control: ProcessControl,
        maximum_stdout: int = 65536,
        check_staging: Callable[[], object] | None = None,
        descriptors: tuple[int, ...] = (),
    ) -> RenderProcessResult:
        """Run the pinned tool once. ``descriptors`` are the held files its arguments name."""
        if (
            type(executable) is not PosixRenderExecutable
            or type(arguments) is not tuple
            # The executable takes one of the job's argument places.
            or len(arguments) >= ARGUMENT_LIMIT
            or any(type(arg) is not str or len(arg) > 4096 or "\0" in arg for arg in arguments)
            or type(maximum_stdout) is not int
            or not 1 <= maximum_stdout <= self._limits.max_probe_bytes
            or (check_staging is not None and not callable(check_staging))
            or type(descriptors) is not tuple
        ):
            raise RenderProcessError("invalid_request")
        if not self._lock.acquire(blocking=False):
            raise RenderProcessError("resource_limit")
        try:
            if self._closed:
                raise RenderProcessError("session_closed")
            self._check(control)
            executable._borrow()
            try:
                return self._run(
                    executable,
                    arguments,
                    cwd=cwd,
                    control=control,
                    maximum_stdout=maximum_stdout,
                    check_staging=check_staging,
                    descriptors=descriptors,
                )
            finally:
                executable._release()
        except BaseException as exc:
            self._stop.set()
            if isinstance(exc, RenderProcessError):
                raise
            if isinstance(exc, Exception):
                raise RenderProcessError("process_failed") from None
            raise
        finally:
            self._lock.release()

    def _run(
        self,
        executable: PosixRenderExecutable,
        arguments: tuple[str, ...],
        *,
        cwd: Path,
        control: ProcessControl,
        maximum_stdout: int,
        check_staging: Callable[[], object] | None,
        descriptors: tuple[int, ...],
    ) -> RenderProcessResult:
        if sys.platform != "linux":
            raise RenderProcessError("runtime_unavailable")
        directory = validate_directory(cwd)
        budget = self._limits.child_cpu_seconds - math.ceil(self._cpu_seconds)
        if budget <= 0:
            raise RenderProcessError("resource_limit")
        job = PosixJob(
            render_job_limits(
                self._limits,
                wall_seconds=control.deadline - time.monotonic(),
                cpu_seconds=budget,
                held=len(descriptors),
            ),
            prefer=self._prefer,
        )
        ends: set[int] = set()
        try:
            stdout_read, stdout_write = os.pipe2(os.O_CLOEXEC)
            ends.update((stdout_read, stdout_write))
            stderr_read, stderr_write = os.pipe2(os.O_CLOEXEC)
            ends.update((stderr_read, stderr_write))
            process = job.spawn(
                executable._pin,
                (str(executable._pin.path), *arguments),
                descriptors=descriptors,
                environment=tool_environment(directory),
                cwd=directory,
                stdout=stdout_write,
                stderr=stderr_write,
            )
            for writer in (stdout_write, stderr_write):
                ends.remove(writer)
                os.close(writer)
            stdout, diagnostic_bytes = self._drain(
                process,
                stdout_read,
                stderr_read,
                control=control,
                maximum_stdout=maximum_stdout,
                check_staging=check_staging,
            )
            stats = job.wait()
        finally:
            for fd in ends:
                os.close(fd)
            try:
                job.close()
            except (OSError, RuntimeError, TimeoutError):
                raise RenderProcessError("cleanup_failed") from None
        self._cpu_seconds += used_cpu_seconds(stats)
        result = render_result(
            stats, stdout=stdout, diagnostic_bytes=diagnostic_bytes, cpu_budget=budget
        )
        if self._observer is not None:
            resident = int(stats.max_rss_kib * 1024)
            self._observer(
                RenderProcessObservation(
                    session_id=self._session_id,
                    run_id=secrets.token_hex(16),
                    # The job's owning process: the tool itself is a child of the supervisor.
                    process_id=process.pid,
                    executable_fingerprint=executable.fingerprint,
                    job_membership_verified=stats.mode == "cgroup_scope" and stats.limits_verified,
                    working_set_valid=resident > 0,
                    working_set_failure=None if resident > 0 else "working_set_unavailable",
                    working_set_sample_count=int(resident > 0),
                    peak_working_set_bytes=resident,
                    peak_committed_bytes=result.peak_committed_bytes,
                    limits_verified=result.limits_verified,
                )
            )
        return result

    def _drain(
        self,
        process: ToolProcess,
        stdout_read: int,
        stderr_read: int,
        *,
        control: ProcessControl,
        maximum_stdout: int,
        check_staging: Callable[[], object] | None,
    ) -> tuple[bytes, int]:
        """Read both streams to their end under the run's bounds, checking control throughout."""
        if sys.platform != "linux":
            raise RenderProcessError("runtime_unavailable")
        readable = {stdout_read, stderr_read}
        stdout = bytearray()
        diagnostic_bytes = 0
        exited: float | None = None
        while readable or process.poll() is None:
            self._check(control)
            if check_staging is not None:
                check_staging()
            for fd in wait_ready(tuple(readable), 0.01):
                block = os.read(fd, 65536)
                if not block:
                    readable.discard(fd)
                elif fd == stdout_read:
                    stdout.extend(block)
                else:
                    diagnostic_bytes += len(block)
            if len(stdout) > maximum_stdout or diagnostic_bytes > self._limits.max_probe_bytes:
                raise RenderProcessError("resource_limit")
            if readable and process.poll() is not None:
                # The supervisor ends every process of the job before it exits. A stream still
                # open after the grace period means one escaped.
                if exited is None:
                    exited = time.monotonic()
                elif time.monotonic() - exited > self._limits.cleanup_grace_seconds:
                    raise RenderProcessError("cleanup_failed")
        return bytes(stdout), diagnostic_bytes

    def close(self) -> None:
        self._stop.set()
        if not self._lock.acquire(timeout=self._limits.cleanup_grace_seconds):
            raise RenderProcessError("cleanup_failed")
        self._closed = True
        self._lock.release()


def _stamp(value: os.stat_result) -> tuple[int, int, int, int, int]:
    return value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns


def _held_digest(
    fd: int,
    control: ProcessControl,
    sink: bytearray | None = None,
    maximum: int = _MAX_STAGED_BYTES,
) -> str:
    """Hash a held file by offset, so the position the tool shares is never moved."""
    if sys.platform != "linux":
        raise RenderPreparationError("runtime_unavailable")
    digest = hashlib.sha256()
    total = 0
    while True:
        _guard(control)
        block = os.pread(fd, _BLOCK, total)
        if not block:
            return "sha256:" + digest.hexdigest()
        total += len(block)
        if total > maximum:
            raise RenderPreparationError("source_invalid")
        digest.update(block)
        if sink is not None:
            sink.extend(block)


class HeldStageInputs:
    """The staged files of one render, under the names the tool is given."""

    def __init__(self) -> None:
        self._names: dict[Path, str] = {}
        self._passed: list[int] = []
        self._owned: list[int] = []

    @property
    def descriptors(self) -> tuple[int, ...]:
        return tuple(self._passed)

    def locate(self, path: Path) -> str:
        return self._names.get(path, path.name)

    def _hand_over(self, fd: int) -> str:
        self._passed.append(fd)
        return f"/proc/self/fd/{fd}"

    def seal(self, data: bytes) -> str:
        """Hand the tool these bytes in a sealed memory file, which nothing can change."""
        if sys.platform != "linux" or not _has_sealed_memfd():
            raise RenderPreparationError("runtime_unavailable")
        import fcntl

        fd = create_sealable_memfd("authoring-render-input", os, fcntl)
        self._owned.append(fd)
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise RenderPreparationError("source_invalid")
            view = view[written:]
        fcntl.fcntl(fd, seal_value(fcntl, "F_ADD_SEALS"), _required_seals())
        return self._hand_over(fd)

    def _close(self) -> None:
        owned, self._owned = self._owned, []
        for fd in owned:
            os.close(fd)


@contextmanager
def hold_stage_inputs(
    directory: Path,
    staged_names: Collection[str],
    fingerprints: Mapping[Path, str],
    *,
    passed: Collection[Path],
    sealed: Collection[Path],
    control: ProcessControl,
    maximum_bytes: int = _MAX_STAGED_BYTES,
) -> Iterator[HeldStageInputs]:
    """Open each staged file once, prove its bytes, and prove them again after the tool has run.

    A file in ``sealed`` is copied into a sealed memory file, a file in ``passed`` is handed to the
    tool as the descriptor held here, and any other file is opened by the tool under its own name.
    """
    if sys.platform != "linux":
        raise RenderPreparationError("runtime_unavailable")
    held = HeldStageInputs()
    checks: list[tuple[Path, int, tuple[int, int, int, int, int], str]] = []
    try:
        try:
            for path, expected in fingerprints.items():
                _guard(control)
                if (
                    path.parent != directory
                    or path.name not in staged_names
                    or path.name == "output.mp4"
                ):
                    raise RenderPreparationError("source_invalid")
                # CRITICAL: what follows detects a change; it excludes nobody. Do not add an
                # advisory lock (`flock`, `lockf`): a writer that ignores it is not stopped, and
                # the lock would claim an exclusion that does not exist.
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
                held._owned.append(fd)
                metadata = os.fstat(fd)
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
                    raise RenderPreparationError("source_invalid")
                copy = bytearray() if path in sealed else None
                if _held_digest(fd, control, copy, maximum_bytes) != expected:
                    raise RenderPreparationError("source_invalid")
                checks.append((path, fd, _stamp(metadata), expected))
                if copy is not None:
                    held._names[path] = held.seal(bytes(copy))
                elif path in passed:
                    held._names[path] = held._hand_over(fd)
        except OSError:
            raise RenderPreparationError("source_invalid") from None
        yield held
        try:
            for path, fd, stamp, expected in checks:
                # The held file must be unchanged, and its name must still lead to it: a file the
                # tool opens by name is otherwise replaced without touching what is held.
                if (
                    _stamp(os.fstat(fd)) != stamp
                    or _stamp(os.stat(path, follow_symlinks=False)) != stamp
                    or _held_digest(fd, control, None, maximum_bytes) != expected
                ):
                    raise RenderPreparationError("source_invalid")
        except OSError:
            raise RenderPreparationError("source_invalid") from None
    finally:
        held._close()


def run_staged_render(
    *,
    plan: RenderPlanV1,
    prepared: object,
    renderer: object,
    session: object,
    control: ProcessControl,
) -> None:
    """The Linux form of one prepared render: held inputs, a sealed graph, the contained job."""
    _guard(control)
    if (
        type(prepared) is not PreparedRenderAssets
        or type(renderer) is not PosixRenderExecutable
        or type(session) is not PosixRenderProcessSession
    ):
        raise RenderPreparationError("plan_mismatch")
    stage = prepared._stage
    if stage.output_path.exists():
        raise RenderProcessError("process_failed")
    stage.check_budget()
    with hold_stage_inputs(
        stage.output_path.parent,
        stage._files,
        _prepared_fingerprints(prepared),
        passed={row.path for row in prepared.media},
        sealed={text.font_path for text in prepared.texts},
        control=control,
    ) as inputs:
        program = build_render_graph(plan=plan, prepared=prepared, locate=inputs.locate)
        graph = inputs.seal(program.filter_graph.encode("utf-8"))
        measured = session.run(
            renderer,
            ("-filter_complex_script", graph, *program.arguments),
            cwd=stage.output_path.parent,
            control=control,
            check_staging=stage.check_budget,
            descriptors=inputs.descriptors,
        )
    # The inputs are proved unchanged before the output of the run is looked at.
    _require_rendered_output(measured, stage, control)


def measure_held_output(
    *,
    path: Path,
    probe: object,
    session: object,
    control: ProcessControl,
    limits: RenderJobLimits,
    check_staging: Callable[[], object] | None,
) -> MeasuredRenderOutput:
    """The Linux form of one output measurement: every query reads one held descriptor."""
    if (
        sys.platform != "linux"
        or type(limits) is not RenderJobLimits
        or type(probe) is not PosixRenderExecutable
        or type(session) is not PosixRenderProcessSession
    ):
        raise RenderProbeError()
    try:
        _guard(control)
        admitted = validate_regular_file(path, maximum_bytes=limits.max_output_bytes)
        descriptor = os.open(admitted, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            metadata = os.fstat(descriptor)
            stamp = _stamp(metadata)
            if _stamp(os.stat(admitted, follow_symlinks=False)) != stamp or metadata.st_nlink != 1:
                raise RenderProbeError()
            _integer(metadata.st_size, 32, limits.max_output_bytes)
            if os.pread(descriptor, 32, 0) != _MP4_HEADER:
                raise RenderProbeError()

            def fingerprint() -> str:
                digest = hashlib.sha256()
                total = 0
                while True:
                    _guard(control)
                    block = os.pread(descriptor, _BLOCK, total)
                    if not block:
                        break
                    total += len(block)
                    if total > limits.max_output_bytes:
                        raise RenderProbeError()
                    digest.update(block)
                if total != metadata.st_size:
                    raise RenderProbeError()
                return "sha256:" + digest.hexdigest()

            def extract(query: tuple[str, ...]) -> bytes:
                return _probe_answer(
                    session.run(
                        probe,
                        _probe_arguments(query, f"/proc/self/fd/{descriptor}"),
                        cwd=admitted.parent,
                        control=control,
                        maximum_stdout=limits.max_probe_bytes,
                        check_staging=check_staging,
                        descriptors=(descriptor,),
                    )
                )

            observed = _observe_output(
                extract, fingerprint=fingerprint, byte_length=metadata.st_size, limits=limits
            )
            # The bytes measured are the held file's; its name must still lead to that file.
            if (
                _stamp(os.fstat(descriptor)) != stamp
                or _stamp(os.stat(admitted, follow_symlinks=False)) != stamp
            ):
                raise RenderProbeError()
            _guard(control)
            return observed
        finally:
            os.close(descriptor)
    except (RenderProbeError, RenderProcessError):
        raise
    except Exception:
        raise RenderProbeError() from None


def run_held(
    session: object,
    executable: object,
    arguments: tuple[str, ...],
    *,
    cwd: Path,
    control: ProcessControl,
    check_staging: Callable[[], object] | None,
    descriptors: tuple[int, ...],
) -> RenderProcessResult:
    """One run that is handed held files, for a caller outside the renderer's own modules."""
    if type(session) is not PosixRenderProcessSession or type(executable) is not (
        PosixRenderExecutable
    ):
        raise RenderProcessError("invalid_request")
    return session.run(
        executable,
        arguments,
        cwd=cwd,
        control=control,
        check_staging=check_staging,
        descriptors=descriptors,
    )
