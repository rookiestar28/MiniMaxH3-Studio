"""Continuous joins in the planner: the join per boundary, its limits, its identity and its prompt.

A boundary inside one shot of a T2VA plan joins its segments (the successor carries a pinned head of
the predecessor's last frames); a boundary at a shot change or a required cut is a cut. A joined
segment shows at most 13 s, keeps a quiet head and tail, keeps every shot change inside the clip its
own Context declares once the pinned head shifts it, and renders its prompt on the generated clock.
Every cut plan stays byte-identical to the plans built before joins existed.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import fields, replace
from decimal import Decimal
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest
from test_m26_03_planning_service import action, environment, selectors
from test_m26_07_storyboard_source_bridge import (
    SINGLE,
    _reference_report,
    admit,
    durations,
    planning_context,
    rows_at,
)
from test_production_storyboard import _admit_rows, _context, _rows

import comfyui_h3_context.core.production_storyboard as storyboard_module
import comfyui_h3_context.core.sequence_continuation as continuation_module
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.core.contracts import AssetRole, TaskMode
from comfyui_h3_context.core.errors import PromptRenderingError
from comfyui_h3_context.core.production_duration import (
    ContinuousBoundaryRulesV1,
    ProductionDurationError,
    SegmentationPolicyV1,
)
from comfyui_h3_context.core.production_storyboard import (
    CONTINUATION_HEAD_MILLISECONDS,
    DEFAULT_SEGMENT_JOINS,
    PlanningAssetV1,
    ProductionPlanningContextV1,
    ProductionPlanningContextV2,
    ProductionStoryboardAdmissionV1,
    ProductionStoryboardAdmissionV2,
    ProductionStoryboardError,
    ProposalBlockerCodeV1,
    SegmentationProposalRefusalCodeV1,
    SegmentationProposalRefusalV1,
    SegmentationProposalV2,
    SegmentJoinSettingV1,
    StoryboardShotV1,
    build_segmentation_proposal,
)
from comfyui_h3_context.core.rendering import render_production_segment_prompt
from comfyui_h3_context.core.segment_workspace import SegmentDuration
from comfyui_h3_context.core.sequence_continuation import (
    CONTINUOUS_JOIN_SHAPES,
    CONTINUOUS_TASK_MODES,
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    JOIN_POSITION_LAST,
    JOIN_POSITION_MIDDLE,
    PIN_FRAMES,
    continuous_join_allowed,
    lattice_generation_frames,
)

AUTO = SegmentationPolicyV1.AUTO_STORYBOARD
CUT = JOIN_CUT
JOIN = JOIN_CONTINUATION_V1


def _shot(ordinal: int, start: int, end: int, text: str | None = None) -> StoryboardShotV1:
    return StoryboardShotV1(
        shot_id=f"shot_{ordinal}",
        ordinal=ordinal,
        start_milliseconds=start,
        end_milliseconds=end,
        text=text or f"Action {ordinal}.",
        subject_ids=("subject_1",),
        asset_ids=(),
        exact_dialogue=(),
        visible_text=(),
        hard_boundary=False,
        source_span=(start, end),
    )


def _tiles(*edges: int) -> tuple[StoryboardShotV1, ...]:
    """Shots tiling the plan between consecutive edges, in milliseconds."""

    return tuple(_shot(index + 1, a, b) for index, (a, b) in enumerate(pairwise(edges)))


def _dense() -> tuple[StoryboardShotV1, ...]:
    """Sixteen 3.75 s shots over 60 s; at fixed 10, segments 2 and 5 change shot late."""

    return _tiles(*(index * 3750 for index in range(17)))


def _plan(
    rows: tuple[StoryboardShotV1, ...],
    *,
    target: int,
    policy: SegmentationPolicyV1,
    joins: SegmentJoinSettingV1 = DEFAULT_SEGMENT_JOINS,
    switch: frozenset[int] = frozenset(),
    context: ProductionPlanningContextV2 | None = None,
) -> Any:
    if context is None:
        context = _context(target=target, policy=policy)
    if joins is not DEFAULT_SEGMENT_JOINS:
        context = replace(context, segment_joins=joins)
    admission = _admit_rows(context, rows)
    assert isinstance(admission, ProductionStoryboardAdmissionV2), admission
    return build_segmentation_proposal(context, admission, cut_boundaries_milliseconds=switch)


def _seconds(proposal: SegmentationProposalV2) -> list[int]:
    return [segment.duration.requested_seconds for segment in proposal.segments]


def _joins(proposal: SegmentationProposalV2) -> list[str]:
    return [segment.join_policy for segment in proposal.segments]


def _blockers(proposal: SegmentationProposalV2) -> list[str]:
    return [code.value for code in proposal.blocker_codes]


# --- Durations: the cap binds per boundary (F8, the planner's ruling on the 13 s cap) -----------


@pytest.mark.parametrize("target", [30, 45, 60])
def test_shots_changing_every_fifteen_seconds_keep_fifteen_second_cut_segments(target: int) -> None:
    rows = _tiles(*range(0, target * 1000 + 1, 15_000))
    for policy in (AUTO, SegmentationPolicyV1.FIXED_15):
        proposal = _plan(rows, target=target, policy=policy)
        assert _seconds(proposal) == [15] * (target // 15)
        assert _joins(proposal) == [CUT] * (target // 15)
        assert proposal.blocker_codes == ()


def test_one_long_shot_splits_into_joined_segments_of_at_most_thirteen_seconds() -> None:
    rows = _tiles(0, 60_000)
    automatic = _plan(rows, target=60, policy=AUTO)
    assert _seconds(automatic) == [12, 12, 12, 12, 12]
    assert _joins(automatic) == [CUT, JOIN, JOIN, JOIN, JOIN]
    assert automatic.blocker_codes == ()
    fixed = _plan(rows, target=60, policy=SegmentationPolicyV1.FIXED_15)
    # Fixed 15 s would start joined segments of 15 s inside the shot. The base partition is kept
    # with every boundary a cut, and the typed blocker says why; the proposal is not importable.
    assert _seconds(fixed) == [15, 15, 15, 15]
    assert _joins(fixed) == [CUT] * 4
    assert _blockers(fixed) == ["fixed_segment_too_long_to_continue"]
    assert fixed.importable is False
    assert (
        _joins(_plan(rows, target=60, policy=SegmentationPolicyV1.FIXED_12)) == [CUT] + [JOIN] * 4
    )


def test_a_mixed_storyboard_joins_only_inside_its_long_shot() -> None:
    rows = _tiles(0, 15_000, 45_000)
    automatic = _plan(rows, target=45, policy=AUTO)
    assert _seconds(automatic) == [15, 10, 10, 10]
    assert _joins(automatic) == [CUT, CUT, JOIN, JOIN]
    fixed = _plan(rows, target=45, policy=SegmentationPolicyV1.FIXED_15)
    assert _seconds(fixed) == [15, 15, 15]
    assert _blockers(fixed) == ["fixed_segment_too_long_to_continue"]


# --- The join per boundary (F4) ------------------------------------------------------------------


def test_the_join_follows_the_shot_changes_and_the_required_cuts() -> None:
    fixed_5 = SegmentationPolicyV1.FIXED_5
    # 1. Every boundary at a shot change: all cuts.
    assert _joins(_plan(_tiles(0, 5000, 10_000, 15_000), target=15, policy=fixed_5)) == [CUT] * 3
    # 2. One long shot split twice: both boundaries join.
    assert _joins(_plan(_tiles(0, 15_000), target=15, policy=fixed_5)) == [CUT, JOIN, JOIN]
    # 3. A mixed plan: a shot change at 5 s, one shot across 10 s.
    assert _joins(_plan(_tiles(0, 5000, 15_000), target=15, policy=fixed_5)) == [CUT, CUT, JOIN]
    # 4. A required cut at 10 s, away from any shot change.
    context = _context(target=15, policy=fixed_5)
    context = replace(
        context,
        semantic_authority=replace(context.semantic_authority, required_cut_milliseconds=(10_000,)),
    )
    required = _plan(_tiles(0, 15_000), target=15, policy=fixed_5, context=context)
    assert _joins(required) == [CUT, JOIN, CUT]
    # 5. A shot change at 7.5 s: whole-second boundaries cannot equal it, so both join.
    assert _joins(_plan(_tiles(0, 7500, 15_000), target=15, policy=fixed_5)) == [CUT, JOIN, JOIN]


def test_the_cuts_setting_never_joins() -> None:
    rows = _tiles(0, 15_000)
    cuts = _plan(
        rows, target=15, policy=SegmentationPolicyV1.FIXED_5, joins=SegmentJoinSettingV1.CUTS
    )
    assert _joins(cuts) == [CUT] * 3
    assert cuts.blocker_codes == ()


def _legacy(value: Any, legacy_type: type) -> Any:
    """The V1 object with the V2 object's V1 fields, as a stored V1 authority holds them."""

    return legacy_type(
        **{item.name: getattr(value, item.name) for item in fields(legacy_type) if item.init}
    )


