"""Closed lowering of already-resolved authoring frames, never a command/history resolver."""

from __future__ import annotations

import logging
import math
import re
from collections.abc import Callable
from dataclasses import dataclass, replace
from itertools import pairwise
from pathlib import Path

from ..core.authoring_render_jobs import render_plan_fingerprint
from ..core.canonical import canonical_fingerprint
from ..core.clip_audio import SAMPLES_PER_FRAME, clip_audio_run
from ..core.composition_contract import WIPE_KINDS, ResolvedLayer, Transition
from ..core.render_planner import PlanClipAudio, RenderPlanV1
from .authoring_render_executor import PreparedRenderAssets, PreparedRenderMedia

_LOGGER = logging.getLogger(__name__)
# IMPORTANT: the composition contract floors a frame's source time to a whole source tick and
# then to a sample, so a span is within one tick plus one sample of 2000. 48 samples is the tick
# of a 1/1000 time base, the coarsest one carried with sound here. Requiring exactly 2000 fails
# every source whose time base does not divide by 24 (25 and 50 fps).
AUDIO_SPAN_TOLERANCE_SAMPLES = 49
_VIDEO_INPUT_OPTIONS = (
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "mov",
    "-enable_drefs",
    "0",
    "-use_absolute_path",
    "0",
    "-err_detect",
    "explode",
)


class RenderGraphError(RuntimeError):
    def __init__(self, code: str = "plan_mismatch") -> None:
        self.code = code if code in {"plan_mismatch", "resource_limit"} else "plan_mismatch"
        super().__init__(self.code)


@dataclass(frozen=True, slots=True, repr=False)
class RenderLayerRun:
    layer: ResolvedLayer
    start: int
    end: int
    source_frames: tuple[int | None, ...]
    source_pts: tuple[int | None, ...]
    dissolve_frames: int


@dataclass(frozen=True, slots=True)
class RenderAudioRun:
    start: int
    end: int
    asset_id: str | None
    clip_id: str | None
    source_start: int


@dataclass(frozen=True, slots=True, repr=False)
class RenderSchedule:
    frame_count: int
    layers: tuple[RenderLayerRun, ...]
    audio: tuple[RenderAudioRun, ...]
    emits_audio_stream: bool


def _constant(layer: ResolvedLayer) -> ResolvedLayer:
    return replace(
        layer,
        source_frame=None,
        source_pts=None,
        transition_elapsed_frames=None,
        operation_ids=tuple(
            value for value in layer.operation_ids if value not in {"CrossDissolveV1", "WipeV1"}
        ),
    )


def compile_render_schedule(plan: RenderPlanV1) -> RenderSchedule:
    if type(plan) is not RenderPlanV1 or not 1 <= plan.output_profile.duration_frames <= 3600:
        raise RenderGraphError()
    grouped: dict[str, list[tuple[int, ResolvedLayer]]] = {}
    precedes: dict[str, set[str]] = {}
    audio: list[RenderAudioRun] = []
    expected = 0
    # One anchor per contiguous run of one clip; it crosses chunk boundaries.
    anchor: tuple[str, str, int, int] | None = None
    for chunk in plan.resolved_operations:
        if (
            chunk.start_frame != expected
            or not chunk.frames
            or chunk.chunk_fingerprint != canonical_fingerprint(chunk.fingerprint_material())
        ):
            raise RenderGraphError()
        for frame in chunk.frames:
            if frame.frame != expected:
                raise RenderGraphError()
            expected += 1
            if len({layer.clip_id for layer in frame.layers}) != len(frame.layers):
                raise RenderGraphError()
            previous: str | None = None
            for layer in frame.layers:
                grouped.setdefault(layer.clip_id, []).append((frame.frame, layer))
                precedes.setdefault(layer.clip_id, set())
                if previous is not None:
                    precedes[layer.clip_id].add(previous)
                previous = layer.clip_id
            span = frame.audio_span
            if span is None:
                anchor = None
                run = RenderAudioRun(frame.frame * 2000, (frame.frame + 1) * 2000, None, None, 0)
            else:
                if (
                    span.output_start_sample != frame.frame * 2000
                    or span.output_end_sample != (frame.frame + 1) * 2000
                    or span.source_start_sample < 0
                    or abs(span.source_end_sample - span.source_start_sample - 2000)
                    > AUDIO_SPAN_TOLERANCE_SAMPLES
                ):
                    raise RenderGraphError()
                if anchor is None or anchor[:2] != (span.asset_id, span.clip_id):
                    anchor = (span.asset_id, span.clip_id, frame.frame, span.source_start_sample)
                source_start = anchor[3] + (frame.frame - anchor[2]) * 2000
                if abs(span.source_start_sample - source_start) > AUDIO_SPAN_TOLERANCE_SAMPLES:
                    raise RenderGraphError()
                run = RenderAudioRun(
                    span.output_start_sample,
                    span.output_end_sample,
                    span.asset_id,
                    span.clip_id,
                    source_start,
                )
            if audio and (
                audio[-1].end == run.start
                and (audio[-1].asset_id, audio[-1].clip_id) == (run.asset_id, run.clip_id)
                and (
                    run.asset_id is None
                    or audio[-1].source_start + audio[-1].end - audio[-1].start == run.source_start
                )
            ):
                audio[-1] = replace(audio[-1], end=run.end)
            else:
                audio.append(run)
    if expected != plan.output_profile.duration_frames or len(grouped) > 128:
        raise RenderGraphError()
    emits = any(run.asset_id is not None for run in audio)
    if emits is not plan.emits_audio_stream:
        raise RenderGraphError()
    # A clip first appearing later may be BELOW an existing clip. First-seen order would
    # invert that overlap; preserve the actual per-frame stack's partial order instead.
    ordered: list[str] = []
    while precedes:
        ready = sorted(key for key, before in precedes.items() if not before)
        if not ready:
            raise RenderGraphError()
        for key in ready:
            ordered.append(key)
            del precedes[key]
        for before in precedes.values():
            before.difference_update(ready)
    layers: list[RenderLayerRun] = []
    for key in ordered:
        rows = grouped[key]
        start, first = rows[0]
        constant = _constant(first)
        elapsed: list[int] = []
        prior_source = -1
        prior_pts = -1
        for offset, (position, layer) in enumerate(rows):
            if position != start + offset or _constant(layer) != constant:
                raise RenderGraphError()
            if layer.transition_elapsed_frames is not None:
                if layer.transition_elapsed_frames != offset or offset != len(elapsed):
                    raise RenderGraphError()
                elapsed.append(offset)
            if layer.source_frame is not None:
                if (
                    layer.source_pts is None
                    or layer.source_frame < prior_source
                    or layer.source_pts < prior_pts
                ):
                    raise RenderGraphError()
                prior_source, prior_pts = layer.source_frame, layer.source_pts
            elif layer.source_pts is not None:
                raise RenderGraphError()
        if first.wipe is not None and (
            type(first.wipe) is not Transition
            or first.wipe.kind not in WIPE_KINDS
            or type(first.wipe.duration_frames) is not int
            or not 1 <= first.wipe.duration_frames <= min(300, len(rows))
            or len(elapsed) != first.wipe.duration_frames
        ):
            # CRITICAL: the descriptor lowers the entire clip, but the resolved active window
            # is authoritative. A mismatched duration shifts the export edge independently.
            raise RenderGraphError()
        layers.append(
            RenderLayerRun(
                first,
                start,
                start + len(rows),
                tuple(row.source_frame for _, row in rows),
                tuple(row.source_pts for _, row in rows),
                len(elapsed) if first.wipe is None else 0,
            )
        )
    return RenderSchedule(expected, tuple(layers), tuple(audio), emits)


