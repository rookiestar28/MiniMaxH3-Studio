"""The reference-video conversion job: conversion that never runs inside a request.

An authoring reference the editor cannot read as it is (a `.mov`, B-frames, an untagged phone clip)
is converted into a private copy. Three such sources, 1080p60 or 4K take longer than the host's
60 s fetch window, so the request that finds one answers `reference_conversion_required` and this
registry converts it in the background, with progress, cancel and a bounded lifetime. The editor
then initializes again and finds the converted copies already attached to the workspace's sources.
"""

from __future__ import annotations

import atexit
import logging
import secrets
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from functools import partial
from typing import Any, Protocol

from ..core.authoring_reference_conversion_protocol import (
    CONVERSION_FAILURE_CODES,
    CONVERSION_FINAL_STATES,
    CONVERSION_LISTED_SOURCE_CODES,
    CONVERSION_PROBE_CODES,
    JOB_CAP_SECONDS,
    JOB_TTL_SECONDS,
    MAX_CONCURRENT_CONVERSIONS,
    MAX_KEPT_JOBS,
    SOURCE_CAP_SECONDS,
    ConversionProtocolError,
    ConversionSourceError,
    conversion_status_wire,
)

_LOGGER = logging.getLogger(__name__)


class _Receipt(Protocol):
    """The part of a source-binding receipt this module reads.

    IMPORTANT: a structural type, not an import of the binding module. That module sits in the
    import cycle every composed component forms with the composition root, and the architecture
    inventory caps that cycle's size; any import of it, even for typing, would put this module in.
    """

    @property
    def released(self) -> bool: ...


class ReferenceConversionWorkspace(Protocol):
    """What the job asks of the workspace registry: the projection, the exact binding, and to list
    a source of that binding it can never use."""

    def reference_conversion_inputs(
        self, workspace_handle: str
    ) -> tuple[dict[str, object], _Receipt]: ...

    def refuse_reference_source(
        self, workspace_handle: str, receipt: Any, source_id: str, code: str
    ) -> bool: ...


class ConversionDriver(Protocol):
    """The render-source side of a conversion, handed in by the composition root.

    IMPORTANT: this module must not import the render source. It is built by the composition
    root, and an import back would put this module in the import cycle that root already forms
    with every component, which the architecture inventory caps in size.
    """

    def source_ids(self, projection: dict[str, object]) -> tuple[str, ...]: ...

    def convert(
        self,
        receipt: Any,
        source_id: str,
        *,
        cancellation: Any,
        report: Callable[[int], None],
        deadline: float,
    ) -> None: ...


class _Cancellation:
    """The probe the conversion polls: a cancel request, a released binding or a spent job."""

    def __init__(
        self,
        event: threading.Event,
        receipt: _Receipt | None,
        deadline: float,
        clock: Callable[[], float],
    ) -> None:
        self._event = event
        self._receipt = receipt
        self._deadline = deadline
        self._clock = clock

    def is_cancelled(self) -> bool:
        return (
            self._event.is_set()
            or (self._receipt is not None and self._receipt.released)
            or self._clock() >= self._deadline
        )


@dataclass(slots=True)
class _Job:
    handle: str
    workspace: str
    created_at: float
    cancel: threading.Event = field(default_factory=threading.Event)
    state: str = "queued"
    progress_bp: int = 0
    done: int = 0
    total: int = 0
    code: str | None = None
    finished_at: float | None = None

    def wire(self) -> dict[str, object]:
        return conversion_status_wire(
            job_handle=self.handle,
            workspace_handle=self.workspace,
            state=self.state,
            progress_bp=10_000 if self.state == "succeeded" else min(self.progress_bp, 9_999),
            sources_done=self.done,
            sources_total=self.total,
            code=self.code,
        )


