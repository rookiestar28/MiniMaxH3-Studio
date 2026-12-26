"""Render edits at 1920x1080, so that a render job's limits are set with them in view.

A job's address space and thread count follow the number of inputs the tool opens, each with its own
threads, and hardly the length of the edit; its memory follows the size of what it reads. The cases
are an ordinary edit, a dense one and the widest a composition can be: every reference picture,
three videos with sound, and a replay input for every video on every video track. The ordinary
edits are also made into output previews. The rows are calibration figures only, never evidence of
a subject.
"""

from __future__ import annotations

import importlib
import json
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Final, NamedTuple

from comfyui_h3_context.core.composition_contract import MAX_CLIPS, MAX_TRACKS, WIPE_KINDS
from comfyui_h3_context.core.registry import MAX_REFERENCE_IMAGES, MAX_REFERENCE_VIDEOS
from scripts.render_qualification.common import (
    CASE_VARIABLE,
    ROOT,
    require,
    work_directory,
)
from scripts.render_qualification.real_media_compositor import clip
from scripts.render_qualification.settings import Settings

_WIDTH: Final = 1920
_HEIGHT: Final = 1080
_SOURCE_SECONDS: Final = 4
# One track is kept for the pictures; every other one holds video.
_VIDEO_TRACKS: Final = MAX_TRACKS - 1
_FONT_ID: Final = "h3.font.noto_sans.v1"
# Every picture the registry admits, in two sizes. A capture reserves three times a picture's size,
# so the ninth of 1920x1080 does not fit the image pool: one is smaller. The small set opens the
# same inputs and threads where the large one may not fit the memory limit.
PICTURE_SETS: Final = {
    "large": ((_WIDTH, _HEIGHT),) * (MAX_REFERENCE_IMAGES - 1) + ((1280, 720),),
    "small": ((320, 180),) * MAX_REFERENCE_IMAGES,
}
# Each picture and video is one input, and each video has one more on each video track.
_WIDEST: Final = MAX_REFERENCE_IMAGES + MAX_REFERENCE_VIDEOS * (1 + _VIDEO_TRACKS)


class Case(NamedTuple):
    name: str
    pictures: str  # which set of pictures the registry holds
    inputs: int  # what the built graph has to open
    preview: bool = False


CASES: Final = (
    Case("ordinary", "large", 2, preview=True),
    Case("ordinary-long", "large", 2, preview=True),
    Case("dense", "large", 2),
    Case("most-inputs", "large", _WIDEST),
    Case("most-clips", "large", _WIDEST),
    Case("most-inputs-small", "small", _WIDEST),
)


def _track(track_id: str, kind: str, order: int) -> dict[str, Any]:
    return {"track_id": track_id, "kind": kind, "order": order, "enabled": True, "locked": False}


def font_asset() -> dict[str, Any]:
    return {
        "asset_id": _FONT_ID,
        "kind": "font",
        "source_time_base": None,
        "source_frame_count": None,
        "source_sample_count": None,
        "embedded_audio": "absent",
        "timestamp_policy": "not_applicable",
        "landmarks": [],
    }


def _title(length: int, *, decorated: bool) -> dict[str, Any]:
    """One title over the whole edit: one short line, or 32 long lines with every decoration."""
    lines = ["B0" + "H3" * 30, *["H3" * 31] * 31] if decorated else ["H3"]
    text: dict[str, Any] = {
        "content": "\n".join(lines),
        "font_asset_id": _FONT_ID,
        "size_px": 32,
        "weight": 700,
        "style": "italic",
        "align": "center",
        "line_height_bp": 7500,
        "fill_rgba": [255, 255, 255, 128],
        "background_rgba": None,
    }
    if decorated:
        text.update(
            stroke={"rgba": [0, 255, 0, 128], "width_px": 32},
            shadow={"rgba": [0, 0, 255, 128], "offset_x_px": 64, "offset_y_px": -64},
            background_rgba=[255, 0, 0, 128],
            background_padding_px=64,
        )
    row = clip("title", "", "titles", duration=length)
    row["asset_id"], row["text"] = None, text
    return row


