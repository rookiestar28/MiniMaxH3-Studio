"""Record each tool job's memory, address space, threads and CPU while one phase script runs.

usage: python -B calibrate.py --mode cgroup_scope|supervisor --script NAME [run inputs...]

A measurement for setting limits, never evidence of a subject. The recorder stands in for the
product's job class inside this process only, so no bound file changes. Without a scope a render is
refused until an address-space limit exists, so that mode is given a ceiling far above any tool,
and the report says so.
"""

from __future__ import annotations

import argparse
import importlib
import os
import sys
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Final

_TREE = Path(__file__).resolve().parents[2]
if str(_TREE) not in sys.path:
    sys.path.insert(0, str(_TREE))

from scripts.render_qualification import settings as run_settings  # noqa: E402
from scripts.render_qualification.common import (  # noqa: E402
    CASE_VARIABLE,
    require,
    safe_path,
    write_json,
)

CALIBRATION_SCHEMA: Final = "h3.authoring.renderer_calibration.v1"
MODES: Final = ("cgroup_scope", "supervisor")
SCRIPTS: Final = (
    "real_media_compositor",
    "long_run",
    "compositor_primitives",
    "wipe_rasters",
    "wide_edits",
)
# Far above any tool of this corpus: it only lets the other mode's limits read as set.
SUPERVISOR_ADDRESS_CEILING: Final = 32 * 1024**3
_INTERVAL_SECONDS: Final = 0.005
_PEAKS: Final = ("vm_peak_kib", "threads", "anon_bytes", "file_bytes")


def status_fields(text: str) -> tuple[int, int]:
    """Peak virtual size in KiB and the thread count of one `/proc/<pid>/status`."""
    values = dict(line.split(":", 1) for line in text.splitlines() if ":" in line)
    peak = values.get("VmPeak", "0 kB").split()[0]
    return int(peak), int(values.get("Threads", "0").strip())


def stat_fields(text: str) -> tuple[int, int]:
    """The anonymous and file bytes of one cgroup `memory.stat`."""
    values = dict(line.split() for line in text.splitlines() if line.strip())
    return int(values.get("anon", 0)), int(values.get("file", 0))


def summarize(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """The largest value of each figure over all jobs, and the CPU time they used together."""
    figures = (*_PEAKS, "max_rss_kib", "cgroup_memory_peak", "cpu_seconds", "wall_seconds")
    return {
        "jobs": len(rows),
        "largest": {name: max((row.get(name) or 0 for row in rows), default=0) for name in figures},
        "cpu_seconds_total": round(sum(row.get("cpu_seconds") or 0 for row in rows), 6),
    }


def _read(path: Path) -> str | None:
    try:
        return path.read_text(encoding="ascii", errors="replace")
    except OSError:
        return None


def _descendants(pid: int) -> list[int]:
    found: list[int] = []
    pending = [pid]
    while pending:
        current = pending.pop()
        text = _read(Path(f"/proc/{current}/task/{current}/children"))
        for child in (text or "").split():
            found.append(int(child))
            pending.append(int(child))
    return found


def _is_tool(pid: int) -> bool:
    """The job holds its own Python owner beside the tool; only the tool is measured."""
    command = _read(Path(f"/proc/{pid}/cmdline"))
    return command is not None and "posix_job_supervisor" not in command


class _Sampler:
    def __init__(self, job: Any) -> None:
        self.job = job
        self.peaks = dict.fromkeys(_PEAKS, 0)
        self.samples = 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2)

    def _take(self) -> None:
        cgroup: Path | None = self.job._cgroup
        if cgroup is not None:
            members = [int(value) for value in (_read(cgroup / "cgroup.procs") or "").split()]
            stat = _read(cgroup / "memory.stat")
            if stat is not None:
                anon, cached = stat_fields(stat)
                self.peaks["anon_bytes"] = max(self.peaks["anon_bytes"], anon)
                self.peaks["file_bytes"] = max(self.peaks["file_bytes"], cached)
        else:
            process = self.job.process
            members = [] if process is None else _descendants(process.pid)
        for pid in members:
            status = _read(Path(f"/proc/{pid}/status"))
            if status is None or not _is_tool(pid):
                continue
            peak, threads = status_fields(status)
            self.peaks["vm_peak_kib"] = max(self.peaks["vm_peak_kib"], peak)
            self.peaks["threads"] = max(self.peaks["threads"], threads)
            self.samples += 1

    def _run(self) -> None:
        while not self._stop.is_set():
            self._take()
            self._stop.wait(_INTERVAL_SECONDS)


