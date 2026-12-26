"""Explicit read-only pinned Comfy types and CPU tensors; no host or queue connection."""

from __future__ import annotations

import importlib
import json
import math
import struct
import sys
import time
from collections.abc import Sequence
from typing import Any, Final

from scripts.render_qualification.cases import (
    AUDIBLE_SOURCE_CASES,
    SOURCE_CASES,
    SOURCE_FRAMES,
)
from scripts.render_qualification.common import ROOT, require, work_directory
from scripts.render_qualification.settings import Settings

_VIDEO_KINDS: Final = ("audio", "silent", "vfr")
_SAMPLES_PER_FRAME: Final = 2000
_PATCH_PIXELS: Final = 16
_PATCH_BYTES: Final = _PATCH_PIXELS * 3


def clip(
    clip_id: str, asset_id: str, track_id: str, start: int = 0, duration: int = SOURCE_FRAMES
) -> dict[str, Any]:
    return {
        "clip_id": clip_id,
        "asset_id": asset_id,
        "track_id": track_id,
        "start_frame": start,
        "duration_frames": duration,
        "source_start_frame": 0,
        "enabled": True,
        "transform": {
            "anchor_x_bp": 5000,
            "anchor_y_bp": 5000,
            "position_x_bp": 0,
            "position_y_bp": 0,
            "scale_x_bp": 10000,
            "scale_y_bp": 10000,
            "rotation_mdeg": 0,
        },
        "crop": {"left_bp": 0, "top_bp": 0, "right_bp": 0, "bottom_bp": 0},
        "opacity_bp": 10000,
        "blend": "normal",
        "text": None,
        "transition": {"kind": "none", "duration_frames": 0},
        "effect": {
            "kind": "none",
            "brightness_permille": 0,
            "contrast_permille": 1000,
            "saturation_permille": 1000,
        },
    }


def _mode(arguments: Sequence[str]) -> str:
    if "--commands" in arguments:
        return "commands"
    if "--service-bootstrap" in arguments:
        return "bootstrap"
    if "--service-qualified" in arguments:
        return "qualified"
    return "source"


