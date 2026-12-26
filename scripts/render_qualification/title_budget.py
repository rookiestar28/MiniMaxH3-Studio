"""Complete-duration product renders under the unchanged native render job limits.

Argument: the output directory, which must not exist yet.
"""

from __future__ import annotations

import json
import sys
import time
from collections.abc import Sequence
from dataclasses import asdict, replace
from functools import partial
from pathlib import Path
from typing import Any

from comfyui_h3_context.adapters.authoring_render_executor import (
    prepare_render_assets,
    run_prepared_render,
)
from comfyui_h3_context.adapters.authoring_render_leases import acquire_render_job_sources
from comfyui_h3_context.adapters.authoring_render_probe import measure_render_output
from comfyui_h3_context.adapters.authoring_render_process import RenderProcessObservation
from comfyui_h3_context.adapters.authoring_render_source import prepare_bound_render_plan
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.core.authoring_render_jobs import RenderJobLimits
from comfyui_h3_context.core.composition_contract import (
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from scripts.render_qualification.cases import BUDGET_CASES, MAX_FRAMES
from scripts.render_qualification.common import require
from scripts.render_qualification.platform_session import (
    child_cpu_seconds,
    implementation_fingerprints,
    job_modes,
    membership_as_proved,
    record_runs,
    render_process_session,
)
from scripts.render_qualification.render_support import (
    Control,
    bound_image_plan,
    load_helper,
    pinned_tools,
)
from scripts.render_qualification.settings import Settings


def _observe(observations: list[dict[str, Any]], observation: RenderProcessObservation) -> None:
    observations.append(asdict(observation))


def _wire(original: Any, planner: Any, index: int) -> tuple[Any, int]:
    """The widest, longest composition; returns it with its title's character count."""
    wire = original._issued_snapshot.to_wire()
    wire["output"] = replace(
        original.plan.output_profile, width=1920, height=1080, duration_frames=MAX_FRAMES
    ).to_wire()
    fixture_wire = planner._snapshot_wire()
    wire["assets"].append(fixture_wire["assets"][3])
    wire["tracks"].append(fixture_wire["tracks"][3])
    title = fixture_wire["clips"][3]
    title.update(start_frame=0, duration_frames=MAX_FRAMES)
    title["transform"].update(
        position_x_bp=0,
        position_y_bp=0,
        scale_x_bp=10000,
        scale_y_bp=10000,
        rotation_mdeg=0,
        anchor_x_bp=5000,
        anchor_y_bp=5000,
    )
    title["text"].update(
        content="H3" if index == 0 else "\n".join(["H3" * 31] * 32),
        size_px=32,
        weight=700,
        style="italic",
        line_height_bp=7500,
        fill_rgba=[255, 255, 255, 128],
        background_rgba=None,
    )
    if index == 2:
        title["text"].update(
            stroke={"rgba": [0, 255, 0, 128], "width_px": 32},
            shadow={"rgba": [0, 0, 255, 128], "offset_x_px": 64, "offset_y_px": -64},
            background_rgba=[255, 0, 0, 128],
            background_padding_px=64,
        )
    wire["clips"] = [title]
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    return wire, len(title["text"]["content"])


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    settings = Settings.from_environment()
    out = Path(arguments[0]).resolve()
    out.mkdir()
    limits = RenderJobLimits()
    baseline = implementation_fingerprints()
    planner = load_helper(settings.planner_helpers)
    rows: list[dict[str, Any]] = []
    with bound_image_plan(settings) as original:
        store = RenderOutputStore(out)
        try:
            for index, name in enumerate(BUDGET_CASES):
                control = Control()
                wire, characters = _wire(original, planner, index)
                snapshot = decode_public_snapshot(wire)
                bound = prepare_bound_render_plan(original._history, snapshot, lambda: True)
                sources = acquire_render_job_sources(bound, deadline=control.deadline)
                stage = store.begin("render-" + f"{index:032x}", "sha256:" + "b" * 64)
                observations: list[dict[str, Any]] = []
                started = time.monotonic()
                row: dict[str, Any] = {
                    "case": name,
                    "frames_requested": MAX_FRAMES,
                    "width": 1920,
                    "height": 1080,
                    "content_characters": characters,
                    "status": "RUNNING",
                    "snapshot_fingerprint": snapshot.public_fingerprint,
                }
                print(json.dumps(row), flush=True)
                try:
                    with pinned_tools(settings, control) as (renderer, probe):
                        prepared = prepare_render_assets(
                            plan=bound.plan, sources=sources, stage=stage, control=control
                        )
                        observer = partial(_observe, observations)
                        with (
                            job_modes() as modes,
                            render_process_session(observer=observer) as session,
                        ):
                            runs = record_runs(session)
                            try:
                                run_prepared_render(
                                    plan=bound.plan,
                                    prepared=prepared,
                                    renderer=renderer,
                                    session=session,
                                    control=control,
                                )
                                render_wall = time.monotonic() - started
                                cpu = child_cpu_seconds(session, runs)
                                output = measure_render_output(
                                    path=stage.output_path,
                                    probe=probe,
                                    session=session,
                                    control=control,
                                    check_staging=stage.check_budget,
                                )
                                peak = max(o["peak_committed_bytes"] for o in observations)
                                working = max(o["peak_working_set_bytes"] for o in observations)
                                require(
                                    output.frame_count == MAX_FRAMES
                                    and output.audio_streams == 0
                                    and render_wall < limits.deadline_ms / 1000
                                    and cpu < limits.child_cpu_seconds
                                    and max(peak, working) <= limits.child_memory_bytes,
                                    f"render_budget_exceeded:{name}",
                                )
                                require(
                                    membership_as_proved(observations, modes)
                                    and all(
                                        o["working_set_valid"] and o["limits_verified"]
                                        for o in observations
                                    ),
                                    f"job_not_verified:{name}",
                                )
                                require(
                                    session.active_processes == 0, f"process_left_running:{name}"
                                )
                                row.update(
                                    status="PASS",
                                    frames_observed=output.frame_count,
                                    output_fingerprint=output.output_fingerprint,
                                    render_wall_seconds=render_wall,
                                    render_child_cpu_seconds=cpu,
                                    peak_committed_bytes=peak,
                                    peak_working_set_bytes=working,
                                    observations=observations,
                                )
                            except Exception as error:
                                row.update(
                                    status="FAIL",
                                    cause=getattr(error, "code", type(error).__name__),
                                    elapsed_seconds=time.monotonic() - started,
                                    child_cpu_seconds=child_cpu_seconds(session, runs),
                                    observations=observations,
                                    active_processes=session.active_processes,
                                )
                                raise
                finally:
                    rows.append(row)
                    row["source_stable"] = implementation_fingerprints() == baseline
                    (out / f"{name}.json").write_text(
                        json.dumps(row, indent=2) + "\n", encoding="utf-8"
                    )
                    print(
                        json.dumps({k: v for k, v in row.items() if k != "observations"}),
                        flush=True,
                    )
                    sources.release()
                    store.discard(stage)
        finally:
            store.close()
            (out / "summary.json").write_text(json.dumps(rows, indent=2) + "\n", encoding="utf-8")
    require(
        all(row["status"] == "PASS" and row["source_stable"] for row in rows),
        "budget_phase_failed",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
