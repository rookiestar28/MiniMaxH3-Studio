"""Render long clips of marked frames and hold every output frame to the plan's selection.

The rows are evidence of this phase only: the issued report keeps its shape, and a subject is
issued only from a run whose every phase, this one included, has a passing receipt.
"""

from __future__ import annotations

import importlib
import json
import sys
import time
from typing import Any

from scripts.render_qualification.cases import (
    LONG_RUN_CASES,
    LONG_RUN_REPORT,
    long_run_output_frames,
)
from scripts.render_qualification.common import ROOT, require, work_directory, write_json
from scripts.render_qualification.frame_marks import CELLS, SIDE, marked_frames, read_marks
from scripts.render_qualification.real_media_compositor import clip
from scripts.render_qualification.settings import Settings


def _source_arguments(raw_name: str, rate: int) -> tuple[str, ...]:
    colour = "colorprim=bt709:transfer=bt709:colormatrix=bt709"
    return (
        "-hide_banner", "-nostdin", "-v", "error", "-n",
        "-f", "rawvideo", "-pixel_format", "rgb24",
        "-video_size", f"{SIDE}x{SIDE}", "-framerate", str(rate), "-i", raw_name,
        "-vf", "scale=out_color_matrix=bt709:in_range=full:out_range=tv,format=yuv420p,setsar=1",
        "-fps_mode", "passthrough", "-enc_time_base:v", f"1:{rate}",
        "-c:v", "libx264", "-threads", "2", "-bf", "0", "-pix_fmt", "yuv420p",
        "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709",
        "-color_trc", "bt709", "-x264-params", colour,
        "-video_track_timescale", str(rate), "-movie_timescale", "48000", "-an", "output.mp4",
    )  # fmt: skip


def _wire(base: Any, claims: Any, asset_id: str, length: int) -> Any:
    base["assets"] = [row.asset.to_wire() for row in claims]
    # The output keeps the corpus frame rate: the contract admits 24 fps only.
    base["output"].update(width=SIDE, height=SIDE, duration_frames=length)
    base["tracks"] = [
        {
            "track_id": "primary",
            "kind": "primary_video",
            "order": 0,
            "enabled": True,
            "locked": False,
        }
    ]
    base["clips"] = [clip("main", asset_id, "primary", duration=length)]
    return base


