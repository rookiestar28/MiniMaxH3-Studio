"""Closed graph lowering; actual codec qualification lives in the explicit native lane."""

from __future__ import annotations

import copy
import importlib
import re
import struct
import time
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from test_m25_authoring_render_executor import process_control, stores
from test_m25_authoring_render_jobs import _plan, long_plan
from test_m25_render_job_leases import image_bound as image_bound

from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.composition_contract import Transition


@pytest.mark.parametrize(
    "kind,duration",
    [
        ("wipe_unknown_v1", 4),
        ("wipe_from_left_v1", 0),
        ("wipe_from_left_v1", 5),
        ("wipe_from_left_v1", True),
    ],
)
def test_schedule_refuses_wipe_metadata_that_disagrees_with_the_resolved_window(
    kind: str, duration: int
) -> None:
    plan = _plan()
    chunks = []
    for chunk in plan.resolved_operations:
        frames = tuple(
            replace(
                frame,
                layers=tuple(
                    replace(
                        layer,
                        wipe=Transition(kind, duration),
                        operation_ids=tuple(
                            "WipeV1" if value == "CrossDissolveV1" else value
                            for value in layer.operation_ids
                        ),
                    )
                    if layer.clip_id == "clip-video-overlay"
                    else layer
                    for layer in frame.layers
                ),
            )
            for frame in chunk.frames
        )
        changed = replace(chunk, frames=frames)
        chunks.append(
            replace(
                changed, chunk_fingerprint=canonical_fingerprint(changed.fingerprint_material())
            )
        )
    with pytest.raises(graphs().RenderGraphError, match="plan_mismatch"):
        graphs().compile_render_schedule(replace(plan, resolved_operations=tuple(chunks)))


def graphs() -> Any:
    return importlib.import_module("comfyui_h3_context.adapters.authoring_render_graph")


def test_schedule_preserves_every_resolved_source_and_stack_position() -> None:
    plan = _plan()
    schedule = graphs().compile_render_schedule(plan)
    assert schedule.frame_count == plan.output_profile.duration_frames
    for chunk in plan.resolved_operations:
        for frame in chunk.frames:
            active = [row for row in schedule.layers if row.start <= frame.frame < row.end]
            assert [row.layer.clip_id for row in active] == [
                layer.clip_id for layer in frame.layers
            ]
            for row, layer in zip(active, frame.layers, strict=True):
                offset = frame.frame - row.start
                assert row.source_frames[offset] == layer.source_frame
                assert row.source_pts[offset] == layer.source_pts


def test_schedule_preserves_complete_extent_without_flat_canonical_arrays() -> None:
    schedule = graphs().compile_render_schedule(long_plan(continuous_image=True))
    assert schedule.frame_count == 3600
    assert max(row.end for row in schedule.layers) == 3600


@pytest.mark.parametrize("fault", ["missing_frame", "repeated_frame", "altered_chunk"])
def test_schedule_refuses_incomplete_or_forged_frame_program(fault: str) -> None:
    plan = _plan()
    chunk = plan.resolved_operations[0]
    frames = chunk.frames
    if fault == "missing_frame":
        frames = frames[1:]
    elif fault == "repeated_frame":
        frames = (frames[0], frames[0], *frames[2:])
    else:
        chunk = replace(chunk, chunk_fingerprint="sha256:" + "0" * 64)
    changed = replace(plan, resolved_operations=(replace(chunk, frames=frames),))
    with pytest.raises(graphs().RenderGraphError, match="plan_mismatch"):
        graphs().compile_render_schedule(changed)


def test_audio_schedule_expands_back_to_exact_owned_spans_and_silence() -> None:
    plan = long_plan()
    schedule = graphs().compile_render_schedule(plan)
    assert schedule.emits_audio_stream is plan.emits_audio_stream
    for chunk in plan.resolved_operations:
        for frame in chunk.frames:
            run = next(row for row in schedule.audio if row.start <= frame.frame * 2000 < row.end)
            if frame.audio_span is None:
                assert run.asset_id is None
            else:
                span = frame.audio_span
                assert (run.asset_id, run.clip_id) == (span.asset_id, span.clip_id)
                assert (
                    run.source_start + span.output_start_sample - run.start
                    == span.source_start_sample
                )