@dataclass(frozen=True, slots=True, repr=False)
class RenderGraphProgram:
    arguments: tuple[str, ...]
    filter_graph: str


def _decimal(value: float) -> str:
    if not math.isfinite(value):
        raise RenderGraphError()
    return format(value, ".12g")


def _balanced_sum(terms: list[str]) -> str:
    """Return ``terms`` added up as a balanced tree of parenthesized pairs, in their order."""
    if len(terms) < 2:
        return "".join(terms)
    middle = len(terms) // 2
    return f"({_balanced_sum(terms[:middle])}+{_balanced_sum(terms[middle:])})"


def _clip_audio_filters(entry: PlanClipAudio, run: RenderAudioRun) -> str:
    """The filters that give a clip's audio adjustments over one of its audio runs."""

    origin = entry.start_frame * SAMPLES_PER_FRAME
    try:
        applied = clip_audio_run(
            entry.audio, entry.duration_frames, run.start - origin, run.end - origin
        )
    except ValueError as exc:
        # A run of the clip outside the clip: the plan does not describe one composition.
        raise RenderGraphError() from exc
    chain = ""
    if applied.volume is not None:
        chain += f",volume={_decimal(applied.volume)}"
    if applied.fade_in is not None:
        samples, silence = applied.fade_in
        chain += f",afade=t=in:ss=0:ns={samples}:silence={_decimal(silence)}"
    if applied.fade_out is not None:
        start, samples, unity = applied.fade_out
        chain += f",afade=t=out:ss={start}:ns={samples}"
        if unity != 1.0:
            # The run resumes inside the ramp and continues it from the level reached.
            chain += f":unity={_decimal(unity)}"
    return chain


def _rgba(value: tuple[int, int, int, int]) -> str:
    return "0x" + "".join(f"{channel:02x}" for channel in value)


def _composition_units(
    layers: tuple[RenderLayerRun, ...], media: dict[str, PreparedRenderMedia]
) -> tuple[tuple[int, ...], ...]:
    tracks: dict[str, list[int]] = {}
    for index, run in enumerate(layers):
        tracks.setdefault(run.layer.track_id, []).append(index)

    unit_for: list[tuple[int, ...]] = [(index,) for index in range(len(layers))]
    stock = tuple(unit_for)
    for track in tracks.values():
        track.sort(key=lambda index: layers[index].start)
        if any(
            layers[index].layer.blend != "normal"
            or layers[index].dissolve_frames
            or layers[index].layer.wipe is not None
            for index in track
        ) or any(layers[left].end > layers[right].start for left, right in pairwise(track)):
            continue
        by_source: dict[str, list[int]] = {}
        for index in track:
            run = layers[index]
            asset_id = run.layer.asset_id
            item = media.get(asset_id) if asset_id is not None else None
            if item is None or item.origin == "runtime_image" or item.timing is None:
                continue
            frame_count = item.timing.frame_count
            if (
                frame_count is not None
                and frame_count > 0
                and all(
                    ordinal is not None and 0 <= ordinal < frame_count
                    for ordinal in run.source_frames
                )
            ):
                by_source.setdefault(item.asset_id, []).append(index)
        for group in by_source.values():
            if len(group) > 1:
                unit = tuple(group)
                for index in unit:
                    unit_for[index] = unit

    if tuple(unit_for) == stock:
        return stock

    # Contracting sequential clips must preserve the resolved order wherever units overlap.
    before: dict[tuple[int, ...], set[tuple[int, ...]]] = {unit: set() for unit in unit_for}
    for left_index, left in enumerate(layers):
        for right_index, right in enumerate(layers[left_index + 1 :], start=left_index + 1):
            if left.start < right.end and right.start < left.end:
                before[unit_for[right_index]].add(unit_for[left_index])
    result: list[tuple[int, ...]] = []
    while before:
        ready = sorted((unit for unit in before if not before[unit]), key=min)
        if not ready:
            return stock
        for unit in ready:
            result.append(unit)
            del before[unit]
        for dependencies in before.values():
            dependencies.difference_update(ready)
    return tuple(result)


