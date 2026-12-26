"""Small synthetic pixel diagnostics through the actual bound native export executor."""

from __future__ import annotations

import contextlib
import hashlib
import json
import shutil
import struct
import time
from collections.abc import Iterator
from datetime import datetime
from typing import Any, Final

from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest
from comfyui_h3_context.adapters.authoring_image_source import ImageSourcePool, OwnedImageSource
from comfyui_h3_context.adapters.authoring_render_executor import (
    prepare_render_assets,
    run_prepared_render,
)
from comfyui_h3_context.adapters.authoring_render_leases import acquire_render_job_sources
from comfyui_h3_context.adapters.authoring_render_source import (
    PreparedAuthoringHistory,
    claim_render_source,
    prepare_bound_render_plan,
)
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.adapters.authoring_source_binding import (
    ProcessLocalAuthoringSourceBindingStore,
)
from comfyui_h3_context.core.composition_contract import (
    WIPE_KINDS,
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from comfyui_h3_context.core.contracts import AssetRole, MediaKind
from comfyui_h3_context.core.registry import ReferenceAsset, build_reference_registry
from scripts.render_qualification.common import require, work_directory
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import Control, load_helper, pinned_renderer
from scripts.render_qualification.settings import Settings

_SIDE: Final = 128
_SAMPLES: Final = (0, 2, 5, 6)
_DURATION: Final = 6


@contextlib.contextmanager
def _history(settings: Settings) -> Iterator[PreparedAuthoringHistory]:
    image_factory = load_helper(settings.lease_helpers).ImageFactory
    planner = load_helper(settings.planner_helpers)
    pool = ImageSourcePool()
    store = ProcessLocalAuthoringSourceBindingStore(factory=image_factory())
    registry = build_reference_registry(
        (ReferenceAsset("img-overlay", MediaKind.IMAGE, AssetRole.REFERENCE, 1),)
    )
    pixels = struct.pack("<f", 0.25) * (16 * 12 * 3)
    source = OwnedImageSource(pool, pixels, 16, 12, time.monotonic() + 900)
    pool._sources[id(source)] = source
    pool._live_bytes += len(pixels)
    receipt = store.capture(
        exact_registry=registry, sources=(("img-overlay", MediaKind.IMAGE, source),)
    )
    try:
        claim = claim_render_source(receipt, "img-overlay")
        wire: Any = planner._snapshot_wire()
        wire["assets"] = [claim.asset.to_wire()]
        wire["tracks"] = [
            row for row in wire["tracks"] if row["kind"] in {"primary_video", "image_overlay"}
        ]
        wire["clips"] = [row for row in wire["clips"] if row["asset_id"] == "img-overlay"]
        wire["output"].update(width=_SIDE, height=_SIDE, duration_frames=12)
        clip = wire["clips"][0]
        clip.update(start_frame=0, duration_frames=12, opacity_bp=0, blend="normal")
        clip["crop"].update(left_bp=0, top_bp=0, right_bp=0, bottom_bp=0)
        clip["transform"].update(
            position_x_bp=0,
            position_y_bp=0,
            scale_x_bp=40000,
            scale_y_bp=40000,
            rotation_mdeg=0,
        )
        wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
        snapshot = decode_public_snapshot(wire)
        yield PreparedAuthoringHistory(
            snapshot, receipt.generation, (claim,), load_packaged_font_manifest()
        )
    finally:
        receipt.release()
        store.close()
        pool.close()


def _visible(kind: str, rotated: bool, x: int, y: int, elapsed: int) -> bool:
    """Whether output pixel (x, y) is inside the wiped-in part of the 64x48 upper clip."""
    dx, dy = x + 0.5 - 64, y + 0.5 - 64
    sx, sy = (dy + 32, -dx + 24) if rotated else (dx + 32, dy + 24)
    if not (0 <= sx < 64 and 0 <= sy < 48):
        return False
    return {
        "wipe_from_left_v1": sx < 64 * elapsed // _DURATION,
        "wipe_from_right_v1": sx >= 64 - 64 * elapsed // _DURATION,
        "wipe_from_top_v1": sy < 48 * elapsed // _DURATION,
        "wipe_from_bottom_v1": sy >= 48 - 48 * elapsed // _DURATION,
    }[kind]


def main() -> int:
    settings = Settings.from_environment()
    evidence = settings.evidence / "wipe-rasters"
    evidence.mkdir(exist_ok=False)
    scratch = work_directory(settings.evidence, "wipes")
    scratch.parent.mkdir(exist_ok=True)
    scratch.mkdir(exist_ok=False)
    output_store = RenderOutputStore(scratch)
    rows: list[dict[str, Any]] = []
    try:
        with (
            _history(settings) as prepared_history,
            pinned_renderer(settings, Control()) as renderer,
        ):
            base = prepared_history.snapshot
            if base is None:
                raise RuntimeError("history_without_snapshot")
            variants = ((kind, rotated) for kind in WIPE_KINDS for rotated in (False, True))
            for index, (kind, rotated) in enumerate(variants):
                wire: Any = base.to_wire()
                upper = json.loads(json.dumps(wire["clips"][0]))
                upper.update(
                    clip_id="clip-wipe",
                    track_id="track-wipe",
                    opacity_bp=5000,
                    transition={"kind": kind, "duration_frames": _DURATION},
                )
                upper["transform"]["rotation_mdeg"] = 90000 if rotated else 0
                wire["tracks"].append(
                    {
                        "track_id": "track-wipe",
                        "kind": "image_overlay",
                        "order": 4,
                        "enabled": True,
                        "locked": False,
                    }
                )
                wire["clips"].append(upper)
                wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
                bound = prepare_bound_render_plan(
                    prepared_history, decode_public_snapshot(wire), lambda: True
                )
                primitives = sorted(
                    {
                        operation
                        for chunk in bound.plan.resolved_operations
                        for frame in chunk.frames
                        for layer in frame.layers
                        for operation in layer.operation_ids
                        if operation == "WipeV1"
                    }
                )
                require(primitives == ["WipeV1"], f"wipe_primitive_absent:{kind}")
                control = Control()
                sources = acquire_render_job_sources(bound, deadline=control.deadline)
                stage = output_store.begin("render-" + f"{index:032x}", "sha256:" + "b" * 64)
                stem = f"{kind}-{int(rotated)}"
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
                        decoded_frames = []
                        for elapsed in _SAMPLES:
                            # The closed process caps stdout at 64 KiB. Each one-frame readback
                            # is 49152 bytes; never raise that production budget for a probe.
                            # fmt: off
                            readback = (
                                "-v", "error", "-threads", "1", "-i", "output.mp4",
                                "-vf", f"select='eq(n,{elapsed})'",
                                "-fps_mode", "passthrough", "-frames:v", "1",
                                "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
                            )
                            # fmt: on
                            decoded = session.run(
                                renderer,
                                readback,
                                cwd=stage.output_path.parent,
                                control=control,
                            )
                            require(
                                decoded.exit_code == 0
                                and decoded.diagnostic_bytes == 0
                                and len(decoded.stdout) == _SIDE * _SIDE * 3,
                                f"wipe_readback_failed:{stem}",
                            )
                            decoded_frames.append(decoded.stdout)
                        require(session.active_processes == 0, f"process_left_running:{stem}")
                    pixels = b"".join(decoded_frames)
                    (evidence / f"{stem}.rgb").write_bytes(pixels)
                    shutil.copyfile(stage.output_path, evidence / f"{stem}.mp4")
                    checks = []
                    for frame_index, elapsed in enumerate(_SAMPLES):
                        disagreements = []
                        for y in range(_SIDE):
                            for x in range(_SIDE):
                                offset = ((frame_index * _SIDE + y) * _SIDE + x) * 3
                                channels = pixels[offset : offset + 3]
                                if (min(channels) > 16) != _visible(kind, rotated, x, y, elapsed):
                                    disagreements.append((x, y))
                        checks.append(
                            {
                                "elapsed": elapsed,
                                "wrong_coverage_pixels": len(disagreements),
                                "examples": disagreements[:4],
                            }
                        )
                        require(not disagreements, f"wipe_coverage_wrong:{stem}:{elapsed}")
                    row = {
                        "case": stem,
                        "kind": kind,
                        "rotated": rotated,
                        "checks": checks,
                        "primitives": primitives,
                        "active_processes": 0,
                        "artifact_sha256": hashlib.sha256(
                            (evidence / f"{stem}.mp4").read_bytes()
                        ).hexdigest(),
                    }
                    rows.append(row)
                    print(json.dumps(row), flush=True)
                finally:
                    sources.release()
                    output_store.discard(stage)
    finally:
        output_store.close()
    value = {
        "status": "PIXEL_CORRECTNESS_PASS",
        "date": datetime.now().astimezone().isoformat(),
        "renderer": settings.ffmpeg_fingerprint,
        "rows": rows,
        "primitives": sorted({primitive for row in rows for primitive in row["primitives"]}),
        "performance_acceptance": False,
        "production_graph_executed": True,
    }
    (evidence / "summary.json").write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(value), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