def main() -> int:
    settings = Settings.from_environment()
    sys.path.insert(0, str(settings.comfyui_root))
    sys.path.insert(0, str(ROOT))
    # GUARD: the supplied host's tree goes on the path before the product is imported.
    torch: Any = importlib.import_module("torch")
    folder_paths: Any = importlib.import_module("folder_paths")
    video_types: Any = importlib.import_module("comfy_api.latest._input_impl.video_types")

    from comfyui_h3_context.adapters import authoring_source_binding as binding
    from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest
    from comfyui_h3_context.adapters.authoring_image_source import ImageSourcePool
    from comfyui_h3_context.adapters.authoring_render_executor import (
        prepare_render_assets,
        run_prepared_render,
    )
    from comfyui_h3_context.adapters.authoring_render_leases import acquire_render_job_sources
    from comfyui_h3_context.adapters.authoring_render_probe import measure_render_output
    from comfyui_h3_context.adapters.authoring_render_source import (
        PreparedAuthoringHistory,
        claim_render_source,
        prepare_bound_render_plan,
    )
    from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
    from comfyui_h3_context.adapters.av_reconstruction_media import QualifiedAVMediaAdapter
    from comfyui_h3_context.adapters.comfyui_authoring_media_preview import (
        clear_authoring_media_preview_adapter,
        publish_authoring_media_preview_adapter,
    )
    from comfyui_h3_context.context_request_nodes import H3ReferenceRegistryNode
    from comfyui_h3_context.core.composition_contract import (
        decode_public_snapshot,
        public_snapshot_fingerprint,
    )
    from scripts.render_qualification.platform_session import render_process_session
    from scripts.render_qualification.render_support import (
        Control,
        corpus_snapshot,
        pinned_tools,
    )

    target = work_directory(settings.evidence, "long-run")
    require(not target.exists(), "work_directory_exists")
    target.mkdir(parents=True)
    for name in ("sources", "renders", "scratch"):
        (target / name).mkdir()
    folder_paths.input_directory = str(target)
    source_stores = []
    for index in range(len(LONG_RUN_CASES)):
        directory = target / "sources" / str(index)
        directory.mkdir()
        source_stores.append(RenderOutputStore(directory))
    output_store = RenderOutputStore(target / "renders")
    image_pool = ImageSourcePool()
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=settings.ffmpeg,
        ffprobe_path=settings.ffprobe,
        scratch_root=target / "scratch",
        clock_ms=lambda: max(1, time.monotonic_ns() // 1000000),
    )
    publish_authoring_media_preview_adapter(adapter)
    source_bindings = binding.ProcessLocalAuthoringSourceBindingStore(
        factory=binding.RuntimeComfySourceFactory(image_pool=image_pool)
    )
    binding._PROCESS_BINDINGS = source_bindings
    rows: list[dict[str, Any]] = []
    control = Control()
    try:
        with pinned_tools(settings, control) as (encoder, probe):
            videos = []
            for number, (name, rate, frames) in enumerate(LONG_RUN_CASES):
                stage = source_stores[number].begin(
                    "render-" + f"{number:032x}", "sha256:" + "c" * 64
                )
                rawpath = stage.write_input(marked_frames(frames), suffix=".bin")
                with render_process_session() as session:
                    result = session.run(
                        encoder,
                        _source_arguments(rawpath.name, rate),
                        cwd=stage.output_path.parent,
                        control=control,
                        check_staging=stage.check_budget,
                    )
                    require(
                        result.exit_code == 0 and result.diagnostic_bytes == 0,
                        f"source_encode_failed:{name}",
                    )
                videos.append(video_types.VideoFromFile(str(stage.output_path)))
            image = torch.full((1, 8, 8, 3), 0.75, dtype=torch.float32, device="cpu")
            registry = H3ReferenceRegistryNode().build_registry(images=image, videos=videos)[0]
            receipt = binding.claim_process_authoring_sources(registry)
            if receipt is None:
                raise RuntimeError("source_claim_missing")
            claims = tuple(claim_render_source(receipt, row.asset_id) for row in registry.assets)
            for number, (name, rate, frames) in enumerate(LONG_RUN_CASES):
                control = Control()
                length = long_run_output_frames(rate, frames)
                wire = _wire(corpus_snapshot(settings), claims, f"video_{number + 1}", length)
                wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
                snapshot = decode_public_snapshot(wire)
                history = PreparedAuthoringHistory(
                    snapshot, receipt.generation, claims, load_packaged_font_manifest()
                )
                bound = prepare_bound_render_plan(history, snapshot, lambda: True)
                selected = {
                    frame.frame: frame.layers[-1].source_frame
                    for chunk in bound.plan.resolved_operations
                    for frame in chunk.frames
                }
                require(len(selected) == length, f"plan_frames_differ:{name}")
                distinct = len(set(selected.values()))
                require(distinct == length, f"source_frames_repeat:{name}")
                sources = acquire_render_job_sources(bound, deadline=control.deadline)
                stage = output_store.begin("render-" + f"{number:032x}", "sha256:" + "d" * 64)
                try:
                    prepared = prepare_render_assets(
                        plan=bound.plan, sources=sources, stage=stage, control=control
                    )
                    with render_process_session() as session:
                        run_prepared_render(
                            plan=bound.plan,
                            prepared=prepared,
                            renderer=encoder,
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
                        require(observed.frame_count == length, f"output_frames_differ:{name}")
                        decode = (
                            "-v", "error", "-threads", "1", "-i", "output.mp4",
                            "-vf", f"scale={CELLS}:{CELLS}:flags=area,format=gray",
                            "-f", "rawvideo", "pipe:1",
                        )  # fmt: skip
                        decoded = session.run(
                            encoder, decode, cwd=stage.output_path.parent, control=control
                        )
                        require(
                            decoded.exit_code == 0
                            and len(decoded.stdout) == length * CELLS * CELLS,
                            f"mark_readback_failed:{name}",
                        )
                        marks = read_marks(decoded.stdout)
                        wrong = [at for at, mark in enumerate(marks) if mark != selected[at]]
                        require(not wrong, f"frame_selection_differs:{name}:{wrong[:3]}")
                        require(session.active_processes == 0, f"process_left_running:{name}")
                finally:
                    sources.release()
                    output_store.discard(stage)
                row = {
                    "case": name,
                    "source_frame_rate": rate,
                    "source_frames": frames,
                    "output_frames": length,
                    "distinct_source_frames": distinct,
                    "output": observed.output_fingerprint,
                }
                rows.append(row)
                print(json.dumps({**row, "phase": "PASS"}), flush=True)
    finally:
        source_bindings.close()
        image_pool.close()
        clear_authoring_media_preview_adapter(adapter)
        output_store.close()
        for index, source_store in enumerate(source_stores):
            source_store.close()
            (target / "sources" / str(index)).rmdir()
        for name in ("sources", "renders", "scratch"):
            require(not any((target / name).iterdir()), "work_directory_not_empty")
            (target / name).rmdir()
        target.rmdir()
    write_json(settings.evidence / LONG_RUN_REPORT, {"rows": rows})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