def test_video_layer_tail_hold_follows_the_last_selected_position_not_the_source_rate(
    tmp_path: Path,
) -> None:
    """The clones that hold a layer's last source frame are stamped to follow its position.

    `tpad` stamps its clones from its own frame count times one source period, which coincides
    with the next output offset only for a source held exactly one period per frame; a source
    whose nominal rate is at least twice the output rate rounded the period to zero, the layer
    ended two frames short, and the layer below repeated the previous frame there ( B-60,
    found by the corpus's `timing.vfr_unequal_intervals` row). The graph re-stamps every clone
    after the last selected frame's position, one output frame apart.
    """

    from test_m25_render_job_leases import acquire, video_bound

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    (tmp_path / "source").mkdir()
    _, receipt, bound = video_bound(tmp_path / "source")
    sources = acquire(bound)
    (tmp_path / "store").mkdir()
    store = stores().RenderOutputStore(tmp_path / "store")
    try:
        stage = store.begin("render-" + "a" * 32, "sha256:" + "a" * 64)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=process_control()
        )
        schedule = graphs().compile_render_schedule(bound.plan)
        graph = graphs().build_render_graph(plan=bound.plan, prepared=prepared).filter_graph
        video_runs = [
            run
            for run in schedule.layers
            if run.layer.asset_id is not None and any(f is not None for f in run.source_frames)
        ]
        assert video_runs, "the bound plan carries no video layer to hold"
        for run in video_runs:
            selected: list[tuple[int, int]] = []
            for offset, source_frame in enumerate(run.source_frames):
                if not selected or selected[-1][0] != source_frame:
                    selected.append((int(source_frame), offset))
            hold = f"if(lt(N,{len(selected)}),PTS,{selected[-1][1]}+N-{len(selected)}+1)"
            assert f"tpad=stop_mode=clone:stop=1,setpts='{hold}',fps=fps=24" in graph, (
                run.layer.clip_id
            )
    finally:
        sources.release()
        receipt.release()
        store.close()


def _read_sum(expression: str) -> tuple[list[str], int, int, list[int]]:
    """Read a sum the way FFmpeg does, where ``+`` takes its left side first.

    Returns the terms in order, the depth of the addition tree, the number of operands at the top
    level and the number of operands inside each parenthesized group.
    """
    groups: list[int] = []
    position = 0

    def operand() -> tuple[list[str], int]:
        nonlocal position
        if expression[position] == "(":
            position += 1
            terms, depth, count = chain()
            assert expression[position] == ")"
            position += 1
            groups.append(count)
            return terms, depth
        start, level = position, 0
        while position < len(expression) and not (level == 0 and expression[position] in "+)"):
            level += {"(": 1, ")": -1}.get(expression[position], 0)
            position += 1
        return [expression[start:position]], 0

    def chain() -> tuple[list[str], int, int]:
        nonlocal position
        terms, depth = operand()
        count = 1
        while position < len(expression) and expression[position] == "+":
            position += 1
            more, other = operand()
            terms, depth, count = terms + more, max(depth, other) + 1, count + 1
        return terms, depth, count

    terms, depth, top = chain()
    assert position == len(expression)
    return terms, depth, top, groups


@pytest.mark.parametrize("count", [1, 2, 100, 101, 720, 1000])
def test_frame_terms_are_added_as_a_balanced_tree_of_pairs(count: int) -> None:
    # The two term shapes of the video layer: the frame selection and the output positions.
    for terms in (
        [f"eq(n,{index})" for index in range(count)],
        [f"eq(N,{index})*{index * 2}" for index in range(count)],
    ):
        read, depth, top, groups = _read_sum(graphs()._balanced_sum(terms))
        assert read == terms
        assert depth <= 32
        assert top == 1 and groups == [2] * (count - 1)


def test_a_flat_join_of_101_terms_fails_the_depth_bound() -> None:
    # Control: the measure above can tell the refused shape from the bounded one.
    terms = [f"eq(n,{index})" for index in range(101)]
    read, depth, top, groups = _read_sum("+".join(terms))
    assert read == terms
    assert depth == 100 and depth > 32
    assert top == 101 and groups == []