def test_a_v1_context_and_its_v1_admission_keep_every_boundary_a_cut() -> None:
    rows = _tiles(0, 15_000)
    fixed_5 = SegmentationPolicyV1.FIXED_5
    # The control: the same rows in a V2 context join both boundaries.
    assert _joins(_plan(rows, target=15, policy=fixed_5)) == [CUT, JOIN, JOIN]

    context = _legacy(_context(target=15, policy=fixed_5), ProductionPlanningContextV1)
    admission = _admit_rows(context, rows)
    assert type(admission) is ProductionStoryboardAdmissionV1
    proposal = build_segmentation_proposal(context, admission)
    assert _joins(proposal) == [CUT] * 3
    assert proposal.blocker_codes == ()


def test_a_v1_admission_under_a_v2_context_never_joins() -> None:
    context = _context(target=15, policy=SegmentationPolicyV1.FIXED_5)
    admission = _admit_rows(context, _tiles(0, 15_000))
    assert isinstance(admission, ProductionStoryboardAdmissionV2)
    assert storyboard_module._continuous_joins_eligible(context, admission) is True

    legacy = _legacy(admission, ProductionStoryboardAdmissionV1)
    assert storyboard_module._continuous_joins_eligible(context, legacy) is False
    # A V2 context never pairs with a V1 admission: the pair is refused as a stale source,
    # so no proposal exists to carry a join.
    refused = build_segmentation_proposal(context, legacy)
    assert isinstance(refused, SegmentationProposalRefusalV1)
    assert refused.code is SegmentationProposalRefusalCodeV1.SOURCE_BINDING_STALE


def test_an_image_to_video_plan_keeps_every_boundary_a_cut_with_no_blocker() -> None:
    fixed_5 = SegmentationPolicyV1.FIXED_5
    context = _context(target=15, policy=fixed_5, task_mode=TaskMode.I2VA)
    proposal = _plan(_tiles(0, 15_000), target=15, policy=fixed_5, context=context)
    assert _joins(proposal) == [CUT] * 3
    assert proposal.blocker_codes == ()