def _source_wire(wire: Any, case: str, claims: Sequence[Any]) -> Any:
    wire["assets"] = [row.asset.to_wire() for row in claims]
    wire["output"].update(width=64, height=64, duration_frames=SOURCE_FRAMES)
    wire["tracks"] = [
        {
            "track_id": "primary",
            "kind": "primary_video",
            "order": 0,
            "enabled": True,
            "locked": False,
        },
        {
            "track_id": "overlay",
            "kind": "video_overlay",
            "order": 1,
            "enabled": True,
            "locked": False,
        },
        {
            "track_id": "image",
            "kind": "image_overlay",
            "order": 2,
            "enabled": True,
            "locked": False,
        },
    ]
    wire["clips"] = [clip("main", "video_1", "primary")]
    if case == "cfr_silent":
        wire["clips"][0]["asset_id"] = "video_2"
    elif case == "vfr":
        wire["clips"] = [clip("main", "video_3", "primary", duration=20)]
    elif case == "cpu_image":
        wire["clips"] = [clip("image", "image_1", "image")]
        wire["clips"][0]["transform"].update(scale_x_bp=80000, scale_y_bp=80000)
    elif case == "audio_gap":
        wire["clips"] = [clip("main", "video_1", "primary", start=4, duration=16)]
    elif case == "owner_handoff":
        wire["clips"] = [
            clip("main", "video_1", "primary"),
            clip("later", "video_2", "primary", start=12, duration=12),
        ]
    elif case == "overlay_audio_excluded":
        wire["clips"] = [
            clip("silent", "video_2", "primary"),
            clip("overlay", "video_1", "overlay"),
        ]
    elif case == "overlay_only_audible":
        wire["clips"] = [clip("overlay", "video_1", "overlay")]
    elif case == "overlay_only_silent":
        wire["clips"] = [clip("overlay", "video_2", "overlay")]
    elif case == "dual_role":
        wire["clips"] = [
            clip("main", "video_1", "primary"),
            clip("overlay", "video_1", "overlay"),
        ]
    elif case == "disabled_primary_overlay":
        wire["clips"] = [
            clip("main", "video_1", "primary"),
            clip("overlay", "video_1", "overlay"),
        ]
        wire["tracks"][0]["enabled"] = False
    return wire


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    settings = Settings.from_environment()
    sys.path.insert(0, str(settings.comfyui_root))
    sys.path.insert(0, str(ROOT))
    # GUARD: the supplied host's tree goes on the path before the product is imported, as in the
    # accepted run. Importing product modules at the top of this file would reorder that.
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

    video_from_file = video_types.VideoFromFile
    mode = _mode(arguments)
    target = work_directory(settings.evidence, mode)
    require(not target.exists(), "work_directory_exists")
    target.mkdir(parents=True)
    for name in ("sources", "renders", "scratch"):
        (target / name).mkdir()
    folder_paths.input_directory = str(target)
    source_stores = []
    for index in range(len(_VIDEO_KINDS)):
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
    control = Control()
    try:
        with pinned_tools(settings, control) as (encoder, probe):
            videos = []
            for number, kind in enumerate(_VIDEO_KINDS):
                stage = source_stores[number].begin(
                    "render-" + f"{number:032x}", "sha256:" + "c" * 64
                )
                count = 8 if kind == "vfr" else 12
                raw = b"".join(
                    bytes((32 + i * 16, 48 + i * 8, 64 + i * 4)) * 4096 for i in range(count)
                )
                rawpath = stage.write_input(raw, suffix=".bin")
                args = [
                    "-hide_banner", "-nostdin", "-v", "error", "-n",
                    "-f", "rawvideo", "-pixel_format", "rgb24",
                    "-video_size", "64x64", "-framerate", "12", "-i", rawpath.name,
                ]  # fmt: skip
                if kind != "silent":
                    args += ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1"]
                graph = (
                    "scale=out_color_matrix=bt709:in_range=full:out_range=tv,"
                    "format=yuv420p,setsar=1"
                )
                if kind == "vfr":
                    graph += (
                        ",settb=1/24,setpts='0*eq(N,0)+2*eq(N,1)+6*eq(N,2)+8*eq(N,3)"
                        "+10*eq(N,4)+14*eq(N,5)+16*eq(N,6)+18*eq(N,7)'"
                    )
                args += [
                    "-vf", graph, "-fps_mode", "passthrough", "-enc_time_base:v", "1:24",
                    "-frames:v", str(count), "-c:v", "libx264", "-threads", "2", "-bf", "0",
                    "-pix_fmt", "yuv420p", "-color_range", "tv", "-colorspace", "bt709",
                    "-color_primaries", "bt709", "-color_trc", "bt709",
                    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
                    "-video_track_timescale", "24", "-movie_timescale", "48000",
                ]  # fmt: skip
                args += ["-an"] if kind == "silent" else ["-c:a", "aac", "-ar", "48000", "-ac", "1"]
                # Source inputs are finite. A video frame output cap can prematurely stop
                # audio muxing and create an unavailable source interval in this fixture.
                position = args.index("-frames:v")
                del args[position : position + 2]
                args += ["output.mp4"]
                with render_process_session() as session:
                    result = session.run(
                        encoder,
                        tuple(args),
                        cwd=stage.output_path.parent,
                        control=control,
                        check_staging=stage.check_budget,
                    )
                    require(
                        result.exit_code == 0
                        and result.diagnostic_bytes == 0
                        and session.active_processes == 0,
                        f"source_encode_failed:{kind}",
                    )
                videos.append(video_from_file(str(stage.output_path)))
            image = torch.full((1, 8, 8, 3), 0.75, dtype=torch.float32, device="cpu")
            registry = H3ReferenceRegistryNode().build_registry(images=image, videos=videos)[0]
            receipt = binding.claim_process_authoring_sources(registry)
            if receipt is None:
                raise RuntimeError("source_claim_missing")
            claims = tuple(claim_render_source(receipt, row.asset_id) for row in registry.assets)
            print(
                json.dumps(
                    {
                        "runtime": {
                            "python": sys.version.split()[0],
                            "torch": torch.__version__,
                            "device": str(image.device),
                            "video_class": (
                                f"{video_from_file.__module__}.{video_from_file.__name__}"
                            ),
                        },
                        "claims": [
                            {
                                "asset": row.asset.asset_id,
                                "origin": row.origin.value,
                                "frames": row.asset.source_frame_count,
                                "audio": row.asset.embedded_audio,
                            }
                            for row in claims
                        ],
                    }
                ),
                flush=True,
            )
            if mode == "commands":
                from scripts.render_qualification import command_qualification

                command_qualification.run(
                    settings=settings,
                    claims=claims,
                    binding=receipt,
                    encoder=encoder,
                    probe=probe,
                    control=control,
                    store=output_store,
                    clip=clip,
                )
                return 0
            if mode in {"bootstrap", "qualified"}:
                from scripts.render_qualification import native_service_qualification

                native_service_qualification.run(
                    settings=settings,
                    claims=claims,
                    binding=receipt,
                    encoder=encoder,
                    probe=probe,
                    control=control,
                    store=output_store,
                    clip=clip,
                    bootstrap=mode == "bootstrap",
                )
                return 0
            selected = set(arguments)
            for index, case in enumerate(SOURCE_CASES):
                if selected and case not in selected:
                    continue
                wire = _source_wire(corpus_snapshot(settings), case, claims)
                wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
                snapshot = decode_public_snapshot(wire)
                history = PreparedAuthoringHistory(
                    snapshot, receipt.generation, claims, load_packaged_font_manifest()
                )
                bound = prepare_bound_render_plan(history, snapshot, lambda: True)
                require(
                    {asset.asset_id: asset for asset in snapshot.assets}
                    == {source.asset.asset_id: source.asset for source in claims},
                    f"snapshot_assets_differ:{case}",
                )
                expected_audio = case in AUDIBLE_SOURCE_CASES
                require(
                    bound.plan.emits_audio_stream == expected_audio,
                    f"unexpected_audio_policy:{case}",
                )
                sources = acquire_render_job_sources(bound, deadline=control.deadline)
                stage = output_store.begin("render-" + f"{index:032x}", "sha256:" + "d" * 64)
                print(
                    json.dumps(
                        {"case": case, "phase": "begin", "audio": bound.plan.emits_audio_stream}
                    ),
                    flush=True,
                )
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
                        require(
                            observed.frame_count == SOURCE_FRAMES
                            and observed.audio_streams == int(bound.plan.emits_audio_stream),
                            f"output_streams_differ:{case}",
                        )
                        if bound.plan.emits_audio_stream:
                            require(
                                observed.audio_effective_samples
                                == SOURCE_FRAMES * _SAMPLES_PER_FRAME,
                                f"audio_samples_differ:{case}",
                            )
                        # Spatial average of a 4x4 center patch for every output frame.
                        # fmt: off
                        patch = (
                            "-v", "error", "-threads", "1", "-i", "output.mp4",
                            "-vf", "crop=4:4:30:30", "-frames:v", str(SOURCE_FRAMES),
                            "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
                        )
                        # fmt: on
                        decoded = session.run(
                            encoder, patch, cwd=stage.output_path.parent, control=control
                        )
                        require(
                            decoded.exit_code == 0
                            and len(decoded.stdout) == SOURCE_FRAMES * _PATCH_BYTES,
                            f"patch_readback_failed:{case}",
                        )
                        colors = [
                            tuple(
                                round(
                                    sum(
                                        decoded.stdout[
                                            f * _PATCH_BYTES + c : (f + 1) * _PATCH_BYTES : 3
                                        ]
                                    )
                                    / _PATCH_PIXELS
                                )
                                for c in range(3)
                            )
                            for f in range(SOURCE_FRAMES)
                        ]
                        if case == "cpu_image":
                            require(
                                all(max(abs(c - 191) for c in color) <= 10 for color in colors),
                                f"image_color_differs:{case}",
                            )
                        else:
                            for chunk in bound.plan.resolved_operations:
                                for frame in chunk.frames:
                                    expected = (0, 0, 0)
                                    if frame.layers:
                                        at = frame.layers[-1].source_frame
                                        if at is None:
                                            raise RuntimeError(f"source_frame_absent:{case}")
                                        expected = (32 + at * 16, 48 + at * 8, 64 + at * 4)
                                    require(
                                        max(
                                            abs(a - b)
                                            for a, b in zip(
                                                colors[frame.frame], expected, strict=True
                                            )
                                        )
                                        <= 18,
                                        f"frame_color_differs:{case}:{frame.frame}",
                                    )
                        audio_rms = []
                        if bound.plan.emits_audio_stream:
                            for start in (2000, 12000, 28000, 43000):
                                trim = (
                                    f"atrim=start_sample={start}:end_sample={start + 2048},"
                                    "asetpts=N/SR/TB"
                                )
                                # fmt: off
                                window = (
                                    "-v", "error", "-threads", "1", "-i", "output.mp4",
                                    "-map", "0:a:0", "-af", trim,
                                    "-f", "f32le", "-ac", "1", "-ar", "48000", "pipe:1",
                                )
                                # fmt: on
                                pcm = session.run(
                                    encoder, window, cwd=stage.output_path.parent, control=control
                                )
                                require(
                                    pcm.exit_code == 0
                                    and pcm.diagnostic_bytes == 0
                                    and len(pcm.stdout) == 8192,
                                    f"audio_readback_failed:{case}",
                                )
                                values = struct.unpack("<2048f", pcm.stdout)
                                rms = math.sqrt(sum(value * value for value in values) / 2048)
                                audio_rms.append(round(rms, 6))
                                expected_tone = any(
                                    frame.audio_span is not None
                                    for chunk in bound.plan.resolved_operations
                                    for frame in chunk.frames
                                    if frame.frame * _SAMPLES_PER_FRAME
                                    <= start + 1024
                                    < (frame.frame + 1) * _SAMPLES_PER_FRAME
                                )
                                require(
                                    rms > 0.03 if expected_tone else rms < 0.002,
                                    f"audio_level_differs:{case}:{start}",
                                )
                        require(session.active_processes == 0, f"process_left_running:{case}")
                        print(
                            json.dumps(
                                {
                                    "case": case,
                                    "phase": "PASS",
                                    "output": observed.output_fingerprint,
                                    "audio_samples": observed.audio_effective_samples,
                                    "audio_rms": audio_rms,
                                    "colors": colors,
                                    "active": 0,
                                }
                            ),
                            flush=True,
                        )
                finally:
                    sources.release()
                    output_store.discard(stage)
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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