class ReferenceConversionRegistry:
    """At most one conversion runs per process, four jobs are kept, a finished one expires."""

    def __init__(
        self,
        workspace: ReferenceConversionWorkspace,
        driver: ConversionDriver,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._workspace = workspace
        self._driver = driver
        self._clock = clock
        self._lock = threading.Lock()
        self._jobs: dict[str, _Job] = {}
        self._executor: ThreadPoolExecutor | None = None
        self._closed = False

    # -- request surface -------------------------------------------------------------------

    def create(self, workspace_handle: str) -> dict[str, object]:
        # CRITICAL: this method only validates and queues; it must return inside the request.
        # Reading the binding is a dictionary lookup under the workspace lock, never a probe or
        # a copy. Starting the conversion here instead would hold the host's fetch window.
        with self._lock:
            if self._closed:
                raise ConversionProtocolError("runtime_unavailable")
        self._workspace.reference_conversion_inputs(workspace_handle)
        with self._lock:
            if self._closed:
                raise ConversionProtocolError("runtime_unavailable")
            self._expire_locked()
            for job in self._jobs.values():
                if job.workspace == workspace_handle and job.state not in CONVERSION_FINAL_STATES:
                    return job.wire()
            if len(self._jobs) >= MAX_KEPT_JOBS:
                finished = [j for j in self._jobs.values() if j.state in CONVERSION_FINAL_STATES]
                if not finished:
                    raise ConversionProtocolError("resource_limit")
                del self._jobs[min(finished, key=lambda j: j.finished_at or 0.0).handle]
            job = _Job("arc_" + secrets.token_urlsafe(16), workspace_handle, self._clock())
            self._jobs[job.handle] = job
            if self._executor is None:
                self._executor = ThreadPoolExecutor(
                    max_workers=MAX_CONCURRENT_CONVERSIONS, thread_name_prefix="h3-reference"
                )
            try:
                self._executor.submit(self._run, job)
            except BaseException:
                del self._jobs[job.handle]
                raise
            return job.wire()

    def status(self, job_handle: str, workspace_handle: str) -> dict[str, object]:
        with self._lock:
            return self._owned_locked(job_handle, workspace_handle).wire()

    def cancel(self, job_handle: str, workspace_handle: str) -> dict[str, object]:
        with self._lock:
            job = self._owned_locked(job_handle, workspace_handle)
            if job.state not in CONVERSION_FINAL_STATES:
                job.cancel.set()
                if job.state == "queued":
                    # A queued job never starts: the worker reads this state first.
                    self._finish_locked(job, "cancelled", None)
            return job.wire()

    def busy(self) -> bool:
        with self._lock:
            return any(job.state == "running" for job in self._jobs.values())

    def close(self) -> None:
        with self._lock:
            self._closed = True
            for job in self._jobs.values():
                job.cancel.set()
            executor, self._executor = self._executor, None
        if executor is not None:
            # The workers poll their cancellation and stop their processes: wait for them here,
            # so shutdown never leaves a conversion or its leases behind.
            executor.shutdown(wait=True, cancel_futures=True)

    # -- state -----------------------------------------------------------------------------

    def _owned_locked(self, job_handle: str, workspace_handle: str) -> _Job:
        self._expire_locked()
        job = self._jobs.get(job_handle)
        # A job of another workspace is indistinguishable from an absent one.
        if job is None or job.workspace != workspace_handle:
            raise ConversionProtocolError("unavailable")
        return job

    def _expire_locked(self) -> None:
        now = self._clock()
        for handle in [
            job.handle
            for job in self._jobs.values()
            if job.finished_at is not None and now - job.finished_at >= JOB_TTL_SECONDS
        ]:
            del self._jobs[handle]

    def _finish_locked(self, job: _Job, state: str, code: str | None) -> None:
        if job.state in CONVERSION_FINAL_STATES:
            return
        job.state = state
        job.code = code
        job.finished_at = self._clock()
        if state == "succeeded":
            job.done = job.total
            job.progress_bp = 10_000

    def _set_progress(self, job: _Job, source_index: int, basis_points: float) -> None:
        with self._lock:
            if job.state != "running" or job.total <= 0:
                return
            value = (source_index * 10_000 + int(basis_points)) // job.total
            # IMPORTANT: progress never goes backwards and never reads finished before the end.
            job.progress_bp = max(job.progress_bp, min(9_999, value))

    # -- the worker ------------------------------------------------------------------------

    def _run(self, job: _Job) -> None:
        with self._lock:
            if job.state != "queued":
                return
            job.state = "running"
        deadline = self._clock() + JOB_CAP_SECONDS
        receipt: _Receipt | None = None
        try:
            projection, receipt = self._workspace.reference_conversion_inputs(job.workspace)
            ids = self._driver.source_ids(projection)
            with self._lock:
                job.total = len(ids)
            for index, source_id in enumerate(ids):
                cancellation = _Cancellation(job.cancel, receipt, deadline, self._clock)
                if cancellation.is_cancelled():
                    break
                try:
                    self._driver.convert(
                        receipt,
                        source_id,
                        cancellation=cancellation,
                        report=partial(self._set_progress, job, index),
                        deadline=min(deadline, self._clock() + SOURCE_CAP_SECONDS),
                    )
                except ConversionSourceError as exc:
                    if not self._set_aside(job, receipt, source_id, exc.code, cancellation):
                        raise
                with self._lock:
                    job.done = index + 1
            with self._lock:
                if job.cancel.is_set() or (receipt is not None and receipt.released):
                    self._finish_locked(job, "cancelled", None)
                elif job.done < job.total:
                    self._finish_locked(job, "failed", "source_timeout")
                else:
                    self._finish_locked(job, "succeeded", None)
        except ConversionSourceError as exc:
            self._fail(job, receipt, exc.code, deadline)
        except Exception as exc:  # noqa: BLE001 - a worker never dies silently
            # Only the class is logged: an exception message can carry a path.
            _LOGGER.warning("reference conversion job failed: error=%s", type(exc).__name__)
            self._fail(job, receipt, "reference_conversion_failed", deadline)

    def _set_aside(
        self,
        job: _Job,
        receipt: _Receipt | None,
        source_id: str,
        code: str,
        cancellation: _Cancellation,
    ) -> bool:
        """List a file the editor can never use and let the job go on; `False` keeps the failure."""

        # CRITICAL: a claim interrupted by a cancel also answers a probe code. Without this check a
        # cancel would list the file it interrupted as unusable.
        if cancellation.is_cancelled():
            return False
        listed = "reference_conversion_failed" if code in CONVERSION_PROBE_CODES else code
        if listed not in CONVERSION_LISTED_SOURCE_CODES:
            return False
        if not self._workspace.refuse_reference_source(job.workspace, receipt, source_id, listed):
            return False
        _LOGGER.info("reference conversion job listed a source as unusable: code=%s", listed)
        return True

    def _fail(
        self,
        job: _Job,
        receipt: _Receipt | None,
        code: str,
        deadline: float,
    ) -> None:
        with self._lock:
            if job.cancel.is_set() or (receipt is not None and receipt.released):
                self._finish_locked(job, "cancelled", None)
            elif self._clock() >= deadline:
                self._finish_locked(job, "failed", "source_timeout")
            else:
                published = (
                    code if code in CONVERSION_FAILURE_CODES else "reference_conversion_failed"
                )
                self._finish_locked(job, "failed", published)
                _LOGGER.info("reference conversion job refused: code=%s", published)


def build_reference_conversion_registry(
    *, workspace: ReferenceConversionWorkspace, driver: ConversionDriver
) -> ReferenceConversionRegistry:
    """The process's one conversion registry; nothing starts until the first job is created."""

    registry = ReferenceConversionRegistry(workspace, driver)
    atexit.register(registry.close)
    return registry
