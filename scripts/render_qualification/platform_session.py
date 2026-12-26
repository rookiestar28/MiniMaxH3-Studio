"""The one place that picks a platform: host class, executed subject and process session."""

from __future__ import annotations

import sys
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import Any, Final, cast

from comfyui_h3_context.adapters.authoring_render_process import (
    RenderProcessResult,
    WindowsRenderProcessSession,
)
from comfyui_h3_context.adapters.authoring_renderer_qualification import (
    profile_implementation_fingerprints,
)
from comfyui_h3_context.core.media_host_class import HostClass, running_host_class

# Both sessions report CPU time in 100 ns ticks.
_TICKS_PER_SECOND = 10_000_000
# What a Linux job's observation can claim about job membership, by the containment the job ran in.
_PROVABLE_MEMBERSHIP: Final = {"cgroup_scope": True, "supervisor": False}


def running_class() -> HostClass:
    host = running_host_class()
    if host is None:
        raise RuntimeError("host_class_unqualified")
    return host


def implementation_fingerprints() -> dict[str, str]:
    """The files the running platform's profile binds, as they are in this tree."""
    return profile_implementation_fingerprints(running_class())


def render_process_session(**options: Any) -> WindowsRenderProcessSession:
    # CRITICAL: return the platform class itself, never a wrapper or subclass. The product's
    # Linux render and measurement entry points require the exact POSIX class.
    if sys.platform == "linux":
        from comfyui_h3_context.adapters.posix_render_job import PosixRenderProcessSession

        return cast("WindowsRenderProcessSession", PosixRenderProcessSession(**options))
    return WindowsRenderProcessSession(**options)


def record_runs(session: WindowsRenderProcessSession) -> list[RenderProcessResult]:
    """Keep each run's result: a session without job accounting reports CPU time only there."""
    results: list[RenderProcessResult] = []
    run = session.run

    def recorded(*arguments: Any, **options: Any) -> RenderProcessResult:
        result = run(*arguments, **options)
        results.append(result)
        return result

    vars(session)["run"] = recorded
    return results


def child_cpu_seconds(
    session: WindowsRenderProcessSession, runs: list[RenderProcessResult]
) -> float:
    """CPU time of the session's children so far, the session still being open."""
    if sys.platform == "win32":
        accounting = session._accounting()
        return float(accounting.TotalUserTime + accounting.TotalKernelTime) / _TICKS_PER_SECOND
    # A POSIX result carries its own run's time; a Windows one carries the job's running total.
    return sum(result.cpu_ticks for result in runs) / _TICKS_PER_SECOND


@contextmanager
def job_modes() -> Iterator[Mapping[int, str] | None]:
    """The containment each job read back, by the process id its observation carries.

    ``None`` on Windows, where every job is a member of a job object. The product's job class is
    put back on exit.
    """
    if sys.platform != "linux":
        yield None
        return
    from comfyui_h3_context.adapters import posix_render_job

    module: Any = posix_render_job
    product: Any = module.PosixJob
    modes: dict[int, str] = {}

    class Recording(product):  # type: ignore[misc]
        def spawn(self, *arguments: Any, **options: Any) -> Any:
            process = super().spawn(*arguments, **options)
            self._spawned = process.pid
            return process

        def wait(self, *arguments: Any, **options: Any) -> Any:
            stats = super().wait(*arguments, **options)
            modes[self._spawned] = stats.mode
            return stats

    module.PosixJob = Recording
    try:
        yield modes
    finally:
        module.PosixJob = product


def membership_as_proved(
    observations: Sequence[Mapping[str, Any]], modes: Mapping[int, str] | None
) -> bool:
    """Each observation claims exactly the job membership its job's containment can prove."""
    # CRITICAL: the supervisor has no job membership to prove, and the product reports False there
    # by definition. Demand the value the job's own mode can prove, with the mode read back from the
    # job: True for a Windows job object and a cgroup scope, False under the supervisor, where
    # `limits_verified` (the read-back address-space limit) carries the proof. Dropping the demand
    # would pass a job that left its job object or scope.
    return all(
        row["job_membership_verified"]
        is (True if modes is None else _PROVABLE_MEMBERSHIP[modes[row["process_id"]]])
        for row in observations
    )