def test_the_video_layer_selects_and_places_its_frames_with_bounded_sums(tmp_path: Path) -> None:
    from test_m25_render_job_leases import acquire, video_bound

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    (tmp_path / "source").mkdir()
    _, receipt, bound = video_bound(tmp_path / "source")
    sources = acquire(bound)
    (tmp_path / "store").mkdir()
    store = stores().RenderOutputStore(tmp_path / "store")
    try:
        stage = store.begin("render-" + "c" * 32, "sha256:" + "c" * 64)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=process_control()
        )
        schedule = graphs().compile_render_schedule(bound.plan)
        graph = graphs().build_render_graph(plan=bound.plan, prepared=prepared).filter_graph
        video_runs = [
            run
            for run in schedule.layers
            if run.layer.asset_id is not None and any(f is not None for f in run.source_frames)
        ]
        emitted = re.findall(r"select='([^']+)',settb=1/24,setpts='([^']+)',tpad=", graph)
        assert video_runs and len(emitted) == len(video_runs)
        for run, (selection, positions) in zip(video_runs, emitted, strict=True):
            selected: list[tuple[int, int]] = []
            for offset, source_frame in enumerate(run.source_frames):
                if not selected or selected[-1][0] != source_frame:
                    selected.append((int(source_frame), offset))
            # A single term has no sum to shape, so it would not tell the two forms apart.
            assert len(selected) > 2
            for expression, terms in (
                (selection, [f"eq(n,{value})" for value, _ in selected]),
                (positions, [f"eq(N,{number})*{at}" for number, (_, at) in enumerate(selected)]),
            ):
                read, depth, top, groups = _read_sum(expression)
                assert read == terms
                assert depth <= 32
                assert top == 1 and groups == [2] * (len(terms) - 1)
    finally:
        sources.release()
        receipt.release()
        store.close()


def test_normal_layers_do_not_expand_into_full_canvas_color_and_mask_streams(
    tmp_path: Path,
) -> None:
    from test_m25_render_job_leases import acquire, video_bound

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    source_root = tmp_path / "source"
    source_root.mkdir()
    _path, receipt, bound = video_bound(source_root)
    sources = acquire(bound)
    store = stores().RenderOutputStore(tmp_path)
    try:
        stage = store.begin("render-" + "b" * 32, "sha256:" + "b" * 64)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=process_control()
        )
        schedule = graphs().compile_render_schedule(bound.plan)
        graph = graphs().build_render_graph(plan=bound.plan, prepared=prepared).filter_graph
        normal_runs = [row for row in schedule.layers if row.layer.blend == "normal"]
        assert normal_runs, "the bound plan carries no normal-blend layer"
        for index, run in enumerate(schedule.layers):
            if run.layer.blend != "normal":
                continue
            assert f"[base{index}][l{index}timeline]overlay=" in graph
            assert f"[l{index}blank]" not in graph
            assert f"[l{index}alpha]" not in graph
            assert f"[base{index}][l{index}color][l{index}mask]maskedmerge" not in graph
    finally:
        sources.release()
        receipt.release()
        store.close()


def test_image_graph_is_closed_and_carries_only_private_generated_basenames(
    tmp_path: Path, image_bound: Any
) -> None:
    from test_m25_render_job_leases import acquire

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    bound = image_bound[5]
    sources = acquire(bound)
    store = stores().RenderOutputStore(tmp_path)
    try:
        stage = store.begin("render-" + "a" * 32, "sha256:" + "a" * 64)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=process_control()
        )
        program = graphs().build_render_graph(plan=bound.plan, prepared=prepared)
        assert program.arguments[-1] == "output.mp4"
        assert str(tmp_path) not in repr(program)
        assert str(tmp_path) not in " ".join(program.arguments)
        assert prepared.media[0].path.name in program.arguments
        assert program.filter_graph.endswith("[final_v]")
        assert "-an" in program.arguments
    finally:
        sources.release()
        store.close()


