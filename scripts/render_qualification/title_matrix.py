"""Closed product raster matrix, immutable wire and decoded temporal pixel evidence.

Argument: the output directory, which must not exist yet.
"""

from __future__ import annotations

import copy
import hashlib
import importlib
import json
import sys
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

from comfyui_h3_context.adapters.authoring_render_executor import (
    prepare_render_assets,
    run_prepared_render,
)
from comfyui_h3_context.adapters.authoring_render_leases import acquire_render_job_sources
from comfyui_h3_context.adapters.authoring_render_probe import measure_render_output
from comfyui_h3_context.adapters.authoring_render_source import prepare_bound_render_plan
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.core.composition_contract import (
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from scripts.render_qualification.cases import TITLE_CASES, TITLE_SAMPLE_FRAMES
from scripts.render_qualification.common import require
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import (
    Control,
    bound_image_plan,
    load_helper,
    pinned_tools,
)
from scripts.render_qualification.settings import Settings


def _side(name: str) -> int:
    if name.startswith("half-line-") and name != "half-line-interior-blank":
        return 1080
    return 512 if name == "32-terminal" else 256


def _wire(
    original: Any,
    planner: Any,
    name: str,
    text_changes: dict[str, Any],
    clip_changes: dict[str, Any],
) -> Any:
    side = _side(name)
    wire = original._issued_snapshot.to_wire()
    wire["output"] = replace(
        original.plan.output_profile, width=side, height=side, duration_frames=12
    ).to_wire()
    title_fixture = planner._snapshot_wire()
    wire["assets"].append(title_fixture["assets"][3])
    wire["tracks"].append(title_fixture["tracks"][3])
    title = title_fixture["clips"][3]
    title.update(start_frame=0, duration_frames=12)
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
        content="H3",
        size_px=32,
        weight=400,
        style="normal",
        line_height_bp=12500,
        fill_rgba=[255, 255, 255, 255],
        background_rgba=None,
    )
    title["text"].update(copy.deepcopy(text_changes))
    for key, value in copy.deepcopy(clip_changes).items():
        if isinstance(value, dict):
            title[key].update(value)
        else:
            title[key] = value
    wire["clips"] = [title]
    if name == "delay-dissolve":
        lower = copy.deepcopy(title)
        lower.update(
            clip_id="clip-lower-title",
            track_id="track-lower-title",
            start_frame=0,
            duration_frames=12,
        )
        lower["transition"].update(kind="none", duration_frames=0)
        lower["text"].update(fill_rgba=[255, 255, 255, 0])
        lower["text"].pop("stroke", None)
        track = next(row for row in wire["tracks"] if row["track_id"] == title["track_id"])
        order = track["order"]
        track["order"] = order + 1
        wire["tracks"].append(
            {
                "track_id": "track-lower-title",
                "kind": "text_overlay",
                "order": order,
                "enabled": True,
                "locked": False,
            }
        )
        wire["clips"].insert(0, lower)
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    return wire


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    settings = Settings.from_environment()
    out = Path(arguments[0]).resolve()
    out.mkdir()
    image_module: Any = importlib.import_module("PIL.Image")
    numpy: Any = importlib.import_module("numpy")
    planner = load_helper(settings.planner_helpers)
    with bound_image_plan(settings) as original:
        store = RenderOutputStore(out)
        rows: list[dict[str, Any]] = []
        try:
            for index, (name, text_changes, clip_changes) in enumerate(TITLE_CASES):
                control = Control()
                side = _side(name)
                wire = _wire(original, planner, name, text_changes, clip_changes)
                snapshot = decode_public_snapshot(wire)
                bound = prepare_bound_render_plan(original._history, snapshot, lambda: True)
                sources = acquire_render_job_sources(bound, deadline=control.deadline)
                stage = store.begin("render-" + f"{index:032x}", "sha256:" + "b" * 64)
                try:
                    with (
                        pinned_tools(settings, control) as (renderer, probe),
                        render_process_session() as session,
                    ):
                        prepared = prepare_render_assets(
                            plan=bound.plan, sources=sources, stage=stage, control=control
                        )
                        run_prepared_render(
                            plan=bound.plan,
                            prepared=prepared,
                            renderer=renderer,
                            session=session,
                            control=control,
                        )
                        observed = measure_render_output(
                            path=stage.output_path,
                            probe=probe,
                            session=session,
                            control=control,
                            check_staging=stage.check_budget,
                        )
                        require(
                            observed.frame_count == 12 and observed.audio_streams == 0,
                            f"output_streams_differ:{name}",
                        )
                        target = stage.write_input(b"\0", suffix=".rgba")
                        # fmt: off
                        arguments_for_read = (
                            "-y", "-v", "error", "-threads", "1", "-i", "output.mp4",
                            "-vf", "select='eq(n,0)+eq(n,6)+eq(n,11)'",
                            "-fps_mode", "passthrough", "-frames:v", "3",
                            "-f", "rawvideo", "-pix_fmt", "rgb24", target.name,
                        )
                        # fmt: on
                        read = session.run(
                            renderer,
                            arguments_for_read,
                            cwd=stage.output_path.parent,
                            control=control,
                        )
                        raw = target.read_bytes()
                        frame_bytes = side * side * 3
                        require(
                            read.exit_code == 0
                            and read.diagnostic_bytes == 0
                            and len(raw) == len(TITLE_SAMPLE_FRAMES) * frame_bytes
                            and session.active_processes == 0,
                            f"frame_readback_failed:{name}",
                        )
                        hashes = []
                        for frame, index_at in enumerate(TITLE_SAMPLE_FRAMES):
                            pixels = raw[frame * frame_bytes : (frame + 1) * frame_bytes]
                            (out / f"{name}-{index_at}.rgb").write_bytes(pixels)
                            image_module.frombytes("RGB", (side, side), pixels).save(
                                out / f"{name}-{index_at}.png"
                            )
                            hashes.append(hashlib.sha256(pixels).hexdigest())
                        # Encoded H.264 is lossy: raw frame hashes need not be identical.
                        # Preserve those facts and measure static geometry with the 2px bound.
                        bounds: list[list[int] | None] = []
                        for frame in range(len(TITLE_SAMPLE_FRAMES)):
                            array = numpy.frombuffer(
                                raw[frame * frame_bytes : (frame + 1) * frame_bytes],
                                dtype=numpy.uint8,
                            ).reshape(side, side, 3)
                            ys, xs = numpy.where(array.max(axis=2) > 64)
                            bounds.append(
                                [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())]
                                if len(xs)
                                else None
                            )
                        if name != "delay-dissolve":
                            first = bounds[0]
                            require(
                                all(value is None for value in bounds)
                                or all(
                                    value is not None
                                    and first is not None
                                    and max(abs(a - b) for a, b in zip(first, value, strict=True))
                                    <= 2
                                    for value in bounds
                                ),
                                f"static_title_moved:{name}",
                            )
                        else:
                            require(
                                hashes[0] != hashes[1] and hashes[1] != hashes[2],
                                f"dissolve_did_not_change:{name}",
                            )
                        (out / f"{name}.wire.json").write_text(
                            json.dumps(wire) + "\n", encoding="utf-8"
                        )
                        row = {
                            "case": name,
                            "status": "PASS",
                            "width": side,
                            "height": side,
                            "frames": 12,
                            "snapshot_fingerprint": snapshot.public_fingerprint,
                            "output_fingerprint": observed.output_fingerprint,
                            "temporal_hashes": hashes,
                            "temporal_bounds": bounds,
                            "active_processes": session.active_processes,
                        }
                        rows.append(row)
                        print(json.dumps(row), flush=True)
                finally:
                    sources.release()
                    store.discard(stage)
        finally:
            store.close()
            (out / "summary.json").write_text(json.dumps(rows, indent=2) + "\n", encoding="utf-8")
    require(len(rows) == len(TITLE_CASES), "title_case_count_differs")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