# --- The quiet head and tail (F7) ----------------------------------------------------------------


def _quiet_rows() -> tuple[StoryboardShotV1, ...]:
    """A long shot, then a line of exact dialogue that starts 0.3 s after the 10 s boundary."""

    dialogue = "<d>[English] Keep this exact.</d>"
    return (
        _shot(1, 0, 10_300),
        replace(
            _shot(2, 10_300, 15_000, f"Action 2. {dialogue}"),
            exact_dialogue=(dialogue,),
        ),
    )


def test_a_boundary_next_to_a_line_blocks_a_fixed_plan_and_the_switch_clears_it() -> None:
    rows = _quiet_rows()
    blocked = _plan(rows, target=15, policy=SegmentationPolicyV1.FIXED_5)
    assert _joins(blocked) == [CUT, JOIN, JOIN]
    assert _blockers(blocked) == ["continuation_head_not_quiet"]
    switched = _plan(
        rows, target=15, policy=SegmentationPolicyV1.FIXED_5, switch=frozenset({10_000})
    )
    assert _joins(switched) == [CUT, JOIN, CUT]
    assert switched.blocker_codes == ()
    assert _seconds(switched) == _seconds(blocked)


def test_automatic_segmentation_moves_a_boundary_away_from_a_line() -> None:
    proposal = _plan(_quiet_rows(), target=15, policy=AUTO)
    assert proposal.blocker_codes == ()
    for segment in proposal.segments:
        boundary = segment.global_start_milliseconds
        if segment.join_policy == JOIN:
            assert not boundary - 500 <= 10_300 <= boundary + 500


# --- A shot change late in a joined clip (F17) ---------------------------------------------------


@pytest.mark.parametrize(
    ("seconds", "latest"),
    [(4, 2833), (5, 3541), (6, 4958), (7, 5666), (8, 6374), (9, 7791), (10, 8499), (11, 9916)]
    + [(12, 10624), (13, 12041)],
)
def test_the_late_shot_rule_is_the_validators_own_bound(seconds: int, latest: int) -> None:
    declared = Decimal(SegmentDuration(seconds * 1000).frame_count) / 24
    for local in (latest, latest + 1):
        rules = ContinuousBoundaryRulesV1(
            frozenset(), 13, shot_start_milliseconds=(1000 + local,), head_frames=PIN_FRAMES
        )
        fits = rules.shot_changes_fit(1000, 1000 + seconds * 1000)
        # Guide 4.2 in the import's validator: a cut time at or past the declared length fails.
        assert fits is (Decimal(local + CONTINUATION_HEAD_MILLISECONDS) / 1000 < declared)
        assert fits is (local == latest)


def test_the_late_shot_rule_ignores_shot_changes_outside_the_segment() -> None:
    rules = ContinuousBoundaryRulesV1(
        frozenset(), 13, shot_start_milliseconds=(1000, 19_500, 30_000), head_frames=PIN_FRAMES
    )
    assert rules.shot_changes_fit(10_000, 20_000) is False
    assert rules.shot_changes_fit(20_000, 30_000) is True
    assert rules.cap_only() == ContinuousBoundaryRulesV1(frozenset(), 13)
    with pytest.raises(ProductionDurationError, match="continuous_rules_shot_starts"):
        ContinuousBoundaryRulesV1(frozenset(), 13, shot_start_milliseconds=(2000, 1000))
    with pytest.raises(ProductionDurationError, match="continuous_rules_head_frames"):
        ContinuousBoundaryRulesV1(frozenset(), 13, head_frames=-1)


def test_a_late_shot_change_blocks_a_fixed_plan_and_the_switch_clears_it() -> None:
    blocked = _plan(_dense(), target=60, policy=SegmentationPolicyV1.FIXED_10)
    assert _seconds(blocked) == [10] * 6
    assert _joins(blocked) == [CUT, JOIN, JOIN, CUT, JOIN, JOIN]
    assert _blockers(blocked) == ["continuation_shot_change_too_late"]
    assert blocked.importable is False
    switched = _plan(
        _dense(),
        target=60,
        policy=SegmentationPolicyV1.FIXED_10,
        switch=frozenset({10_000, 40_000}),
    )
    assert _joins(switched) == [CUT, CUT, JOIN, CUT, CUT, JOIN]
    assert switched.blocker_codes == ()
    assert switched.importable is True


def test_automatic_segmentation_keeps_every_shot_change_inside_its_joined_clip() -> None:
    late = _plan(_tiles(0, 18_750, 20_000), target=20, policy=AUTO)
    # Fixed 10 would join a 10 s segment that changes shot at local 8.75 s (bound 8.499 s).
    assert _blockers(
        _plan(_tiles(0, 18_750, 20_000), target=20, policy=SegmentationPolicyV1.FIXED_10)
    ) == ["continuation_shot_change_too_late"]
    assert _seconds(late) == [11, 9]
    assert _joins(late) == [CUT, JOIN]
    assert late.blocker_codes == ()
    dense = _plan(_dense(), target=60, policy=AUTO)
    assert dense.blocker_codes == ()