@pytest.mark.parametrize(
    ("dissolve", "overlay"),
    [(False, True), (False, False), (True, True)],
    ids=["gap-vfr-stack-audio", "gap-vfr-audio-only-decode", "dissolve"],
)
def test_reused_video_preserves_resolved_joins_and_audio_ownership(
    tmp_path: Path, dissolve: bool, overlay: bool
) -> None:
    from test_m25_render_job_leases import acquire, video_bound

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    seen_pts = [0, 256, 384, 1536, 2048]
    second_start = 4 if dissolve else 6

    def edit(wire: dict[str, Any]) -> None:
        asset = wire["assets"][0]
        for index, point in enumerate(seen_pts[:-1]):
            asset["landmarks"][index].update(
                pts=point, dts=point, duration_ticks=seen_pts[index + 1] - point
            )
        wire["output"]["duration_frames"] = second_start + 4
        left = dict(wire["clips"][0], clip_id="clip-z-first", duration_frames=4)
        right = dict(left, clip_id="clip-a-second", start_frame=second_start)
        wire["tracks"].append(
            dict(wire["tracks"][0], track_id="track-upper", kind="video_overlay", order=1)
        )
        if dissolve:
            left["duration_frames"] = 6
            right.update(
                track_id="track-upper",
                transition={"kind": "cross_dissolve_v1", "duration_frames": 2},
            )
        else:
            right.update(
                opacity_bp=4700,
                transform=dict(right["transform"], position_x_bp=-1500),
            )
        wire["clips"] = [left, right]
        if not dissolve and overlay:
            wire["clips"].append(
                dict(
                    left,
                    clip_id="clip-0-upper",
                    track_id="track-upper",
                    start_frame=2,
                    duration_frames=6,
                    transform=dict(left["transform"], position_x_bp=1500),
                    opacity_bp=4700,
                )
            )

    source_root = tmp_path / "source"
    source_root.mkdir()
    _, receipt, bound = video_bound(source_root, edit_snapshot=edit)
    sources = acquire(bound)
    store = stores().RenderOutputStore(tmp_path)
    try:
        stage = store.begin("render-" + "c" * 32, bound.plan.idempotency_fingerprint)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=process_control()
        )
        schedule = graphs().compile_render_schedule(bound.plan)
        program = graphs().build_render_graph(plan=bound.plan, prepared=prepared)
        first, second = (
            next(row for row in schedule.layers if row.layer.clip_id == key)
            for key in ("clip-z-first", "clip-a-second")
        )
        assert (first.start, first.end, second.start, second.end) == (
            0,
            6 if dissolve else 4,
            second_start,
            second_start + 4,
        )
        assert first.source_frames[:4] == second.source_frames == (0, 2, 2, 3)
        assert first.source_pts[:4] == second.source_pts == (0, 384, 384, 1536)
        assert schedule.emits_audio_stream
        if dissolve:
            assert schedule.layers.index(first) < schedule.layers.index(second)
            assert second.dissolve_frames == 2
            assert "fade=t=in:start_frame=0:nb_frames=2:alpha=1" in program.filter_graph
            expected_audio = [(0, 12000, "clip-z-first", 0), (12000, 16000, None, 0)]
        else:
            expected_audio = [
                (0, 8000, "clip-z-first", 0),
                (8000, 12000, None, 0),
                (12000, 20000, "clip-a-second", 0),
            ]
            graph = program.filter_graph
            assert "[1:v:0]settb=1/48,setpts=2*N,fps=fps=48:start_time=0,select=outputs=2" in graph
            if overlay:
                upper = next(row for row in schedule.layers if row.layer.track_id == "track-upper")
                assert schedule.layers.index(upper) > max(
                    schedule.layers.index(first), schedule.layers.index(second)
                )
                assert upper.layer.opacity_bp == 4700
                assert upper.layer.transform.position_x_bp == 1500
                assert "[0:v:0]split=1" in graph
                assert f"[base1][l{schedule.layers.index(upper)}timeline]overlay=" in graph
                assert "-vn" not in program.arguments
            else:
                assert "[0:v:0]" not in graph
                assert "-vn" in program.arguments[: program.arguments.index("-i")]
            assert "[replay1clip0][replay1gap1][replay1clip1]concat=n=3:v=1:a=0" in graph
            assert "trim=end_frame=2,settb=1/24,setpts=N[replay1gap1]" in graph
            assert "[base0][replay1track]overlay=" in graph
            assert "overlay=x=112-w/2:y=90-h/2:format=rgb:alpha=straight" in graph
            replay_input = program.arguments.index("-stream_loop")
            assert program.arguments[replay_input - 1 : replay_input + 4] == (
                "-an",
                "-stream_loop",
                "1",
                "-i",
                prepared.media[0].path.name,
            )
            stock = graphs().build_render_graph(
                plan=bound.plan,
                prepared=replace(prepared, media=(replace(prepared.media[0], timing=None),)),
            )
            assert "[0:a:0]aresample=" in graph
            assert (
                graph[graph.index("[0:a:0]") : graph.index("[final_a]")]
                == (
                    stock.filter_graph[
                        stock.filter_graph.index("[0:a:0]") : stock.filter_graph.index("[final_a]")
                    ]
                )
            )
        assert [
            (row.start, row.end, row.clip_id, row.source_start) for row in schedule.audio
        ] == expected_audio
    finally:
        sources.release()
        receipt.release()
        store.close()


# ---- : composition state follows the concurrent work, not the placement count ----------

_LEADING_PADS = re.compile(r"^(?:\[[^\[\]]+\])+")
_TRAILING_PADS = re.compile(r"(?:\[[^\[\]]+\])+$")
_STREAM_PAD = re.compile(r"\d+:[va]:\d+")


