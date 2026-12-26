"""Synthetic raster observations through the real closed executor, not command qualification.

Arguments: the private output store directory, then the case names this process renders.
"""

from __future__ import annotations

import copy
import json
import sys
from collections.abc import Iterator, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any, Final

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
from scripts.render_qualification.cases import RASTER_CASES
from scripts.render_qualification.common import require
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import (
    Control,
    bound_image_plan,
    load_helper,
    pinned_tools,
)
from scripts.render_qualification.settings import Settings

_SIDE: Final = 64
_FRAME_BYTES: Final = _SIDE * _SIDE * 3
_DECODED_FRAMES: Final = 5


def _base(original: Any) -> Any:
    wire = original._issued_snapshot.to_wire()
    wire["output"] = replace(
        original.plan.output_profile, width=_SIDE, height=_SIDE, duration_frames=12
    ).to_wire()
    clip = wire["clips"][0]
    clip.update(start_frame=0, duration_frames=12, opacity_bp=10000, blend="normal")
    clip["transform"].update(scale_x_bp=80000, scale_y_bp=80000)
    return wire


def _variants(original: Any, planner: Any) -> Iterator[tuple[str, Any]]:
    for name in RASTER_CASES:
        wire = _base(original)
        clip = wire["clips"][0]
        if name == "opacity":
            clip["opacity_bp"] = 5000
        elif name == "crop":
            clip["crop"]["left_bp"] = 5000
        elif name == "position":
            clip["transform"]["position_x_bp"] = 2500
        elif name == "anchor":
            clip["transform"].update(anchor_x_bp=0, anchor_y_bp=0)
        elif name == "rotation":
            clip["transform"].update(scale_y_bp=40000, rotation_mdeg=90000)
        elif name == "brightness":
            clip["effect"].update(kind="color_adjust_v1", brightness_permille=250)
        elif name in {"multiply", "screen", "dissolve"}:
            layer = copy.deepcopy(clip)
            layer.update(clip_id="clip-upper", track_id="track-upper")
            wire["tracks"].append(
                {
                    "track_id": "track-upper",
                    "kind": "image_overlay",
                    "order": 3,
                    "enabled": True,
                    "locked": False,
                }
            )
            if name == "dissolve":
                clip["opacity_bp"] = 5000
                layer.update(start_frame=4, duration_frames=8)
                layer["transition"].update(kind="cross_dissolve_v1", duration_frames=4)
            else:
                layer["blend"] = name
            wire["clips"].append(layer)
        elif name.startswith("title"):
            fixture = planner._snapshot_wire()
            wire["assets"].append(fixture["assets"][3])
            wire["tracks"].append(fixture["tracks"][3])
            title = fixture["clips"][3]
            title.update(start_frame=0, duration_frames=12)
            title["transform"].update(position_y_bp=0)
            title["text"].update(
                content="H3\nTEST",
                size_px=16,
                weight=700 if "bold" in name else 400,
                style="italic" if "italic" in name else "normal",
                background_rgba=None,
            )
            if name in {"title_left", "title_right"}:
                title["text"]["align"] = name.split("_")[-1]
            if name == "title_spacing":
                title["text"]["line_height_bp"] = 18000
            if name == "title_background":
                title["text"]["background_rgba"] = [255, 0, 0, 255]
            if name.startswith("title_tab_"):
                title["text"].update(content="H\tH", align=name.split("_")[-1])
            if name.startswith("title_tab_multi_"):
                title["text"]["content"] = "H\tH\nHHHHH"
            wire["clips"] = [title]
        wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
        yield name, decode_public_snapshot(wire)


def _pixel(data: bytes, frame: int, x: int = 32, y: int = 32) -> tuple[int, ...]:
    start = (frame * _SIDE * _SIDE + y * _SIDE + x) * 3
    return tuple(data[start : start + 3])


def _check_close(value: Sequence[int], target: int, name: str, tolerance: int = 8) -> None:
    require(
        all(abs(component - target) <= tolerance for component in value),
        f"pixel_differs:{name}:{tuple(value)}:{target}",
    )