@pytest.mark.parametrize("count", range(16, 65))
def test_a_dense_storyboard_at_the_default_imports_or_names_its_late_shot_change(
    count: int,
) -> None:
    rows = _tiles(*(60_000 * index // count for index in range(count + 1)))
    proposal = _plan(rows, target=60, policy=AUTO)
    rules = storyboard_module._continuous_boundary_rules(rows, proposal.semantic_authority)
    joined = [segment for segment in proposal.segments if segment.join_policy == JOIN]
    late = [
        segment.global_start_milliseconds
        for segment in joined
        if not rules.shot_changes_fit(
            segment.global_start_milliseconds, segment.global_end_milliseconds
        )
    ]
    # Importable exactly when every joined clip keeps its shot changes inside it; otherwise the
    # one reason is the late shot change, and switching those boundaries to cuts clears it.
    assert _blockers(proposal) == (["continuation_shot_change_too_late"] if late else [])
    if late:
        switched = _plan(rows, target=60, policy=AUTO, switch=frozenset(late))
        assert switched.blocker_codes == ()
    assert {shot.shot_id for shot in rows} == {
        mapping.global_shot_id for segment in proposal.segments for mapping in segment.shot_mappings
    }


def test_a_joined_proposal_cannot_drop_its_late_shot_blocker() -> None:
    blocked = _plan(_dense(), target=60, policy=SegmentationPolicyV1.FIXED_10)
    with pytest.raises(ProductionStoryboardError, match="proposal_semantic_join_shot_change"):
        replace(blocked, blocker_codes=())


# --- Identity (F5) and the cut plans of the base tree (A1, Q-3) ----------------------------------

# Frozen at the base tree c0bfacf83bc2a740d1c82fc4a5d77d32f6d2bdbc, before joins existed: context
# fingerprint, proposal id, then per segment the id and the sha256 fingerprint of its prompt.
_BASE_CUT_PLANS: dict[str, tuple[str, str, tuple[tuple[str, str], ...]]] = {
    "shots_at_every_boundary_fixed_5": (
        "sha256:6403dd1d0178dcd82e56795ccb96f8bb8dc62a730a0c7234ad937b5ab8a1b4c4",
        "proposal_d59a0ef46c07bb6d66ec69f3",
        (
            (
                "segment_75c66fc444f58b269938fa62",
                "sha256:8921fca664ad29c2c119512ec1f71479462c73ed7e53c9287fb998b7afa92481",
            ),
            (
                "segment_e9c717aec723781b3bfbf841",
                "sha256:e79b9bc9fcb9b161edd9c24ae024f61ab29e536cf1c5180acaa0bf6e57b6f46d",
            ),
            (
                "segment_dc4da7e2de3f77feb49a8306",
                "sha256:cbc256119991e0493435bbf3e63931c309379ac34046dd651dc4bc19a691d766",
            ),
        ),
    ),
    "dialogue_rows_fixed_15": (
        "sha256:1b6ee4cc8ce11c19381a6f9741a9cf6709d22b22346899d49da505620c57420f",
        "proposal_7ee4aff71f7fcfe90c9c45e5",
        (
            (
                "segment_a6ada21cff074a7e2c2549c4",
                "sha256:fb28575a4b49b55fb1b8bcfdb85b9172f074bba4511ecc44cd0643fdc209a666",
            ),
            (
                "segment_57134e3bf68a9dec692d8182",
                "sha256:e79b9bc9fcb9b161edd9c24ae024f61ab29e536cf1c5180acaa0bf6e57b6f46d",
            ),
            (
                "segment_6fe16ff83a5c0a345c5bfd1e",
                "sha256:cbc256119991e0493435bbf3e63931c309379ac34046dd651dc4bc19a691d766",
            ),
            (
                "segment_56da011ca3acc44b8a7d2df6",
                "sha256:87ef96fe0e7acff9d6b660e4c98892bd7477672bc877013860046eb7f9714b1e",
            ),
        ),
    ),
    "fifteen_second_shots_auto": (
        "sha256:20943a4d40eeda21643a37d17d8506572e8778b55668ba945d6db947f3066ae3",
        "proposal_89b14ee591d98118c71f39aa",
        (
            (
                "segment_4b7312f169cdf28342e9e804",
                "sha256:8921fca664ad29c2c119512ec1f71479462c73ed7e53c9287fb998b7afa92481",
            ),
            (
                "segment_c700858fe9437531db5b5fe4",
                "sha256:e79b9bc9fcb9b161edd9c24ae024f61ab29e536cf1c5180acaa0bf6e57b6f46d",
            ),
            (
                "segment_595cffedb6ca9660380848c2",
                "sha256:cbc256119991e0493435bbf3e63931c309379ac34046dd651dc4bc19a691d766",
            ),
        ),
    ),
}


@pytest.mark.parametrize("name", sorted(_BASE_CUT_PLANS))
def test_a_cut_plan_at_the_default_keeps_the_base_trees_ids_and_prompts(name: str) -> None:
    target, policy, rows = {
        "shots_at_every_boundary_fixed_5": (
            15,
            SegmentationPolicyV1.FIXED_5,
            _tiles(0, 5000, 10_000, 15_000),
        ),
        "dialogue_rows_fixed_15": (60, SegmentationPolicyV1.FIXED_15, _rows((15, 15, 15, 15))),
        "fifteen_second_shots_auto": (45, AUTO, _tiles(0, 15_000, 30_000, 45_000)),
    }[name]
    context = _context(target=target, policy=policy)
    proposal = _plan(rows, target=target, policy=policy, context=context)
    fingerprint, proposal_id, segments = _BASE_CUT_PLANS[name]
    assert context.fingerprint == fingerprint
    assert proposal.proposal_id == proposal_id
    assert (
        tuple(
            (
                segment.segment_id,
                "sha256:" + hashlib.sha256(segment.local_prompt.encode("utf-8")).hexdigest(),
            )
            for segment in proposal.segments
        )
        == segments
    )


def test_a_join_change_moves_exactly_the_ids_it_touches() -> None:
    rows = _tiles(0, 15_000)
    fixed_5 = SegmentationPolicyV1.FIXED_5
    joined = _plan(rows, target=15, policy=fixed_5)
    switched = _plan(rows, target=15, policy=fixed_5, switch=frozenset({5000}))
    assert _joins(switched) == [CUT, CUT, JOIN]
    ids = [segment.segment_id for segment in joined.segments]
    moved = [segment.segment_id for segment in switched.segments]
    # The switched segment's join changed, so its id moves; its neighbours keep theirs.
    assert moved[0] == ids[0] and moved[2] == ids[2] and moved[1] != ids[1]
    # The cuts setting is a planning-context member, so every id of that context moves (Q-3).
    cuts = _plan(rows, target=15, policy=fixed_5, joins=SegmentJoinSettingV1.CUTS)
    assert not {segment.segment_id for segment in cuts.segments} & set(ids)


def test_the_join_setting_is_omitted_at_its_default_and_carried_otherwise() -> None:
    context = _context(target=15, policy=SegmentationPolicyV1.FIXED_5)
    wire = context.to_wire()
    assert "segment_joins" not in wire
    assert ProductionPlanningContextV2.from_wire(wire) == context
    cuts = replace(context, segment_joins=SegmentJoinSettingV1.CUTS)
    cuts_wire = cuts.to_wire()
    assert cuts_wire["segment_joins"] == "cuts"
    assert ProductionPlanningContextV2.from_wire(cuts_wire) == cuts
    assert cuts.fingerprint != context.fingerprint
    # One byte form per value: the default is never written out.
    with pytest.raises(Exception, match="planning_segment_joins"):
        ProductionPlanningContextV2.from_wire({**wire, "segment_joins": "continuous"})
    with pytest.raises(Exception, match="planning_segment_joins"):
        ProductionPlanningContextV2.from_wire({**wire, "segment_joins": "sometimes"})


def test_a_switch_must_name_a_continuous_boundary_of_this_partition() -> None:
    rows = _tiles(0, 5000, 15_000)
    for switch in ({5000}, {7000}, {15_000}):
        refused = _plan(
            rows, target=15, policy=SegmentationPolicyV1.FIXED_5, switch=frozenset(switch)
        )
        assert type(refused) is SegmentationProposalRefusalV1
        assert refused.code is SegmentationProposalRefusalCodeV1.SOURCE_BINDING_STALE


# --- The prompt of a joined segment (F6, A8) -----------------------------------------------------


def test_a_joined_prompt_runs_on_the_generated_clock_and_a_cut_prompt_does_not_move() -> None:
    rows = _tiles(0, 7500, 15_000)
    joined = _plan(rows, target=15, policy=SegmentationPolicyV1.FIXED_5)
    assert _joins(joined) == [CUT, JOIN, JOIN]
    second = joined.segments[1]
    # Shot 2 starts at 7.5 s: 2.5 s into segment 2 on the shown clock, 4.125 s on the generated one.
    assert [mapping.local_start_milliseconds for mapping in second.shot_mappings] == [0, 2500]
    assert re.findall(r"\[Shot \d+\] At (\d\d:\d\d\.\d\d\d)", second.local_prompt) == ["00:04.125"]
    cuts = _plan(
        rows, target=15, policy=SegmentationPolicyV1.FIXED_5, joins=SegmentJoinSettingV1.CUTS
    )
    assert re.findall(r"\[Shot \d+\] At (\d\d:\d\d\.\d\d\d)", cuts.segments[1].local_prompt) == [
        "00:02.500"
    ]
    # The first segment is a cut in both plans and renders byte-identically.
    assert joined.segments[0].local_prompt == cuts.segments[0].local_prompt
    # The mark a joined clip states is the generated length, by the cut clip's own formula.
    allocation = joined.duration_plan.allocations[1]
    assert storyboard_module._continued_clip_duration_seconds(allocation) == (
        Decimal(lattice_generation_frames(5, pinned=True)) / 24
    )


_CONTINUATION_CUES = (
    "continuing",
    "continues",
    "continued",
    "continuation",
    "the rest of it",
    "picks up",
    "resumes",
    "as before",
    "join_policy",
    "previous segment",
)


def test_a_joined_prompt_carries_no_join_line_and_no_continuation_cue() -> None:
    spoken = (
        "A woman walks down the long road and says that the road keeps going past the hills, "
        "past the river and on toward the town where she was born."
    )
    rows = (_shot(1, 0, 45_000, spoken),)
    proposal = _plan(rows, target=45, policy=AUTO)
    joined = [segment for segment in proposal.segments if segment.join_policy == JOIN]
    assert len(joined) >= 2
    for segment in joined:
        lowered = segment.local_prompt.lower()
        for cue in _CONTINUATION_CUES:
            assert cue not in lowered, cue
        assert not any(
            line.lstrip().startswith("And ") for line in segment.local_prompt.splitlines()
        )


def test_the_renderer_refuses_an_unbounded_head_offset(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []
    real = render_production_segment_prompt

    def recording(*arguments: Any, **keywords: Any) -> Any:
        calls.append((arguments, keywords))
        return real(*arguments, **keywords)

    # The builder calls the renderer through its own module global: the one name to replace.
    monkeypatch.setattr(
        "comfyui_h3_context.core.production_storyboard.render_production_segment_prompt",
        recording,
    )
    _plan(_tiles(0, 5000, 10_000, 15_000), target=15, policy=SegmentationPolicyV1.FIXED_5)
    arguments, keywords = calls[0]
    assert "head_offset_milliseconds" not in keywords or keywords["head_offset_milliseconds"] == 0
    plain = {key: value for key, value in keywords.items() if key != "head_offset_milliseconds"}
    assert real(*arguments, **plain, head_offset_milliseconds=0) == real(*arguments, **plain)
    offsets: tuple[Any, ...] = (-1, 60_000, True, 1.5)
    for offset in offsets:
        with pytest.raises(PromptRenderingError, match="head offset"):
            real(*arguments, **plain, head_offset_milliseconds=offset)


# --- The planning action (F5): the setting, the switch and the late-shot import -----------------


def _service_dense() -> tuple[StoryboardShotV1, ...]:
    """The dense storyboard with no subject ids: the service's source Context defines none."""

    return tuple(
        StoryboardShotV1(
            f"shot_{index + 1}",
            index + 1,
            index * 3750,
            (index + 1) * 3750,
            f"The blue sphere turns through pose {index + 1}.",
        )
        for index in range(16)
    )


def _admitted(
    service: Any, prepare: dict[str, Any], rows: tuple[StoryboardShotV1, ...]
) -> dict[str, Any]:
    prepared: dict[str, Any] = service.dispatch(
        action("prepare_context", prepare, "prepare")
    ).to_wire()
    admitted: dict[str, Any] = service.dispatch(
        action(
            "admit_storyboard",
            {
                **selectors(prepared),
                "source_kind": "user_reviewed_typed_rows",
                "typed_rows": [row.to_wire() for row in rows],
                "user_reviewed": True,
            },
            "admit",
        )
    ).to_wire()
    return admitted


def _propose(
    service: Any, projection: dict[str, Any], request_id: str, **extra: Any
) -> dict[str, Any]:
    payload = {**selectors(projection), "admission_id": projection["admission_id"], **extra}
    proposed: dict[str, Any] = service.dispatch(action("propose", payload, request_id)).to_wire()
    return proposed


def test_an_existing_prepare_payload_decodes_unchanged_and_the_setting_is_echoed() -> None:
    service, _sidebar, _production, _source, prepare, _clock = environment()
    assert "segment_joins" not in prepare
    prepared = service.dispatch(action("prepare_context", prepare, "prepare")).to_wire()
    assert prepared["segment_joins"] == "continuous"
    service, _sidebar, _production, _source, prepare, _clock = environment()
    prepared = service.dispatch(
        action("prepare_context", {**prepare, "segment_joins": "cuts"}, "prepare")
    ).to_wire()
    assert prepared["segment_joins"] == "cuts"


@pytest.mark.parametrize("value", ["continuously", "", 1, None, ["cuts"]])
def test_an_unknown_join_setting_is_refused(value: Any) -> None:
    service, _sidebar, _production, _source, prepare, _clock = environment()
    with pytest.raises(ProductionWorkbenchError, match="invalid_planning_action") as refused:
        service.dispatch(action("prepare_context", {**prepare, "segment_joins": value}, "prepare"))
    assert refused.value.status == 400


@pytest.mark.parametrize(
    "switch",
    [[20_000, 10_000], [10_000, 10_000], [0], [60_000], ["10000"], 10_000, list(range(1, 16))],
)
def test_a_malformed_switch_is_refused(switch: Any) -> None:
    service, _sidebar, _production, _source, prepare, _clock = environment()
    admitted = _admitted(service, {**prepare, "target_seconds": 60}, _service_dense())
    with pytest.raises(ProductionWorkbenchError, match="invalid_planning_action") as refused:
        _propose(service, admitted, "propose", cut_boundaries_milliseconds=switch)
    assert refused.value.status == 400


def test_a_switch_that_names_no_continuous_boundary_is_stale() -> None:
    service, _sidebar, _production, _source, prepare, _clock = environment()
    admitted = _admitted(service, {**prepare, "target_seconds": 60}, _service_dense())
    with pytest.raises(ProductionWorkbenchError, match="planning_join_switch_stale") as refused:
        _propose(service, admitted, "propose", cut_boundaries_milliseconds=[30_000])
    assert refused.value.status == 409


def test_the_dense_storyboard_is_blocked_at_the_default_and_imports_after_the_switch() -> None:
    service, sidebar, production, source, prepare, _clock = environment()
    prepare = {**prepare, "target_seconds": 60, "policy": "fixed_10"}
    admitted = _admitted(service, prepare, _service_dense())
    blocked = _propose(service, admitted, "propose.default")
    assert blocked["segment_joins"] == "continuous"
    assert [row["join_policy"] for row in blocked["proposal"]["segments"]] == [
        CUT,
        JOIN,
        JOIN,
        CUT,
        JOIN,
        JOIN,
    ]
    assert blocked["proposal"]["blocker_codes"] == ["continuation_shot_change_too_late"]
    assert blocked["proposal"]["importable"] is False
    switched = _propose(
        service, blocked, "propose.switched", cut_boundaries_milliseconds=[10_000, 40_000]
    )
    assert [row["join_policy"] for row in switched["proposal"]["segments"]] == [
        CUT,
        CUT,
        JOIN,
        CUT,
        CUT,
        JOIN,
    ]
    assert switched["proposal"]["blocker_codes"] == []
    assert switched["proposal"]["importable"] is True
    # The import runs the real materializer and the real validator over every joined prompt.
    imported: dict[str, Any] = service.dispatch(
        action(
            "import_plan",
            {**selectors(switched), "proposal_id": switched["proposal"]["proposal_id"]},
            "import",
        )
    ).to_wire()
    assert len(imported["materialization_receipt_fingerprints"]) == 6
    assert set(sidebar._entries) == {source.workspace_id}
    authority = production.claim_automatic_plan_authority(
        prepare["workspace_handle"],
        expected_workspace_revision=imported["workspace_revision"],
        expected_workspace_fingerprint=imported["workspace_fingerprint"],
        expected_plan_fingerprint=imported["plan_fingerprint"],
    )
    assert [segment.join_policy for segment in authority.proposal.segments] == [
        CUT,
        CUT,
        JOIN,
        CUT,
        CUT,
        JOIN,
    ]


def test_a_blocked_proposal_is_never_imported() -> None:
    service, _sidebar, _production, _source, prepare, _clock = environment()
    prepare = {**prepare, "target_seconds": 60, "policy": "fixed_10"}
    blocked = _propose(service, _admitted(service, prepare, _service_dense()), "propose")
    with pytest.raises(ProductionWorkbenchError):
        service.dispatch(
            action(
                "import_plan",
                {**selectors(blocked), "proposal_id": blocked["proposal"]["proposal_id"]},
                "import",
            )
        )


def test_the_blocker_codes_are_closed_and_named_without_an_item_code() -> None:
    added = {
        ProposalBlockerCodeV1.CONTINUATION_HEAD_NOT_QUIET,
        ProposalBlockerCodeV1.CONTINUATION_SHOT_CHANGE_TOO_LATE,
        ProposalBlockerCodeV1.FIXED_SEGMENT_TOO_LONG_TO_CONTINUE,
    }
    assert {code.value for code in added} == {
        "continuation_head_not_quiet",
        "continuation_shot_change_too_late",
        "fixed_segment_too_long_to_continue",
    }
    assert not any(re.search(r"m\d\d", code.value) for code in ProposalBlockerCodeV1)


# --- The one list of allowed joins: text and reference plans, never frame plans -------------------

FIXED_5 = SegmentationPolicyV1.FIXED_5
T2VA, I2VA, L2VA, FL2VA, REF2VA = (
    TaskMode.T2VA,
    TaskMode.I2VA,
    TaskMode.L2VA,
    TaskMode.FL2VA,
    TaskMode.REF2VA,
)
# One reference keeps a Ref2VA plan inside the sequence reference capacity.
_ONE_REFERENCE = (PlanningAssetV1("asset_ref_1", AssetRole.REFERENCE),)
#: The local shapes of a three-segment plan of each mode.
_SHAPES: dict[TaskMode, tuple[TaskMode, ...]] = {
    T2VA: (T2VA, T2VA, T2VA),
    I2VA: (I2VA, T2VA, T2VA),
    L2VA: (T2VA, T2VA, L2VA),
    FL2VA: (I2VA, T2VA, L2VA),
    REF2VA: (REF2VA, REF2VA, REF2VA),
}
_JOINING = (T2VA, REF2VA)
_FRAME = (I2VA, L2VA, FL2VA)
_CODEC = Path(__file__).resolve().parents[1] / "frontend/src/contracts/productionPlanningCodec.ts"


def _mode_context(mode: TaskMode) -> ProductionPlanningContextV2:
    return _context(
        target=15,
        policy=FIXED_5,
        task_mode=mode,
        assets=_ONE_REFERENCE if mode is REF2VA else None,
    )


def _one_shot(mode: TaskMode, joins: SegmentJoinSettingV1 = DEFAULT_SEGMENT_JOINS) -> Any:
    proposal = _plan(
        _tiles(0, 15_000), target=15, policy=FIXED_5, joins=joins, context=_mode_context(mode)
    )
    assert isinstance(proposal, SegmentationProposalV2), proposal
    return proposal


def test_the_table_holds_exactly_the_text_and_reference_joins() -> None:
    assert CONTINUOUS_TASK_MODES == frozenset(_JOINING)
    assert dict(CONTINUOUS_JOIN_SHAPES) == {
        (mode, position): mode
        for mode in _JOINING
        for position in (JOIN_POSITION_MIDDLE, JOIN_POSITION_LAST)
    }


def test_the_browser_mirror_is_the_table() -> None:
    source = _CODEC.read_text(encoding="utf-8")
    modes = re.search(
        r"export const CONTINUOUS_TASK_MODES: readonly string\[\] = \[(.*?)\];", source, re.S
    )
    shapes = re.search(r"export const CONTINUOUS_JOIN_SHAPES[^=]*= \{(.*?)\n\};", source, re.S)
    assert modes is not None and shapes is not None
    assert set(re.findall(r'"(\w+)"', modes.group(1))) == {
        mode.value for mode in CONTINUOUS_TASK_MODES
    }
    rows = re.findall(r'(\w+): \{ middle: "(\w+)", last: "(\w+)" \}', shapes.group(1))
    assert len(rows) == len(CONTINUOUS_TASK_MODES)
    assert {
        (TaskMode(mode), position): TaskMode(local)
        for mode, middle, last in rows
        for position, local in ((JOIN_POSITION_MIDDLE, middle), (JOIN_POSITION_LAST, last))
    } == dict(CONTINUOUS_JOIN_SHAPES)


def test_continuous_join_allowed_accepts_exactly_the_table() -> None:
    count = 3
    accepted = {
        (mode, ordinal, local)
        for mode in TaskMode
        for ordinal in range(0, count + 2)
        for local in TaskMode
        if continuous_join_allowed(mode, ordinal, count, local)
    }
    # Segment 1 is never continued, and no ordinal outside the plan is.
    assert accepted == {(mode, ordinal, mode) for mode in _JOINING for ordinal in (2, 3)}


@pytest.mark.parametrize("mode", _JOINING, ids=lambda mode: mode.value)
def test_one_long_shot_joins_its_segments_in_a_table_mode(mode: TaskMode) -> None:
    proposal = _one_shot(mode)
    assert tuple(segment.task_mode for segment in proposal.segments) == _SHAPES[mode]
    assert _joins(proposal) == [CUT, JOIN, JOIN]
    assert proposal.blocker_codes == ()
    cuts = _one_shot(mode, SegmentJoinSettingV1.CUTS)
    assert tuple(segment.task_mode for segment in cuts.segments) == _SHAPES[mode]
    assert _joins(cuts) == [CUT] * 3


@pytest.mark.parametrize("mode", _FRAME, ids=lambda mode: mode.value)
def test_a_frame_plan_keeps_its_shapes_and_cuts_every_boundary(mode: TaskMode) -> None:
    context = _mode_context(mode)
    admission = _admit_rows(context, _tiles(0, 15_000))
    assert isinstance(admission, ProductionStoryboardAdmissionV2)
    assert storyboard_module._continuous_joins_eligible(context, admission) is False
    proposal = _one_shot(mode)
    assert tuple(segment.task_mode for segment in proposal.segments) == _SHAPES[mode]
    assert _joins(proposal) == [CUT] * 3
    assert proposal.blocker_codes == ()


@pytest.mark.parametrize("mode", _JOINING, ids=lambda mode: mode.value)
def test_a_stored_proposal_admits_exactly_the_allowed_joins(mode: TaskMode) -> None:
    proposal = _one_shot(mode)
    # Every continued position against every local shape: only the table's row stays. A Ref2VA
    # plan with a joined local T2VA segment is one of the refused shapes.
    for ordinal in (2, 3):
        for local in (T2VA, I2VA, L2VA, REF2VA):
            segments = tuple(
                replace(segment, task_mode=local) if segment.ordinal == ordinal else segment
                for segment in proposal.segments
            )
            if local is mode:
                assert replace(proposal, segments=segments) == proposal
            else:
                with pytest.raises(
                    ProductionStoryboardError, match="proposal_semantic_join_alignment"
                ):
                    replace(proposal, segments=segments)


@pytest.mark.parametrize("mode", _FRAME, ids=lambda mode: mode.value)
def test_a_stored_frame_plan_with_a_join_is_refused(mode: TaskMode) -> None:
    cuts = _one_shot(mode)
    for ordinal in (2, 3):
        segments = tuple(
            replace(segment, join_policy=JOIN, pin_frames=PIN_FRAMES, head_trim_frames=PIN_FRAMES)
            if segment.ordinal == ordinal
            else segment
            for segment in cuts.segments
        )
        with pytest.raises(ProductionStoryboardError, match="proposal_semantic_join_alignment"):
            replace(cuts, segments=segments)


@pytest.mark.parametrize("mode", _JOINING, ids=lambda mode: mode.value)
def test_a_mode_removed_from_the_table_turns_every_gate_to_cuts(
    mode: TaskMode, monkeypatch: pytest.MonkeyPatch
) -> None:
    joined = _one_shot(mode)
    reduced = CONTINUOUS_TASK_MODES - {mode}
    monkeypatch.setattr(continuation_module, "CONTINUOUS_TASK_MODES", reduced)
    monkeypatch.setattr(storyboard_module, "CONTINUOUS_TASK_MODES", reduced)
    context = _mode_context(mode)
    admission = _admit_rows(context, _tiles(0, 15_000))
    assert isinstance(admission, ProductionStoryboardAdmissionV2)
    assert storyboard_module._continuous_joins_eligible(context, admission) is False
    assert _joins(_one_shot(mode)) == [CUT] * 3
    with pytest.raises(ProductionStoryboardError, match="proposal_semantic_join_alignment"):
        replace(joined)


def test_a_reader_without_reference_joins_refuses_one_and_reads_its_cuts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    joined = _one_shot(REF2VA)
    cuts = _one_shot(REF2VA, SegmentJoinSettingV1.CUTS)
    text = _one_shot(T2VA)
    # The two rules of the reader before reference joins: a joined segment is local T2VA, and
    # only a text plan is solved with the per-boundary rules.
    monkeypatch.setattr(
        storyboard_module,
        "continuous_join_allowed",
        lambda _mode, _ordinal, _count, local, *, opening=False: local is T2VA,
    )
    monkeypatch.setattr(storyboard_module, "CONTINUOUS_TASK_MODES", frozenset({T2VA}))
    with pytest.raises(ProductionStoryboardError, match="proposal_semantic_join_alignment"):
        replace(joined)
    assert replace(cuts) == cuts
    assert replace(text) == text


def test_a_reference_sequence_joins_inside_a_shot_and_keeps_its_capacity_blocker() -> None:
    # A continuing segment shows at most 13 s, so 30 s with a shot change at 20 s plans 10 s
    # segments: joined at 10 s (inside the second shot), cut at 20 s (the shot change). The
    # sequence's reference capacity is unchanged.
    longer = planning_context(_reference_report(SINGLE), 30)
    assert longer.segment_joins is DEFAULT_SEGMENT_JOINS is SegmentJoinSettingV1.CONTINUOUS
    admission = admit(longer, rows=rows_at((8, 20), 30))
    assert isinstance(admission, ProductionStoryboardAdmissionV2)
    proposal = build_segmentation_proposal(longer, admission)
    assert isinstance(proposal, SegmentationProposalV2)
    assert durations(proposal) == (10, 10, 10)
    assert _joins(proposal) == [CUT, JOIN, CUT]
    assert {segment.task_mode for segment in proposal.segments} == {REF2VA}
    assert _blockers(proposal) == ["sequence_reference_capacity_exceeded"]