def _chain_parts(chain: str) -> tuple[list[str], str, list[str]]:
    lead = _LEADING_PADS.match(chain)
    trail = _TRAILING_PADS.search(chain)
    start = len(lead[0]) if lead else 0
    end = trail.start() if trail else len(chain)
    return (
        re.findall(r"\[([^\[\]]+)\]", lead[0]) if lead else [],
        chain[start:end],
        re.findall(r"\[([^\[\]]+)\]", trail[0]) if trail else [],
    )


def _filter_names(body: str) -> list[str]:
    parts: list[str] = []
    current = ""
    quoted = False
    for char in body:
        if char == "'":
            quoted = not quoted
        if char == "," and not quoted:
            parts.append(current)
            current = ""
        else:
            current += char
    parts.append(current)
    return [part.split("=", 1)[0] for part in parts]


def _instances(graph: str) -> Counter[str]:
    names: Counter[str] = Counter()
    for chain in graph.split(";\n"):
        names.update(_filter_names(_chain_parts(chain)[1]))
    return names


def _assert_pads_closed(graph: str) -> None:
    made: Counter[str] = Counter()
    used: Counter[str] = Counter()
    for chain in graph.split(";\n"):
        ins, _, outs = _chain_parts(chain)
        used.update(pad for pad in ins if _STREAM_PAD.fullmatch(pad) is None)
        made.update(outs)
    assert all(count == 1 for count in made.values()), [p for p, c in made.items() if c != 1]
    assert all(count == 1 for count in used.values()), [p for p, c in used.items() if c != 1]
    assert set(used) == set(made) - {"final_v", "final_a"}


def _sequential(
    count: int, *, gap: int = 0, tweak: Callable[[int, dict[str, Any]], None] | None = None
) -> Callable[[dict[str, Any]], None]:
    """`count` sequential placements of one source, 48 frames each, `gap` frames apart."""

    def edit(wire: dict[str, Any]) -> None:
        template = wire["clips"][0]
        wire["output"]["duration_frames"] = count * (48 + gap)
        wire["clips"] = []
        for number in range(count):
            clip = copy.deepcopy(template)
            clip.update(
                clip_id=f"seq-{number:02}",
                start_frame=number * (48 + gap),
                duration_frames=48,
                source_start_frame=0,
            )
            if tweak is not None:
                tweak(number, clip)
            wire["clips"].append(clip)

    return edit


@contextmanager
def _built_graph(
    tmp_path: Path, name: str, edit: Callable[[dict[str, Any]], None]
) -> Iterator[str]:
    from test_m25_render_job_leases import acquire, video_bound

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    root = tmp_path / name
    (root / "source").mkdir(parents=True)
    _, receipt, bound = video_bound(root / "source", edit_snapshot=edit)
    sources = acquire(bound)
    store = stores().RenderOutputStore(root)
    try:
        stage = store.begin("render-" + "d" * 32, bound.plan.idempotency_fingerprint)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=process_control()
        )
        graph = graphs().build_render_graph(plan=bound.plan, prepared=prepared).filter_graph
        _assert_pads_closed(graph)
        yield graph
    finally:
        sources.release()
        receipt.release()
        store.close()


PLACEMENT_PROGRAM = [
    "select",
    "settb",
    "setpts",
    "tpad",
    "setpts",
    "fps",
    "trim",
    "settb",
    "setpts",
]


@pytest.mark.parametrize("count", [2, 5, 12, 30])
def test_sequential_placements_share_one_pixel_stage_whatever_their_count(
    tmp_path: Path, count: int
) -> None:
    """Composition state follows the concurrent work, never the count of sequential placements.

    The per-placement copies of the pixel stage were what S2b ran out of memory on (native
    exit -12, 30 placements, 1 GiB child limit). The stage is one set of filters, in front of
    the router, and a placement keeps only its frame program.
    """

    with _built_graph(tmp_path, "g", _sequential(count)) as graph:
        names = _instances(graph)
        assert (names["crop"], names["colorchannelmixer"], names["scale"]) == (1, 1, 3)
        assert names["select"] == count + 1 and names["tpad"] == count
        assert sum(names.values()) == 35 + 12 * count
        chains = graph.split(";\n")
        router = next(chain for chain in chains if chain.startswith("[1:v:0]"))
        assert router.startswith(
            "[1:v:0]scale=in_color_matrix=bt709:in_range=tv:out_range=full,format=rgba,crop="
        )
        assert router.endswith(
            ",colorchannelmixer=aa=1,format=rgba,settb=1/48,setpts=2*N,fps=fps=48:start_time=0,"
            f"select=outputs={count}:e='"
            + router.split("select=outputs=", 1)[1].split(":e='", 1)[1]
        )
        placements = [chain for chain in chains if chain.startswith("[replay1source")]
        assert len(placements) == count
        for chain in placements:
            assert _filter_names(_chain_parts(chain)[1]) == PLACEMENT_PROGRAM
        # Every placement lands on the full canvas: the chain itself is the clip.
        assert all(f"[replay1clip{number}]" in graph for number in range(count))