def _placement_geometry(
    layer: ResolvedLayer, native_w: int, native_h: int
) -> tuple[int, int, int, int, int, int]:
    """Crop origin, cropped size and scaled size of one placement, in output pixels."""

    crop, transform = layer.crop, layer.transform
    left, top = native_w * crop.left_bp // 10000, native_h * crop.top_bp // 10000
    right = (native_w * (10000 - crop.right_bp) + 9999) // 10000
    bottom = (native_h * (10000 - crop.bottom_bp) + 9999) // 10000
    crop_w, crop_h = right - left, bottom - top
    scaled_w = max(1, (crop_w * transform.scale_x_bp + 5000) // 10000)
    scaled_h = max(1, (crop_h * transform.scale_y_bp + 5000) // 10000)
    return left, top, crop_w, crop_h, scaled_w, scaled_h


def _unit_pixel_stage(
    unit: tuple[int, ...],
    layers: tuple[RenderLayerRun, ...],
    media: dict[str, PreparedRenderMedia],
) -> str | None:
    """The frame-local pixel stage that every placement of a replay unit shares, or None.

    CRITICAL: the stage goes in front of the router, once per unit, and nowhere else. It is
    colour conversion, crop, scale, opacity and an rgba tail: each a pure function of one
    frame, so it commutes with the router's frame selection and the output stays identical.
    A per-placement copy of it keeps a live filter chain for the whole encode, on screen or
    not, so composition state grows with the number of sequential placements. S2b
    ran 30 sequential placements under the 1 GiB child limit and died with native exit -12 at
    1,068,691,456 B peak commit; the copies cost 30.68 MB per placement, and hoisting the
    stage cut that to 10.30 MB (ablation V0 against V1, measured).
    Two changes look harmless and are not. Moving the stage after the router restores the
    per-placement copies. Hoisting per group of equal parameters instead of per unit puts
    several branches in front of the router that consume one decoded stream at different
    times, which is the shared fan-out this unit exists to remove. A unit whose placements
    differ in crop, scale or opacity, or that rotates or applies an effect, therefore keeps
    its per-placement chains (a recorded residual, same slope as before this change).
    """

    shared: tuple[tuple[int, int, int, int, int, int], int] | None = None
    for index in unit:
        run = layers[index]
        layer = run.layer
        item = media.get(layer.asset_id) if layer.asset_id is not None else None
        if (
            item is None
            or layer.text is not None
            or layer.blend != "normal"
            or layer.wipe is not None
            or run.dissolve_frames
            or layer.transform.rotation_mdeg != 0
            or layer.effect.kind != "none"
        ):
            return None
        here = (_placement_geometry(layer, item.width, item.height), layer.opacity_bp)
        if shared is None:
            shared = here
        elif here != shared:
            return None
    if shared is None:
        return None
    (left, top, crop_w, crop_h, scaled_w, scaled_h), opacity_bp = shared
    if scaled_w * scaled_h * 32 > 1024 * 1024 * 1024:
        return None
    return (
        "scale=in_color_matrix=bt709:in_range=tv:out_range=full,format=rgba,"
        f"crop=w={crop_w}:h={crop_h}:x={left}:y={top},"
        f"scale=w={scaled_w}:h={scaled_h}:flags=bilinear,setsar=1,"
        f"colorchannelmixer=aa={_decimal(opacity_bp / 10000)},format=rgba"
    )


# A fused audio group buffers one window in memory for the whole encode, and the child's
# allocation limit (-max_alloc, 64 MiB) must stay far above it: 30 s of mono float samples.
_AUDIO_LOOP_MAX_SAMPLES = 48000 * 30


def _audio_groups(
    audio: tuple[RenderAudioRun, ...], clip_audio: dict[str | None, PlanClipAudio]
) -> tuple[tuple[RenderAudioRun, ...], ...]:
    """Consecutive audio runs that read one identical source window back to back.

    Only runs of a clip without adjustments qualify, so every group of one is the chain the
    run always had.
    """

    groups: list[list[RenderAudioRun]] = []
    for run in audio:
        if groups:
            last = groups[-1][-1]
            if (
                run.asset_id is not None
                and run.asset_id == last.asset_id
                and run.source_start == last.source_start
                and run.end - run.start == last.end - last.start
                and run.start == last.end
                and run.end - run.start <= _AUDIO_LOOP_MAX_SAMPLES
                and run.clip_id not in clip_audio
                and last.clip_id not in clip_audio
            ):
                groups[-1].append(run)
                continue
        groups.append([run])
    return tuple(tuple(group) for group in groups)


def _transparent_span(width: int, height: int, frames: int, label: str) -> str:
    return (
        f"color=c=black@0:s={width}x{height}:r=24,format=rgba,"
        f"trim=end_frame={frames},settb=1/24,setpts=N[{label}]"
    )


def _leaf_name(path: Path) -> str:
    return path.name


def build_render_graph(
    *,
    plan: RenderPlanV1,
    prepared: PreparedRenderAssets,
    locate: Callable[[Path], str] = _leaf_name,
) -> RenderGraphProgram:
    """Trusted generated graph only. The executor separately pins every private input.

    ``locate`` gives the name the tool opens a prepared media or font file by: its leaf name in the
    job directory, unless the platform hands the tool a held descriptor instead.
    """
    if type(
        prepared
    ) is not PreparedRenderAssets or prepared.plan_fingerprint != render_plan_fingerprint(plan):
        raise RenderGraphError()
    try:
        schedule = compile_render_schedule(plan)
    except RenderGraphError as exc:
        trace = exc.__traceback__
        while trace is not None and trace.tb_next is not None:
            trace = trace.tb_next
        _LOGGER.warning(
            "authoring render graph refused: code=%s site=%d",
            exc.code,
            0 if trace is None else trace.tb_lineno,
        )
        raise
    width, height = plan.output_profile.width, plan.output_profile.height
    count = schedule.frame_count
    media = {row.asset_id: row for row in prepared.media}
    texts = {row.clip_id: row for row in prepared.texts}
    for path in (
        *(row.path for row in prepared.media),
        *(row.text_path for row in prepared.texts),
        *(row.font_path for row in prepared.texts),
        *(path for row in prepared.texts for path, _ in row.lines if path is not None),
    ):
        if (
            path.parent != prepared._stage.output_path.parent
            or re.fullmatch(r"[0-9a-f]{32}\.(bin|mp4|txt)", path.name) is None
        ):
            raise RenderGraphError()
    args = [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-xerror",
        "-n",
        "-filter_threads",
        "2",
        "-filter_complex_threads",
        "2",
        "-max_alloc",
        "67108864",
    ]
    units = _composition_units(schedule.layers, media)
    replays = {
        unit: len(prepared.media) + offset
        for offset, unit in enumerate(unit for unit in units if len(unit) > 1)
    }
    replay_member = {
        index: (input_index, pass_index)
        for unit, input_index in replays.items()
        for pass_index, index in enumerate(unit)
    }
    stages = {
        input_index: stage
        for unit, input_index in replays.items()
        if (stage := _unit_pixel_stage(unit, schedule.layers, media)) is not None
    }
    base_indexes = {index: slot for slot, unit in enumerate(units) for index in unit}
    stock_video = {
        run.layer.asset_id
        for index, run in enumerate(schedule.layers)
        if index not in replay_member
    }
    stock_audio = {run.asset_id for run in schedule.audio}
    replay_assets = {schedule.layers[unit[0]].layer.asset_id for unit in replays}
    inputs: dict[str, int] = {}
    for row in prepared.media:
        if row.asset_id in inputs:
            raise RenderGraphError()
        inputs[row.asset_id] = len(inputs)
        if row.origin == "runtime_image":
            args += [
                "-f",
                "rawvideo",
                "-pixel_format",
                "gbrpf32le",
                "-video_size",
                f"{row.width}x{row.height}",
                "-framerate",
                "24",
            ]
        else:
            args.extend(_VIDEO_INPUT_OPTIONS)
            if (
                row.asset_id in replay_assets
                and row.asset_id in stock_audio
                and row.asset_id not in stock_video
            ):
                args.append("-vn")
        args += ["-threads", "1", "-i", locate(row.path)]
    filters = [
        f"color=c=black:s={width}x{height}:r=24,format=gbrp,trim=end_frame={count},settb=1/24,setpts=N[base0]"
    ]
    video_inputs: dict[str, str] = {}
    for asset_id, index in inputs.items():
        runs = [
            run
            for number, run in enumerate(schedule.layers)
            if run.layer.asset_id == asset_id and number not in replay_member
        ]
        if runs:
            labels = [f"src{index}_{number}" for number in range(len(runs))]
            filters.append(
                f"[{index}:v:0]split={len(runs)}" + "".join(f"[{label}]" for label in labels)
            )
            video_inputs.update(
                (run.layer.clip_id, label) for run, label in zip(runs, labels, strict=True)
            )
    for unit, input_index in replays.items():
        layer = schedule.layers[unit[0]].layer
        if layer.asset_id is None:
            raise RenderGraphError()
        item = media[layer.asset_id]
        if item.timing is None or item.timing.frame_count is None:
            raise RenderGraphError()
        frame_count = item.timing.frame_count
        args += [
            *_VIDEO_INPUT_OPTIONS,
            "-threads",
            "1",
            "-an",
            "-stream_loop",
            str(len(unit) - 1),
            "-i",
            locate(item.path),
        ]
        prefix = f"replay{input_index}"
        boundary = 2 * frame_count
        route = f"(floor(n/{boundary})+1)*min(1,not(mod(n,2))+eq(mod(n,{boundary}),{boundary - 1}))"
        # CRITICAL: a shared split queues decoded frames for placements concat cannot read yet.
        # Route one finite replay per placement and send a boundary duplicate to close each
        # trim before the next placement needs its first frame. Never loop the stock audio input.
        #
        # CRITICAL: the other half of the same invariant. Live decode AND composition state
        # follow the concurrent work, never the count of sequential placements. Decoded frames
        # reach the placements through neither a shared split nor a per-placement copy of a
        # per-frame stage: with the copies, 30 sequential placements under the 1 GiB child
        # limit died with native exit -12 (S2b, 1,068,691,456 B peak commit, 30.68 MB per
        # placement). The shared stage, when the placements agree on it, is applied below,
        # in front of the router; see _unit_pixel_stage.
        stage = stages.get(input_index)
        filters.append(
            f"[{input_index}:v:0]"
            + (f"{stage}," if stage is not None else "")
            + "settb=1/48,setpts=2*N,fps=fps=48:start_time=0,"
            + f"select=outputs={len(unit)}:e='{route}'"
            + "".join(f"[{prefix}pass{number}]" for number in range(len(unit)))
        )
        for number, index in enumerate(unit):
            label = f"{prefix}source{number}"
            filters.append(
                f"[{prefix}pass{number}]trim=end_frame={frame_count},settb=1/24,setpts=N[{label}]"
            )
            video_inputs[schedule.layers[index].layer.clip_id] = label
    for index, run in enumerate(schedule.layers):
        layer = run.layer
        duration = run.end - run.start
        prefix = f"l{index}"
        # A placement of a staged unit has its pixel stage in front of the router already.
        staged = index in replay_member and replay_member[index][0] in stages
        if layer.text is not None:
            style = layer.text
            text = texts[layer.clip_id]
            native_w, native_h = width, height
            x = {"left": "0", "center": "(w-text_w)/2", "right": "w-text_w"}[style.align]
            if not text.lines:
                raise RenderGraphError()
            # CRITICAL: positive half-up must match Canvas Math.round. Python round's
            # ties-to-even changes legal half-pixel advances and shifts 32-line bands by 16px.
            line_height = (style.size_px * style.line_height_bp + 5000) // 10000
            backgrounds: list[str] = []
            glyphs: list[str] = []
            for line_number, (line_path, _) in enumerate(text.lines):
                if line_path is None:
                    continue
                base_draw = (
                    f"drawtext=fontfile={locate(text.font_path)}:textfile={line_path.name}"
                    f":expansion=none:reload=0:fontsize={style.size_px}"
                    ":text_align=L:tabsize=4:fix_bounds=0"
                )
                band_top = f"(h-{len(text.lines) * line_height})/2+{line_number * line_height}"
                y = f"{band_top}+({line_height}-font_a-font_d)/2"
                if style.background_rgba is not None:
                    # CRITICAL: a glyph's font-y box is not its line band. Anchor background
                    # calls separately and paint ALL boxes first; interleaving erases shadows.
                    backgrounds.append(
                        f"{base_draw}:fontcolor=black@0:x={x}:y={band_top}"
                        f":box=1:boxcolor={_rgba(style.background_rgba)}"
                        f":boxh={line_height}:boxborderw={style.background_padding_px or 0}"
                    )
                if style.shadow is not None:
                    shadow = style.shadow
                    # CRITICAL: built-in drawtext shadow skips legal (0,0). A separate glyph
                    # pass also keeps stroke silhouette/offsets in native pre-transform space.
                    shadow_draw = (
                        f"{base_draw}:fontcolor={_rgba(shadow.rgba)}"
                        f":x={x}+{shadow.offset_x_px}:y={y}+{shadow.offset_y_px}:y_align=font"
                    )
                    if style.stroke is not None:
                        shadow_draw += (
                            f":borderw={style.stroke.width_px}:bordercolor={_rgba(shadow.rgba)}"
                        )
                    glyphs.append(shadow_draw)
                fill_draw = (
                    f"{base_draw}:fontcolor={_rgba(style.fill_rgba)}:x={x}:y={y}:y_align=font"
                )
                if style.stroke is not None:
                    fill_draw += (
                        f":borderw={style.stroke.width_px}:bordercolor={_rgba(style.stroke.rgba)}"
                    )
                glyphs.append(fill_draw)
            decorated = (
                style.stroke is not None
                or style.shadow is not None
                or style.background_padding_px is not None
            )
            if decorated:
                passes = [*backgrounds, *glyphs]
                # CRITICAL: admitted drawtext blends colour alpha into alpha again. Compute
                # coverage independently or half-alpha backgrounds become quarter-alpha.
                mask_passes = [
                    re.sub(
                        r"(fontcolor|boxcolor|bordercolor)=[^:,@]+(@[^:,]+)?",
                        lambda match: match[1] + "=white" + (match[2] or ""),
                        draw,
                    )
                    for draw in passes
                ]
                filters.extend(
                    [
                        f"color=c=black:s={width}x{height}:r=24,format=rgba,trim=end_frame=1,split=2[{prefix}tc][{prefix}ta]",
                        f"[{prefix}tc]" + ",".join([*passes, "format=rgb24"]) + f"[{prefix}tcolor]",
                        f"[{prefix}ta]"
                        + ",".join([*mask_passes, "format=gray"])
                        + f"[{prefix}talpha]",
                    ]
                )
                # CRITICAL: mark the merged pixels premultiplied; this binary otherwise
                # bypasses unpremultiply and straight overlay darkens the colour a second time.
                source = (
                    f"[{prefix}tcolor][{prefix}talpha]alphamerge,"
                    "setparams=alpha_mode=premultiplied,format=gbrap,"
                    "unpremultiply=inplace=1,format=rgba"
                )
                # CRITICAL: a run's text is constant. Rasterize it once and cache ONE RGBA
                # frame; repeating 96 drawtext calls per frame exceeds the 600s CPU budget.
                # Hold before transforms/effects/fades so temporal operations still advance.
                source += ",loop=loop=-1:size=1:start=0"
            else:
                source = ",".join(
                    [
                        f"color=c=black@0:s={width}x{height}:r=24",
                        "format=rgba",
                        *backgrounds,
                        *glyphs,
                    ]
                )
            source += f",trim=end_frame={duration},settb=1/24,setpts=N"
        else:
            if layer.asset_id is None or layer.asset_id not in media:
                raise RenderGraphError()
            item = media[layer.asset_id]
            native_w, native_h = item.width, item.height
            source = f"[{video_inputs[layer.clip_id]}]"
            if item.origin == "runtime_image":
                # CRITICAL: the picture input holds one frame and ends. An endless input in front of
                # the split fills the queue of every placement that is shown later, and an ordinary
                # edit passes the tool job's memory ceiling: the loop belongs behind the split, one
                # for each placement, after the conversion to RGBA.
                source += (
                    "format=rgba,loop=loop=-1:size=1:start=0,"
                    f"trim=end_frame={duration},settb=1/24,setpts=N"
                )
            else:
                selected: list[tuple[int, int]] = []
                for offset, source_frame in enumerate(run.source_frames):
                    if source_frame is None:
                        raise RenderGraphError()
                    if not selected or selected[-1][0] != source_frame:
                        selected.append((source_frame, offset))
                # IMPORTANT: keep both sums balanced. FFmpeg's eval.c (MAX_DEPTH 100, since
                # ed5040e6f5) refuses a deeper expression with ENOMEM: n8.1.3 took 100 flat terms
                # and refused 101. A flat "+".join is the tempting simplification, and it breaks
                # every clip run over 100 distinct source frames. between() runs alone do not
                # bound it.
                selection = _balanced_sum([f"eq(n,{value})" for value, _ in selected])
                positions = _balanced_sum(
                    [f"eq(N,{number})*{offset}" for number, (_, offset) in enumerate(selected)]
                )
                # CRITICAL: these holds come from resolved source_frame values. fps alone
                # on source timestamps would invent a second VFR selection rule.
                #
                # GUARD (measured 2026-09-10, B-60): `tpad` stamps its clones from its own
                # frame count times one source-rate period, never from the pts `setpts` just
                # assigned. That coincides with the next output offset only when the selected
                # frames sit one source period apart -- a 24 fps source held once per frame, or
                # a 12 fps source held twice. For a source whose nominal rate is at least twice
                # the output rate (a 96 fps VFR file rounds the period to zero) the clones land
                # at or before the last selected frame, `fps` never receives a successor for it,
                # the layer ends two frames short, and the overlay below silently repeats the
                # previous source frame there. The second `setpts` therefore re-stamps every
                # clone (`N >= selected count`) to follow the last selected position by one
                # output frame each, so the tail hold never depends on the source's frame rate.
                # Do not fold it into the first `setpts` (the clones do not exist yet there) and
                # do not move `fps` ahead of `tpad` (fps drops a final frame with no successor).
                # CRITICAL: one clone supplies that successor. A time-based 150-second pad
                # creates thousands of unnecessary 1080p intermediate frames before `trim` and
                # can exhaust the renderer's 1 GiB child-memory budget on ordinary 10-second edits.
                hold = f"if(lt(N,{len(selected)}),PTS,{selected[-1][1]}+N-{len(selected)}+1)"
                source += (
                    f"select='{selection}',settb=1/24,setpts='{positions}',"
                    f"tpad=stop_mode=clone:stop=1,setpts='{hold}',"
                    f"fps=fps=24:start_time=0:round=down,"
                    f"trim=end_frame={duration},settb=1/24,setpts=N"
                )
                if not staged:
                    source += ",scale=in_color_matrix=bt709:in_range=tv:out_range=full,format=rgba"
        transform = layer.transform
        left, top, crop_w, crop_h, scaled_w, scaled_h = _placement_geometry(
            layer, native_w, native_h
        )
        if scaled_w * scaled_h * 32 > 1024 * 1024 * 1024:
            raise RenderGraphError("resource_limit")
        if not staged:
            source += (
                f",crop=w={crop_w}:h={crop_h}:x={left}:y={top},"
                f"scale=w={scaled_w}:h={scaled_h}:flags=bilinear,setsar=1"
            )
        if layer.wipe is not None:
            wipe = layer.wipe
            horizontal = wipe.kind in {"wipe_from_left_v1", "wipe_from_right_v1"}
            dimension = scaled_w if horizontal else scaled_h
            # CRITICAL: overlay n starts at one on the admitted renderer. Using n reveals
            # the first stripe a frame early; masking after rotate makes the edge screen-local.
            extent = (
                f"floor({dimension}*min(max(n-1,0),{wipe.duration_frames})/{wipe.duration_frames})"
            )
            x = {
                "wipe_from_left_v1": f"{extent}-{scaled_w}",
                "wipe_from_right_v1": f"{scaled_w}-{extent}",
            }.get(wipe.kind, "0")
            y = {
                "wipe_from_top_v1": f"{extent}-{scaled_h}",
                "wipe_from_bottom_v1": f"{scaled_h}-{extent}",
            }.get(wipe.kind, "0")
            filters += [
                source + f",format=rgba,split=2[{prefix}wrgb][{prefix}wa]",
                f"[{prefix}wa]alphaextract,format=gray[{prefix}walpha]",
                f"color=c=black:s={scaled_w}x{scaled_h}:r=24,format=rgb24,trim=end_frame={duration},settb=1/24,setpts=N[{prefix}wb]",
                f"color=c=white:s={scaled_w}x{scaled_h}:r=24,format=rgb24,trim=end_frame={duration},settb=1/24,setpts=N[{prefix}ww]",
                f"[{prefix}wb][{prefix}ww]overlay=x='{x}':y='{y}':eval=frame:format=rgb:shortest=1,format=gray[{prefix}wmask]",
                f"[{prefix}walpha][{prefix}wmask]blend=all_mode=multiply[{prefix}wm]",
            ]
            # Multiply the source alpha; replacing it would make transparent media opaque.
            # The clamped full mask preserves every tail frame from D onward.
            source = f"[{prefix}wrgb][{prefix}wm]alphamerge"
        angle = transform.rotation_mdeg * math.pi / 180000
        if transform.rotation_mdeg:
            source += (
                f",rotate=a={_decimal(angle)}:ow=rotw({_decimal(angle)}):"
                f"oh=roth({_decimal(angle)}):c=none"
            )
        if not staged:
            filters.append(source + f"[{prefix}r]")
            effect = layer.effect
            if effect.kind != "none":
                # CRITICAL: pin the alpha branch on both sides; allowing downstream color
                # negotiation here makes alphaextract ambiguous and aborts actual encoding.
                filters += [
                    f"[{prefix}r]split=2[{prefix}e][{prefix}a]",
                    f"[{prefix}a]format=rgba,alphaextract,format=gray[{prefix}am]",
                    (
                        f"[{prefix}e]scale=in_color_matrix=bt709:out_color_matrix=bt709:"
                        "in_range=full:out_range=full,format=yuv444p,"
                        f"eq=brightness={_decimal(effect.brightness_permille / 1000)}:"
                        f"contrast={_decimal(effect.contrast_permille / 1000)}:"
                        f"saturation={_decimal(effect.saturation_permille / 1000)},"
                        "scale=in_color_matrix=bt709:in_range=full:out_range=full,"
                        f"format=rgb24[{prefix}ec]"
                    ),
                    f"[{prefix}ec][{prefix}am]alphamerge[{prefix}fx]",
                ]
                current = prefix + "fx"
            else:
                current = prefix + "r"
            opacity = f"[{current}]colorchannelmixer=aa={_decimal(layer.opacity_bp / 10000)}"
            if run.dissolve_frames:
                opacity += f",fade=t=in:start_frame=0:nb_frames={run.dissolve_frames}:alpha=1"
            filters.append(opacity + f"[{prefix}o]")
        dx = scaled_w * (transform.anchor_x_bp / 10000 - 0.5)
        dy = scaled_h * (transform.anchor_y_bp / 10000 - 0.5)
        anchor_x = dx * math.cos(angle) - dy * math.sin(angle)
        anchor_y = dx * math.sin(angle) + dy * math.cos(angle)
        px = width / 2 + width * transform.position_x_bp / 10000 - anchor_x
        py = height / 2 + height * transform.position_y_bp / 10000 - anchor_y
        if layer.blend not in {"normal", "multiply", "screen"}:
            raise RenderGraphError()
        base_index = base_indexes[index]
        if index in replay_member:
            replay_input, pass_index = replay_member[index]
            clip = f"replay{replay_input}clip{pass_index}"
            identity = (
                (scaled_w, scaled_h) == (width, height)
                and transform.rotation_mdeg == 0
                and (px, py) == (width / 2, height / 2)
            )
            if staged:
                # The staged stage ends in rgba and its opacity, so the chain is the output.
                filters.append(source + (f"[{clip}]" if identity else f"[{prefix}o]"))
            elif identity:
                filters.append(f"[{prefix}o]format=rgba[{clip}]")
            if identity:
                continue
            filters.extend(
                [
                    _transparent_span(width, height, duration, f"{prefix}blank"),
                    f"[{prefix}blank][{prefix}o]overlay=x={_decimal(px)}-w/2:"
                    f"y={_decimal(py)}-h/2:format=rgb:alpha=straight:shortest=1,"
                    f"format=rgba[{clip}]",
                ]
            )
            continue
        if layer.blend == "normal":
            # CRITICAL: pad the transformed layer before it reaches the output canvas.
            # Building a 1080p color+mask pair for every normal clip holds duplicate full-size
            # branches and can exhaust the renderer's 1 GiB child budget on a 10-second edit.
            filters += [
                (
                    f"[{prefix}o]tpad=start={run.start}:stop={count - run.end}:color=black@0,"
                    f"trim=end_frame={count},settb=1/24,setpts=N[{prefix}timeline]"
                ),
                (
                    f"[base{base_index}][{prefix}timeline]overlay=x={_decimal(px)}-w/2:"
                    f"y={_decimal(py)}-h/2:format=rgb:alpha=straight:shortest=1,"
                    f"format=gbrp[base{base_index + 1}]"
                ),
            ]
            continue
        filters += [
            f"color=c=black@0:s={width}x{height}:r=24,format=rgba,trim=end_frame={duration},settb=1/24,setpts=N[{prefix}blank]",
            (
                f"[{prefix}blank][{prefix}o]overlay=x={_decimal(px)}-w/2:"
                f"y={_decimal(py)}-h/2:format=rgb:alpha=straight:shortest=1,format=rgba,"
                f"tpad=start={run.start}:stop={count - run.end}:color=black@0,"
                f"trim=end_frame={count},settb=1/24,setpts=N,"
                f"split=2[{prefix}rgb][{prefix}alpha]"
            ),
            f"[{prefix}rgb]format=gbrp[{prefix}color]",
            f"[{prefix}alpha]alphaextract,format=gbrp[{prefix}mask]",
        ]
        target = prefix + "color"
        base = f"base{base_index}"
        filters += [
            f"[{base}]split=2[{prefix}base][{prefix}mixbase]",
            f"[{target}][{prefix}mixbase]blend=all_mode={layer.blend}[{prefix}mixed]",
        ]
        base, target = prefix + "base", prefix + "mixed"
        filters.append(f"[{base}][{target}][{prefix}mask]maskedmerge[base{base_index + 1}]")
    for unit, input_index in replays.items():
        prefix = f"replay{input_index}"
        position = 0
        segments: list[str] = []
        for number, index in enumerate(unit):
            run = schedule.layers[index]
            if position < run.start:
                gap = f"{prefix}gap{number}"
                filters.append(_transparent_span(width, height, run.start - position, gap))
                segments.append(gap)
            segments.append(f"{prefix}clip{number}")
            position = run.end
        if position < count:
            gap = f"{prefix}tail"
            filters.append(_transparent_span(width, height, count - position, gap))
            segments.append(gap)
        base_index = base_indexes[unit[0]]
        filters.extend(
            [
                "".join(f"[{label}]" for label in segments)
                + f"concat=n={len(segments)}:v=1:a=0,settb=1/24,setpts=N[{prefix}track]",
                f"[base{base_index}][{prefix}track]overlay=x=0:y=0:"
                f"format=rgb:alpha=straight:shortest=1,format=gbrp[base{base_index + 1}]",
            ]
        )
    audio_labels: list[str] = []
    clip_audio: dict[str | None, PlanClipAudio] = {
        entry.clip_id: entry for entry in plan.clip_audio
    }
    if len(clip_audio) != len(plan.clip_audio):
        raise RenderGraphError()
    if schedule.emits_audio_stream:
        # CRITICAL: read the source audio once per group of abutting identical windows, not
        # once per run. Every per-run chain keeps its own decoder branch of `[N:a:0]` alive for
        # the whole encode (about 1.7 MB per placement, measured as the audio share of S2b's
        # 30.68 MB slope), and S2b died with native exit -12 at 1,068,691,456 B peak commit.
        # The repeat is `aloop` over the already decoded, trimmed window, never a replayed
        # audio input: the D-b probe looped the container input (`-stream_loop`) and the PCM
        # differed byte for byte at the same length (the cause was not localised, and a
        # decoder carrying state across the join is the likely one), while `aloop` over the
        # decoded window was bit-exact for 2, 3 and 5 passes in Step 0 (STEP0_EXACT).
        # Do not loop the input, and do not widen a group past identical, abutting windows of
        # a clip without audio adjustments: the group of one stays the chain it always was.
        for index, group in enumerate(_audio_groups(schedule.audio, clip_audio)):
            run_audio = group[0]
            samples = run_audio.end - run_audio.start
            if run_audio.asset_id is None:
                audio_filter = (
                    f"anullsrc=r=48000:cl=mono,atrim=end_sample={samples},asetpts=N/SR/TB"
                )
            else:
                input_index = inputs[run_audio.asset_id]
                audio_filter = (
                    f"[{input_index}:a:0]aresample=48000,aformat=channel_layouts=mono,"
                    f"atrim=start_sample={run_audio.source_start}:"
                    f"end_sample={run_audio.source_start + samples},asetpts=N/SR/TB"
                )
                # The counted end can pass the sound's last sample by under one tick: pad
                # that millisecond, or the run comes out short and the receipt refuses.
                timing = media[run_audio.asset_id].timing
                if (
                    timing is not None
                    and timing.sample_count is not None
                    and run_audio.source_start + samples > timing.sample_count
                ):
                    audio_filter += f",apad=whole_len={samples}"
                # A run of a clip without adjustments keeps the chain it had before they
                # existed, byte for byte.
                entry = clip_audio.get(run_audio.clip_id)
                if entry is not None:
                    audio_filter += _clip_audio_filters(entry, run_audio)
                if len(group) > 1:
                    audio_filter += f",aloop=loop={len(group) - 1}:size={samples},asetpts=N/SR/TB"
            audio_labels.append(f"audio{index}")
            filters.append(audio_filter + f"[audio{index}]")
        filters.append(
            "".join(f"[{label}]" for label in audio_labels)
            + f"concat=n={len(audio_labels)}:v=0:a=1,"
            f"atrim=end_sample={count * 2000},asetpts=N/SR/TB[final_a]"
        )
    filters.append(
        f"[base{len(units)}]scale=in_range=full:out_range=tv:out_color_matrix=bt709:flags=accurate_rnd+bitexact,format=yuv420p,setsar=1,settb=1/24,setpts=N[final_v]"
    )
    args += ["-map", "[final_v]"]
    args += (
        ["-map", "[final_a]", "-c:a", "aac", "-ar", "48000", "-ac", "1"]
        if schedule.emits_audio_stream
        else ["-an"]
    )
    # IMPORTANT: keep export quality explicit; implicit libx264 quality can push flat
    # composite colors outside the preview/final tolerance even away from an edge.
    args += [
        "-frames:v",
        str(count),
        "-c:v",
        "libx264",
        "-crf",
        "18",
        "-threads:v",
        "2",
        "-bf",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-x264-params",
        "colorprim=bt709:transfer=bt709:colormatrix=bt709",
        "-video_track_timescale",
        "24",
        "-movie_timescale",
        "48000",
        "-map_metadata",
        "-1",
        "-f",
        "mp4",
        "output.mp4",
    ]
    graph = ";\n".join(filters)
    if len(graph.encode("utf-8")) > 16 * 1024 * 1024:
        raise RenderGraphError("resource_limit")
    return RenderGraphProgram(tuple(args), graph)