def recording_job(base: type[Any], mode: str, rows: list[dict[str, Any]]) -> type[Any]:
    """``base`` held to ``mode``, adding one row for every job that reports."""

    class RecordingJob(base):  # type: ignore[misc]
        def __init__(self, limits: Any, *, prefer: str = "auto") -> None:
            super().__init__(limits, prefer=mode)

        def spawn(self, pin: Any, argv: Sequence[str], **options: Any) -> Any:
            self._tool = Path(argv[0]).name
            self._case = os.environ.get(CASE_VARIABLE, "")
            self._began = time.monotonic()
            process = super().spawn(pin, argv, **options)
            self._sampler = _Sampler(self)
            self._sampler.start()
            return process

        def wait(self, *arguments: Any, **options: Any) -> Any:
            # `close` waits again after a failure, and a finished job answers from its cache.
            first = self._stats is None
            try:
                stats = super().wait(*arguments, **options)
            finally:
                self._sampler.stop()
            if not first:
                return stats
            usage = None if stats.cgroup_cpu_usec is None else stats.cgroup_cpu_usec / 1_000_000
            rows.append(
                {
                    "tool": self._tool,
                    "case": self._case,
                    "mode": stats.mode,
                    "reason": stats.reason,
                    "exit_code": stats.exit_code,
                    "limits_verified": stats.limits_verified,
                    "cpu_seconds": stats.cpu_seconds if usage is None else usage,
                    "max_rss_kib": stats.max_rss_kib,
                    "cgroup_memory_peak": stats.cgroup_memory_peak,
                    "wall_seconds": round(time.monotonic() - self._began, 3),
                    "samples": self._sampler.samples,
                    **self._sampler.peaks,
                }
            )
            return stats

    return RecordingJob


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--mode", choices=MODES, required=True)
    parser.add_argument("--script", choices=SCRIPTS, required=True)
    parser.add_argument("--script-argument", action="append", default=[])
    run_settings.add_arguments(parser)
    arguments = parser.parse_args(argv)
    require(sys.platform == "linux", "calibration_is_linux_only")
    settings = run_settings.from_arguments(arguments)
    safe_path(settings.evidence)
    settings.evidence.mkdir(parents=True, exist_ok=True)
    report = settings.evidence / f"calibration-{arguments.mode}-{arguments.script}.json"
    require(not report.exists(), "calibration_already_recorded")
    os.environ.update(settings.to_environment())
    os.environ["H3_CONTEXT_AUTHORIZED_FFMPEG_PATH"] = str(settings.ffmpeg)
    os.environ["H3_CONTEXT_AUTHORIZED_FFPROBE_PATH"] = str(settings.ffprobe)
    containment: Any = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    render_job: Any = importlib.import_module("comfyui_h3_context.adapters.posix_render_job")
    rows: list[dict[str, Any]] = []
    recorded = recording_job(containment.PosixJob, arguments.mode, rows)
    containment.PosixJob = recorded
    render_job.PosixJob = recorded
    ceiling = None
    if arguments.mode == "supervisor" and render_job._ADDRESS_SPACE_BYTES is None:
        ceiling = render_job._ADDRESS_SPACE_BYTES = SUPERVISOR_ADDRESS_CEILING
    script = importlib.import_module(f"scripts.render_qualification.{arguments.script}")
    sys.argv = [f"{arguments.script}.py", *arguments.script_argument]
    status = "FAIL"
    try:
        status = "PASS" if script.main() == 0 else "FAIL"
    finally:
        write_json(
            report,
            {
                "schema": CALIBRATION_SCHEMA,
                "mode": arguments.mode,
                "script": arguments.script,
                "scriptArguments": arguments.script_argument,
                "status": status,
                # A tool's allocator reserves address space by thread, up to eight arenas a CPU.
                "cpuCount": os.cpu_count(),
                "addressSpaceCeilingGiven": ceiling,
                "summary": summarize(rows),
                "jobs": rows,
            },
        )
    return 0 if status == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