def test_thirty_placements_have_395_filter_instances_and_one_audio_read(tmp_path: Path) -> None:
    with _built_graph(tmp_path, "g", _sequential(30)) as graph:
        assert sum(_instances(graph).values()) == 395
        assert graph.count("[0:a:0]") == 1 and graph.count("aloop=") == 1


@pytest.mark.parametrize("difference", ["opacity", "crop", "scale", "rotation", "effect"])
def test_unit_whose_placements_differ_keeps_a_pixel_stage_per_placement(
    tmp_path: Path, difference: str
) -> None:
    def tweak(number: int, clip: dict[str, Any]) -> None:
        if number != 1:
            return
        if difference == "opacity":
            clip["opacity_bp"] = 4700
        elif difference == "crop":
            clip["crop"] = dict(clip["crop"], left_bp=1000)
        elif difference == "scale":
            clip["transform"] = dict(clip["transform"], scale_x_bp=9000)
        elif difference == "rotation":
            clip["transform"] = dict(clip["transform"], rotation_mdeg=15000)
        else:
            clip["effect"] = dict(clip["effect"], kind="color_adjust_v1", brightness_permille=100)

    with _built_graph(tmp_path, "g", _sequential(3, tweak=tweak)) as graph:
        names = _instances(graph)
        assert (names["crop"], names["colorchannelmixer"]) == (3, 3)
        assert "[1:v:0]settb=1/48,setpts=2*N,fps=fps=48:start_time=0,select=outputs=3:e='" in graph
        for number in range(3):
            assert f"[replay1source{number}]select=" in graph
            assert re.search(rf"\[l{number}(?:r|fx)\]colorchannelmixer=aa=", graph)


def test_unit_that_differs_only_in_position_still_shares_one_pixel_stage(tmp_path: Path) -> None:
    def tweak(number: int, clip: dict[str, Any]) -> None:
        if number % 2:
            clip["transform"] = dict(clip["transform"], position_x_bp=-1500)

    with _built_graph(tmp_path, "g", _sequential(4, tweak=tweak)) as graph:
        names = _instances(graph)
        assert (names["crop"], names["colorchannelmixer"], names["scale"]) == (1, 1, 3)
        chains = graph.split(";\n")
        for number in range(4):
            source = next(c for c in chains if c.startswith(f"[replay1source{number}]"))
            assert _filter_names(_chain_parts(source)[1]) == PLACEMENT_PROGRAM
            if number % 2:
                assert source.endswith(f"[l{number}o]")
                assert f"[l{number}blank][l{number}o]overlay=" in graph
                assert f"[replay1clip{number}]" in graph
            else:
                assert source.endswith(f"[replay1clip{number}]")
                assert f"[l{number}o]" not in graph


def test_single_placement_and_gapped_audio_keep_the_chains_they_always_had(
    tmp_path: Path,
) -> None:
    chain = (
        "[0:a:0]aresample=48000,aformat=channel_layouts=mono,"
        "atrim=start_sample=0:end_sample=96000,asetpts=N/SR/TB[audio0]"
    )
    with _built_graph(tmp_path, "single", _sequential(1)) as graph:
        assert chain in graph and "aloop" not in graph and "replay" not in graph
        assert "[l0r]colorchannelmixer=aa=1[l0o]" in graph
    # Sequential placements one frame apart: the pixel stage is shared, but the audio runs are
    # separated by silence, so each keeps its own chain (the recorded residual).
    with _built_graph(tmp_path, "gap", _sequential(4, gap=1)) as graph:
        assert graph.count("[0:a:0]") == 4 and "aloop" not in graph
        assert graph.count("anullsrc=") == 4
        assert _instances(graph)["crop"] == 1


def test_abutting_equal_audio_windows_are_one_chain_with_one_aloop(tmp_path: Path) -> None:
    with _built_graph(tmp_path, "g", _sequential(5)) as graph:
        assert graph.count("[0:a:0]") == 1
        assert (
            "[0:a:0]aresample=48000,aformat=channel_layouts=mono,"
            "atrim=start_sample=0:end_sample=96000,asetpts=N/SR/TB,"
            "aloop=loop=4:size=96000,asetpts=N/SR/TB[audio0]"
        ) in graph
        assert "[audio0]concat=n=1:v=0:a=1," in graph