def _check_case(
    name: str,
    data: bytes,
    centers: list[tuple[int, ...]],
    line_bounds: list[list[int] | None],
) -> None:
    """The expected values follow from the .25 grey source image and each case's edit."""
    if name == "normal":
        _check_close(centers[0], 64, name)
    elif name == "opacity":
        _check_close(centers[0], 32, name)
    elif name == "crop":
        _check_close(_pixel(data, 0, 25), 0, name)
        _check_close(centers[0], 64, name)
    elif name == "position":
        _check_close(centers[0], 0, name)
        _check_close(_pixel(data, 0, 48), 64, name)
    elif name == "anchor":
        _check_close(_pixel(data, 0, 25), 0, name)
        _check_close(_pixel(data, 0, 38, 38), 64, name)
    elif name == "rotation":
        _check_close(_pixel(data, 0, 38), 0, name)
        _check_close(_pixel(data, 0, 32, 38), 64, name)
    elif name == "brightness":
        _check_close(centers[0], 128, name, 12)
    elif name == "multiply":
        _check_close(centers[0], 16, name)
    elif name == "screen":
        _check_close(centers[0], 112, name)
    elif name == "dissolve":
        for value, target in zip(centers, (32, 32, 48, 64, 64), strict=True):
            _check_close(value, target, name)
    else:
        require(sum(value > 200 for value in data[:_FRAME_BYTES]) > 100, f"title_ink_absent:{name}")
        _check_close(_pixel(data, 0, 0, 0), 0, name)
        if name.startswith("title_tab_multi_"):
            top, bottom = line_bounds
            if not top or not bottom:
                raise RuntimeError(f"title_line_absent:{name}")
            # Pixel windows for the packaged font at 16 px with four-space tab stops.
            require(
                22 <= top[1] - top[0] <= 26 and 50 <= bottom[1] - bottom[0] <= 59,
                f"title_tab_width_differs:{name}",
            )
            if name.endswith("left"):
                require(abs(top[0] - bottom[0]) <= 2, f"title_alignment_differs:{name}")
            if name.endswith("right"):
                require(abs(top[1] - bottom[1]) <= 2, f"title_alignment_differs:{name}")
            if name.endswith("center"):
                require(abs(sum(top) - sum(bottom)) <= 3, f"title_alignment_differs:{name}")


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    settings = Settings.from_environment()
    store = RenderOutputStore(Path(arguments[0]).absolute())
    control = Control()
    selected = set(arguments[1:])
    planner = load_helper(settings.planner_helpers)
    with bound_image_plan(settings) as original:
        try:
            with pinned_tools(settings, control) as (renderer, probe):
                for index, (name, snapshot) in enumerate(_variants(original, planner)):
                    if selected and name not in selected:
                        continue
                    print(json.dumps({"case": name, "phase": "begin"}), flush=True)
                    bound = prepare_bound_render_plan(original._history, snapshot, lambda: True)
                    sources = acquire_render_job_sources(bound, deadline=control.deadline)
                    stage = store.begin("render-" + f"{index:032x}", "sha256:" + "b" * 64)
                    try:
                        prepared = prepare_render_assets(
                            plan=bound.plan, sources=sources, stage=stage, control=control
                        )
                        with render_process_session() as session:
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
                            # fmt: off
                            sample = (
                                "-v", "error", "-threads", "1", "-i", "output.mp4",
                                "-vf", "select='eq(n,0)+eq(n,4)+eq(n,6)+eq(n,8)+eq(n,11)'",
                                "-fps_mode", "passthrough", "-frames:v", "5",
                                "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
                            )
                            # fmt: on
                            decoded = session.run(
                                renderer, sample, cwd=stage.output_path.parent, control=control
                            )
                            require(
                                decoded.exit_code == 0
                                and decoded.diagnostic_bytes == 0
                                and len(decoded.stdout) == _DECODED_FRAMES * _FRAME_BYTES,
                                f"frame_readback_failed:{name}",
                            )
                            data = decoded.stdout
                            centers = [_pixel(data, frame) for frame in range(_DECODED_FRAMES)]
                            lit = [
                                (x, y)
                                for y in range(_SIDE)
                                for x in range(_SIDE)
                                if min(_pixel(data, 0, x, y)) > 200
                            ]
                            bounds = (
                                [
                                    min(x for x, y in lit),
                                    min(y for x, y in lit),
                                    max(x for x, y in lit),
                                    max(y for x, y in lit),
                                ]
                                if lit
                                else None
                            )
                            line_bounds: list[list[int] | None] = []
                            for low, high in ((0, 31), (32, 63)):
                                points = [(x, y) for x, y in lit if low <= y <= high]
                                line_bounds.append(
                                    [min(x for x, y in points), max(x for x, y in points)]
                                    if points
                                    else None
                                )
                            print(
                                json.dumps(
                                    {
                                        "case": name,
                                        "output": observed.output_fingerprint,
                                        "centers": centers,
                                        "x25": _pixel(data, 0, 25),
                                        "x38": _pixel(data, 0, 38),
                                        "y38": _pixel(data, 0, 32, 38),
                                        "bounds": bounds,
                                        "line_bounds": line_bounds,
                                        "active": session.active_processes,
                                    }
                                ),
                                flush=True,
                            )
                            require(session.active_processes == 0, f"process_left_running:{name}")
                            _check_case(name, data, centers, line_bounds)
                            print(json.dumps({"case": name, "phase": "PASS"}), flush=True)
                    finally:
                        sources.release()
                        store.discard(stage)
        finally:
            store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