def _one_source(
    length: int, block: int, *, dense: bool
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    """One video cut into blocks back to back, with one title; dense adds a wiped overlay."""
    tracks = [_track("primary", "primary_video", 0)]
    if dense:
        tracks.append(_track("overlay", "video_overlay", 1))
    tracks.append(_track("titles", "text_overlay", len(tracks)))
    clips: list[dict[str, Any]] = []
    for number, start in enumerate(range(0, length, block)):
        held = min(block, length - start)
        clips.append(clip(f"base-{number}", "video_1", "primary", start=start, duration=held))
        if dense:
            # A transition needs one lower clip for its whole length: the same block.
            row = clip(f"wipe-{number}", "video_1", "overlay", start=start, duration=held)
            row["opacity_bp"] = 5000
            row["transition"] = {"kind": WIPE_KINDS[number % 4], "duration_frames": held}
            clips.append(row)
    clips.append(_title(length, decorated=dense))
    return tracks, clips, length


def _widest(
    video_clips: int, frames: int
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    """Every picture, and the videos spread so that each track shows each of them again.

    Two clips share each time slot, the most video layers a frame may have, and the clips go round
    the video tracks, so that neighbours on a track never overlap and each track takes the videos in
    turn.
    """
    pictures = MAX_REFERENCE_IMAGES
    tracks = [_track("primary", "primary_video", 0)]
    tracks += [_track(f"overlay-{n}", "video_overlay", n) for n in range(1, _VIDEO_TRACKS)]
    tracks.append(_track("pictures", "image_overlay", _VIDEO_TRACKS))
    clips: list[dict[str, Any]] = []
    for number in range(video_clips):
        track = number % _VIDEO_TRACKS
        video = number // _VIDEO_TRACKS % MAX_REFERENCE_VIDEOS + 1
        row = clip(
            f"v{number:03d}",
            f"video_{video}",
            tracks[track]["track_id"],
            start=number // 2 * frames,
            duration=frames,
        )
        if track:
            # A half-size inset, the same for every clip of the track.
            row["transform"].update(
                scale_x_bp=5000,
                scale_y_bp=5000,
                position_x_bp=(-2500, 0, 2500)[(track - 1) % 3],
                position_y_bp=-2500 if track <= 3 else 2500,
            )
        clips.append(row)
    length = (video_clips + 1) // 2 * frames
    held = length // pictures
    for number in range(pictures):
        row = clip(
            f"p{number}", f"image_{number + 1}", "pictures", start=number * held, duration=held
        )
        row["transform"].update(
            scale_x_bp=2500, scale_y_bp=2500, position_x_bp=2500, position_y_bp=2500
        )
        clips.append(row)
    return tracks, clips, length


def layout(name: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    """The tracks, clips and length of one case."""
    if name == "ordinary":
        return _one_source(96, 48, dense=False)
    if name == "ordinary-long":
        return _one_source(1800, 96, dense=False)
    if name == "dense":
        return _one_source(96, 48, dense=True)
    if name == "most-clips":
        return _widest(MAX_CLIPS - MAX_REFERENCE_IMAGES, 2)
    require(name in {"most-inputs", "most-inputs-small"}, f"unknown_case:{name}")
    # The fewest placements that open every input: each video twice on each video track.
    return _widest(_VIDEO_TRACKS * MAX_REFERENCE_VIDEOS * 2, 4)


def _source_arguments(frequency: int) -> tuple[str, ...]:
    colour = "colorprim=bt709:transfer=bt709:colormatrix=bt709"
    return (
        "-hide_banner", "-nostdin", "-v", "error", "-n",
        "-f", "lavfi",
        "-i", f"testsrc2=size={_WIDTH}x{_HEIGHT}:rate=24:duration={_SOURCE_SECONDS}",
        "-f", "lavfi",
        "-i", f"sine=frequency={frequency}:sample_rate=48000:duration={_SOURCE_SECONDS}",
        "-vf", "scale=out_color_matrix=bt709:in_range=full:out_range=tv,format=yuv420p,setsar=1",
        "-c:v", "libx264", "-threads", "2", "-bf", "0", "-pix_fmt", "yuv420p",
        "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709",
        "-color_trc", "bt709", "-x264-params", colour,
        "-video_track_timescale", "24", "-movie_timescale", "48000",
        "-c:a", "aac", "-ar", "48000", "-ac", "1", "output.mp4",
    )  # fmt: skip


def _preview(settings: Settings, root: Path, body: bytes, parent: Any) -> dict[str, Any]:
    """The output preview of one render under the preview's own limits.

    This host has no issued qualification yet, so the pinned pair stands in for one.
    """
    module: Any = importlib.import_module("comfyui_h3_context.adapters.authoring_output_preview")
    identity = SimpleNamespace(
        renderer_fingerprint=settings.ffmpeg_fingerprint,
        probe_fingerprint=settings.ffprobe_fingerprint,
    )
    original = module.load_renderer_qualification
    module.load_renderer_qualification = lambda: identity
    root.mkdir()
    backend = module.NativeOutputPreview(
        root=root, renderer_path=settings.ffmpeg, probe_path=settings.ffprobe
    )
    outcome = "accepted"
    began = time.monotonic()
    try:
        backend.render(body, parent, lambda: None)
    except (RuntimeError, ValueError) as error:
        outcome = str(error)
    finally:
        seconds = round(time.monotonic() - began, 3)
        backend.close()
        module.load_renderer_qualification = original
        require(not any(root.iterdir()), "work_directory_not_empty")
        root.rmdir()
    return {"preview": outcome, "preview_seconds": seconds}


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
    from comfyui_h3_context.adapters.authoring_render_graph import build_render_graph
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

    target = work_directory(settings.evidence, "wide-edits")
    require(not target.exists(), "work_directory_exists")
    target.mkdir(parents=True)
    for name in ("sources", "renders", "scratch"):
        (target / name).mkdir()
    folder_paths.input_directory = str(target)
    source_stores = []
    for index in range(MAX_REFERENCE_VIDEOS):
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
            os.environ[CASE_VARIABLE] = "source"
            paths = []
            for number in range(MAX_REFERENCE_VIDEOS):
                stage = source_stores[number].begin(
                    "render-" + f"{number:032x}", "sha256:" + "c" * 64
                )
                with render_process_session() as session:
                    result = session.run(
                        encoder,
                        _source_arguments(440 + 110 * number),
                        cwd=stage.output_path.parent,
                        control=control,
                        check_staging=stage.check_budget,
                    )
                    require(
                        result.exit_code == 0 and result.diagnostic_bytes == 0,
                        f"source_encode_failed:{number}",
                    )
                paths.append(str(stage.output_path))
            # One registry at a time: each set's cases are done before the next one is captured.
            for picture_set, sizes in PICTURE_SETS.items():
                images = [
                    torch.full((1, height, width, 3), (number + 1) / 10, dtype=torch.float32)
                    for number, (width, height) in enumerate(sizes)
                ]
                videos = [video_types.VideoFromFile(path) for path in paths]
                registry = H3ReferenceRegistryNode().build_registry(images=images, videos=videos)
                receipt = binding.claim_process_authoring_sources(registry[0])
                if receipt is None:
                    raise RuntimeError("source_claim_missing")
                claims = tuple(
                    claim_render_source(receipt, row.asset_id) for row in registry[0].assets
                )
                for number, case in enumerate(CASES):
                    if case.pictures != picture_set:
                        continue
                    os.environ[CASE_VARIABLE] = case.name
                    control = Control()
                    tracks, clips, length = layout(case.name)
                    wire = corpus_snapshot(settings)
                    wire["assets"] = [row.asset.to_wire() for row in claims]
                    if any(row["text"] is not None for row in clips):
                        wire["assets"].append(font_asset())
                    wire["output"].update(width=_WIDTH, height=_HEIGHT, duration_frames=length)
                    wire["tracks"], wire["clips"] = tracks, clips
                    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
                    snapshot = decode_public_snapshot(wire)
                    history = PreparedAuthoringHistory(
                        snapshot, receipt.generation, claims, load_packaged_font_manifest()
                    )
                    bound = prepare_bound_render_plan(history, snapshot, lambda: True)
                    sources = acquire_render_job_sources(bound, deadline=control.deadline)
                    stage = output_store.begin("render-" + f"{number:032x}", "sha256:" + "d" * 64)
                    row: dict[str, Any] = {
                        "case": case.name,
                        "clips": len(clips),
                        "output_frames": length,
                        "outcome": "accepted",
                    }
                    observed = None
                    try:
                        prepared = prepare_render_assets(
                            plan=bound.plan, sources=sources, stage=stage, control=control
                        )
                        graph = build_render_graph(plan=bound.plan, prepared=prepared)
                        row["inputs"] = graph.arguments.count("-i")
                        # Fewer inputs than claimed would set the limits from a narrower edit.
                        require(
                            row["inputs"] == case.inputs,
                            f"input_count_differs:{case.name}:{row['inputs']}",
                        )
                        try:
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
                        except RuntimeError as error:
                            # A job the limits stop is a result of the measurement, not a fault.
                            row["outcome"] = str(error)
                        if observed is not None:
                            require(
                                observed.frame_count == length and observed.audio_streams == 1,
                                f"output_differs:{case.name}",
                            )
                            if case.preview:
                                os.environ[CASE_VARIABLE] = f"{case.name}-preview"
                                body = stage.output_path.read_bytes()
                                row.update(_preview(settings, target / "preview", body, observed))
                    finally:
                        sources.release()
                        output_store.discard(stage)
                    print(json.dumps(row), flush=True)
    finally:
        os.environ.pop(CASE_VARIABLE, None)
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