def test_abutting_audio_windows_of_different_source_ranges_are_not_fused(
    tmp_path: Path,
) -> None:
    def edit(wire: dict[str, Any]) -> None:
        template = wire["clips"][0]
        wire["output"]["duration_frames"] = 48
        wire["clips"] = [
            dict(
                copy.deepcopy(template),
                clip_id=f"half-{number}",
                start_frame=number * 24,
                duration_frames=24,
                source_start_frame=number * 24,
            )
            for number in range(2)
        ]

    with _built_graph(tmp_path, "g", edit) as graph:
        assert graph.count("[0:a:0]") == 2 and "aloop" not in graph
        assert "[audio0][audio1]concat=n=2:v=0:a=1," in graph


def test_audio_groups_fuse_only_identical_abutting_runs_of_unadjusted_clips() -> None:
    module = graphs()
    run = module.RenderAudioRun

    def groups(runs: Any, adjusted: Any = ()) -> list[int]:
        return [len(g) for g in module._audio_groups(tuple(runs), dict.fromkeys(adjusted))]

    same = [run(i * 96000, (i + 1) * 96000, "a", f"c{i}", 0) for i in range(3)]
    assert groups(same) == [3]
    assert groups(same, adjusted=["c1"]) == [1, 1, 1]
    assert groups(same, adjusted=["c2"]) == [2, 1]
    gap = [same[0], run(96000, 100000, None, None, 0), run(100000, 196000, "a", "c3", 0)]
    assert groups(gap) == [1, 1, 1]
    assert groups([same[0], run(96000, 192000, "a", "c1", 96000)]) == [1, 1]
    assert groups([same[0], run(96000, 192000, "b", "c1", 0)]) == [1, 1]
    assert groups([same[0], run(100000, 196000, "a", "c1", 0)]) == [1, 1]
    # A window too long to buffer is not fused, whatever its neighbours are.
    long = module._AUDIO_LOOP_MAX_SAMPLES + 1
    assert groups([run(0, long, "a", "c0", 0), run(long, 2 * long, "a", "c1", 0)]) == [1, 1]


# The ten tokens every ffmpeg input carries before its own options (container and protocol
# hardening).
INPUT_HARDENING = [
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
]


@pytest.mark.parametrize("count", [2, 30])
def test_every_input_keeps_the_stock_hardening_and_no_guard_argument_moves(
    tmp_path: Path, count: int
) -> None:
    """The repair opens one more input of the same staged file; nothing else in the command moves.

    The shared pixel stage and the replay input must not become a way around a guard: the replay
    input carries the same container and protocol hardening as the stock input, names the one staged
    file the stock command already names, and every argument outside the input list (the allocation
    limit, the thread caps, the output options) equals the stock command for the same plan.
    """

    from test_m25_render_job_leases import acquire, video_bound

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    root = tmp_path / "args"
    (root / "source").mkdir(parents=True)
    _, receipt, bound = video_bound(root / "source", edit_snapshot=_sequential(count))
    sources = acquire(bound)
    store = stores().RenderOutputStore(root)
    try:
        stage = store.begin("render-" + "e" * 32, bound.plan.idempotency_fingerprint)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=process_control()
        )
        program = graphs().build_render_graph(plan=bound.plan, prepared=prepared)
        stock = graphs().build_render_graph(
            plan=bound.plan,
            prepared=replace(
                prepared, media=tuple(replace(row, timing=None) for row in prepared.media)
            ),
        )
    finally:
        sources.release()
        receipt.release()
        store.close()
    arguments, stock_arguments = list(program.arguments), list(stock.arguments)
    name = prepared.media[0].path.name

    def inputs(row: list[str]) -> list[list[str]]:
        # One group per "-i": the tokens after the previous input's name, through this "-i name".
        groups, start = [], row.index("-protocol_whitelist")
        for index, item in enumerate(row):
            if item == "-i":
                groups.append(row[start : index + 2])
                start = index + 2
        return groups

    groups = inputs(arguments)
    assert len(groups) == 2 and len(inputs(stock_arguments)) == 1
    for group in groups:
        assert group[:10] == INPUT_HARDENING
        assert group[-2:] == ["-i", name]
        rest = group[10:-2]
        if "-stream_loop" in rest:
            loop = rest.index("-stream_loop")
            assert rest[loop + 1] == str(count - 1)
            del rest[loop : loop + 2]
        assert [token for token in rest if token not in {"-vn", "-an"}] == ["-threads", "1"]
    # Only the replay input loops, and it reads no stream the stock input reads for pixels.
    assert "-stream_loop" in groups[1] and "-an" in groups[1] and "-stream_loop" not in groups[0]
    assert "-vn" in groups[0]
    # Everything before the first input and after the last one is the stock command, exactly.
    assert (
        arguments[: arguments.index("-protocol_whitelist")]
        == stock_arguments[: stock_arguments.index("-protocol_whitelist")]
    )
    assert arguments[arguments.index("-map") :] == stock_arguments[stock_arguments.index("-map") :]
    assert arguments[arguments.index("-max_alloc") + 1] == "67108864"


@contextmanager
def picture_shown_twice(
    width: int,
    height: int,
    pixels: bytes,
    *,
    frames_each: int,
    canvas: tuple[int, int] = (320, 180),
) -> Iterator[Any]:
    """The bound plan of one owned picture in two image-track clips, one after the other."""
    from test_m25_render_job_leases import ImageFactory
    from test_m25_render_planner import _snapshot_wire

    from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest
    from comfyui_h3_context.adapters.authoring_image_source import (
        ImageSourcePool,
        OwnedImageSource,
    )
    from comfyui_h3_context.adapters.authoring_render_source import (
        PreparedAuthoringHistory,
        claim_render_source,
        prepare_bound_render_plan,
    )
    from comfyui_h3_context.adapters.authoring_source_binding import (
        ProcessLocalAuthoringSourceBindingStore,
    )
    from comfyui_h3_context.core.composition_contract import (
        decode_public_snapshot,
        public_snapshot_fingerprint,
    )
    from comfyui_h3_context.core.contracts import AssetRole, MediaKind
    from comfyui_h3_context.core.registry import ReferenceAsset, build_reference_registry

    pool = ImageSourcePool()
    source = OwnedImageSource(pool, pixels, width, height, time.monotonic() + 900.0)
    pool._sources[id(source)] = source
    pool._live_bytes += len(pixels)
    store = ProcessLocalAuthoringSourceBindingStore(factory=ImageFactory())
    registry = build_reference_registry(
        (ReferenceAsset("img-overlay", MediaKind.IMAGE, AssetRole.REFERENCE, 1),)
    )
    receipt = store.capture(
        exact_registry=registry, sources=(("img-overlay", MediaKind.IMAGE, source),)
    )
    try:
        assert store.claim(registry) is receipt
        claim = claim_render_source(receipt, "img-overlay")
        wire = _snapshot_wire()
        wire["assets"] = [claim.asset.to_wire()]
        wire["tracks"] = [
            row for row in wire["tracks"] if row["kind"] in {"primary_video", "image_overlay"}
        ]
        picture = next(row for row in wire["clips"] if row["asset_id"] == "img-overlay")
        wire["clips"] = [
            {
                **picture,
                "clip_id": f"picture-{index}",
                "start_frame": index * frames_each,
                "duration_frames": frames_each,
                "opacity_bp": 10_000,
                "blend": "normal",
            }
            for index in range(2)
        ]
        wire["output"].update(width=canvas[0], height=canvas[1], duration_frames=2 * frames_each)
        wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
        snapshot = decode_public_snapshot(wire)
        history = PreparedAuthoringHistory(
            snapshot, receipt.generation, (claim,), load_packaged_font_manifest()
        )
        yield prepare_bound_render_plan(history, snapshot, lambda: True)
    finally:
        receipt.release()


def test_a_picture_shown_twice_is_read_once_and_held_as_one_frame(tmp_path: Path) -> None:
    from test_m25_render_job_leases import acquire

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets

    pixels = struct.pack("<12f", *([0.25] * 12))
    with picture_shown_twice(2, 2, pixels, frames_each=24) as bound:
        sources = acquire(bound)
        store = stores().RenderOutputStore(tmp_path)
        try:
            stage = store.begin("render-" + "a" * 32, "sha256:" + "a" * 64)
            prepared = prepare_render_assets(
                plan=bound.plan, sources=sources, stage=stage, control=process_control()
            )
            program = graphs().build_render_graph(plan=bound.plan, prepared=prepared)
        finally:
            sources.release()
            store.close()
    # An endless input fills the queue of the placement that is shown later; the loop belongs
    # behind the split, one for each placement, on one RGBA frame.
    assert "-stream_loop" not in program.arguments
    assert "[0:v:0]split=2[" in program.filter_graph
    held = re.findall(
        r"\]format=rgba,loop=loop=-1:size=1:start=0,trim=end_frame=24,", program.filter_graph
    )
    assert len(held) == 2
