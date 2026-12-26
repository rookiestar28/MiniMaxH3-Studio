"""The core rules of a plan that continues a video the user already has.

Segment 1 of such a plan is a joined segment without a predecessor segment. Its tail is the opening
video's, kept under ordinal 0, and the plan carries only the video's content fingerprint.
"""

from __future__ import annotations

from dataclasses import fields, replace
from typing import Any

import pytest
from test_continuation_readiness import _authorization, _v3
from test_continuous_join_planning import AUTO, _shot, _tiles
from test_production_storyboard import _admit_rows, _context
from test_sequence_continuation_core import _binding

from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.managed_sequence import (
    ManagedSequenceError,
    ManagedSequenceSegmentAuthorizationV1,
    ManagedSequenceV1,
    PreparedManagedSequenceChildV1,
    authorize_managed_sequence,
    prepare_sequence_child,
    start_managed_sequence,
)
from comfyui_h3_context.core.production_duration import (
    ContinuousBoundaryRulesV1,
    SegmentationPolicyV1,
)
from comfyui_h3_context.core.production_semantics import (
    SemanticSplitPolicyV1,
    TimedSemanticSpanV1,
)
from comfyui_h3_context.core.production_storyboard import (
    ProductionPlanningContextV2,
    ProductionStoryboardAdmissionV2,
    ProductionStoryboardError,
    ProposalBlockerCodeV1,
    SegmentationProposalV1,
    SegmentationProposalV2,
    SegmentationProposalV3,
    SegmentJoinSettingV1,
    StoryboardShotV1,
    build_segmentation_proposal,
    degraded_cut_segment,
)
from comfyui_h3_context.core.sequence_continuation import (
    DEGRADED_JOIN_REASONS,
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    PIN_FRAMES,
    ContinuationReadiness,
    HandleRole,
    SequenceContinuationError,
    continuous_join_allowed,
)
from comfyui_h3_context.core.sequence_execution import SequenceExecutionDescriptorV1

OPENING = "sha256:" + "7" * 64
OTHER_OPENING = "sha256:" + "8" * 64


def _opening_context(
    *,
    target: int = 30,
    policy: SegmentationPolicyV1 = AUTO,
    task_mode: TaskMode = TaskMode.T2VA,
    fingerprint: str = OPENING,
) -> ProductionPlanningContextV2:
    return replace(
        _context(target=target, policy=policy, task_mode=task_mode),
        opening_source_fingerprint=fingerprint,
    )


def _opening_plan(
    rows: tuple[StoryboardShotV1, ...], *, context: ProductionPlanningContextV2
) -> SegmentationProposalV2:
    admission = _admit_rows(context, rows)
    assert isinstance(admission, ProductionStoryboardAdmissionV2), admission
    proposal = build_segmentation_proposal(context, admission)
    assert isinstance(proposal, SegmentationProposalV2), proposal
    return proposal


def _joins(proposal: SegmentationProposalV2) -> list[str]:
    return [segment.join_policy for segment in proposal.segments]


def _blockers(proposal: SegmentationProposalV2) -> list[ProposalBlockerCodeV1]:
    return list(proposal.blocker_codes)


# --- Which segments may be joined ----------------------------------------------------------------


@pytest.mark.parametrize("mode", [TaskMode.T2VA, TaskMode.REF2VA])
@pytest.mark.parametrize("count", [1, 3])
def test_segment_one_may_be_joined_only_with_an_opening_video(mode: TaskMode, count: int) -> None:
    assert continuous_join_allowed(mode, 1, count, mode, opening=True)
    assert not continuous_join_allowed(mode, 1, count, mode)


@pytest.mark.parametrize("mode", [TaskMode.I2VA, TaskMode.L2VA, TaskMode.FL2VA])
def test_an_opening_video_joins_no_frame_mode(mode: TaskMode) -> None:
    assert not continuous_join_allowed(mode, 1, 2, mode, opening=True)


def test_an_opening_video_joins_no_other_local_shape_and_changes_no_later_segment() -> None:
    assert not continuous_join_allowed(TaskMode.T2VA, 1, 2, TaskMode.REF2VA, opening=True)
    for ordinal in (2, 3):
        assert continuous_join_allowed(
            TaskMode.T2VA, ordinal, 3, TaskMode.T2VA, opening=True
        ) == continuous_join_allowed(TaskMode.T2VA, ordinal, 3, TaskMode.T2VA)


# --- The handles of segment 1 --------------------------------------------------------------------


def test_the_opening_join_of_segment_one_reads_the_tail_kept_under_ordinal_zero() -> None:
    consume = _binding(role=HandleRole.CONSUME, record_tail=False, ordinal=1, opening=True)
    capture = _binding(ordinal=1, opening=True)

    assert consume.tail_ordinal == 0
    assert capture.tail_ordinal == 1


@pytest.mark.parametrize(
    "overrides",
    [
        {"role": HandleRole.CONSUME, "record_tail": False, "ordinal": 2, "opening": True},
        {"ordinal": 2, "opening": True},
        {
            "ordinal": 1,
            "opening": True,
            "trim_frames": 0,
            "generated_frames": 124,
            "predecessor_terminal_fingerprint": None,
        },
        {"ordinal": 1, "opening": True, "predecessor_terminal_fingerprint": None},
        {"ordinal": 1},
        {"ordinal": 1, "opening": 1},
    ],
)
def test_the_opening_mark_belongs_to_a_pinned_segment_one_alone(
    overrides: dict[str, object],
) -> None:
    with pytest.raises(SequenceContinuationError) as caught:
        _binding(**overrides)
    assert caught.value.code == "handle_binding"


# --- The rules at 0 s ----------------------------------------------------------------------------


def test_the_cap_only_rules_keep_the_opening_join() -> None:
    rules = ContinuousBoundaryRulesV1(
        cut_milliseconds=frozenset(), max_continued_seconds=13, opening_join=True
    )
    assert rules.cap_only().opening_join


def test_a_planning_context_carries_the_opening_video_only_when_it_has_one() -> None:
    plain = _context(target=30, policy=AUTO)
    assert "opening_source_fingerprint" not in plain.to_wire()

    context = _opening_context()
    wire = context.to_wire()
    assert wire["opening_source_fingerprint"] == OPENING
    assert ProductionPlanningContextV2.from_wire(wire) == context
    assert context.fingerprint != plain.fingerprint


@pytest.mark.parametrize("value", [None, "", "sha256:xyz", 7])
def test_a_planning_context_refuses_a_malformed_opening_member_on_the_wire(value: object) -> None:
    wire = _context(target=30, policy=AUTO).to_wire()
    wire["opening_source_fingerprint"] = value
    with pytest.raises(ProductionStoryboardError):
        ProductionPlanningContextV2.from_wire(wire)


@pytest.mark.parametrize("mode", [TaskMode.I2VA, TaskMode.FL2VA])
def test_a_frame_mode_takes_no_opening_video(mode: TaskMode) -> None:
    with pytest.raises(ProductionStoryboardError):
        _opening_context(task_mode=mode)


def test_cuts_only_takes_no_opening_video() -> None:
    with pytest.raises(ProductionStoryboardError):
        replace(_opening_context(), segment_joins=SegmentJoinSettingV1.CUTS)


@pytest.mark.parametrize("target", [8, 30])
def test_segment_one_continues_the_opening_video(target: int) -> None:
    proposal = _opening_plan(_tiles(0, target * 1000), context=_opening_context(target=target))

    first = proposal.segments[0]
    assert first.join_policy == JOIN_CONTINUATION_V1
    assert first.predecessor_segment_id is None
    assert (first.pin_frames, first.head_trim_frames) == (PIN_FRAMES, PIN_FRAMES)
    assert first.duration.requested_seconds <= 13
    assert proposal.opening_source_fingerprint == OPENING
    assert _blockers(proposal) == []
    assert SegmentationProposalV2.from_wire(proposal.to_wire()) == proposal


def test_another_opening_video_gives_other_segment_ids() -> None:
    rows = _tiles(0, 8_000)
    one = _opening_plan(rows, context=_opening_context(target=8))
    other = _opening_plan(rows, context=_opening_context(target=8, fingerprint=OTHER_OPENING))
    assert one.segments[0].segment_id != other.segments[0].segment_id


def test_speech_in_the_first_shot_does_not_block_the_opening_join() -> None:
    # The first shot always starts at 0: the quiet rule applied there would refuse every plan
    # whose first shot has speech.
    spoken = replace(
        _shot(1, 0, 8_000, "Action 1. <d>[English] Keep this exact.</d>"),
        exact_dialogue=("<d>[English] Keep this exact.</d>",),
    )
    proposal = _opening_plan((spoken,), context=_opening_context(target=8))
    assert _joins(proposal) == [JOIN_CONTINUATION_V1]
    assert ProposalBlockerCodeV1.CONTINUATION_HEAD_NOT_QUIET not in _blockers(proposal)


def test_an_immutable_span_in_the_first_half_second_blocks_the_opening_join() -> None:
    context = _opening_context(target=8)
    span = TimedSemanticSpanV1(
        span_id="sound_at_start",
        kind="exact_dialogue",
        start_milliseconds=200,
        end_milliseconds=2_000,
        text="<d>[English] At once.</d>",
        subject_ids=(),
        asset_ids=(),
        split_policy=SemanticSplitPolicyV1.IMMUTABLE,
    )
    context = replace(
        context,
        semantic_authority=replace(context.semantic_authority, timed_spans=(span,)),
    )
    proposal = _opening_plan(_tiles(0, 8_000), context=context)
    assert ProposalBlockerCodeV1.CONTINUATION_HEAD_NOT_QUIET in _blockers(proposal)


def test_a_fixed_length_past_thirteen_seconds_blocks_instead_of_dropping_the_opening_join() -> None:
    context = _opening_context(target=15, policy=SegmentationPolicyV1.FIXED_15)
    proposal = _opening_plan(_tiles(0, 15_000), context=context)

    assert ProposalBlockerCodeV1.FIXED_SEGMENT_TOO_LONG_TO_CONTINUE in _blockers(proposal)
    assert not proposal.importable
    assert _joins(proposal) == [JOIN_CUT]
    assert SegmentationProposalV2.from_wire(proposal.to_wire()) == proposal


def test_a_stored_plan_refuses_a_joined_first_segment_without_the_opening_video() -> None:
    proposal = _opening_plan(_tiles(0, 8_000), context=_opening_context(target=8))
    wire = proposal.to_wire()
    del wire["opening_source_fingerprint"]
    with pytest.raises(ProductionStoryboardError):
        SegmentationProposalV2.from_wire(wire)


# Every container of a proposal segment refuses a first segment that disagrees with the video.


def test_a_version_one_plan_takes_no_joined_first_segment() -> None:
    plan = _opening_plan(_tiles(0, 8_000), context=_opening_context(target=8))
    values = {item.name: getattr(plan, item.name) for item in fields(SegmentationProposalV1)}
    with pytest.raises(ProductionStoryboardError, match="segmentation_proposal_segments"):
        SegmentationProposalV1(**values)


def test_a_plan_without_the_opening_video_takes_no_joined_first_segment() -> None:
    plan = _opening_plan(_tiles(0, 8_000), context=_opening_context(target=8))
    with pytest.raises(ProductionStoryboardError, match="proposal_semantic_join_alignment"):
        replace(plan, opening_source_fingerprint=None)


def test_a_plan_with_the_opening_video_takes_no_cut_first_segment() -> None:
    context = _context(target=8, policy=AUTO)
    admission = _admit_rows(context, _tiles(0, 8_000))
    plain = build_segmentation_proposal(context, admission)  # type: ignore[arg-type]
    assert isinstance(plain, SegmentationProposalV2)
    assert _joins(plain) == [JOIN_CUT]
    with pytest.raises(ProductionStoryboardError, match="proposal_semantic_join_alignment"):
        replace(plain, opening_source_fingerprint=OPENING)


def test_a_text_only_film_takes_no_opening_video() -> None:
    plan = _opening_plan(_tiles(0, 8_000), context=_opening_context(target=8))
    descriptor = SequenceExecutionDescriptorV1.pending_text_only("sha256:" + "a" * 64)
    with pytest.raises(ProductionStoryboardError, match="proposal_execution_plan_mode"):
        SegmentationProposalV3.over(plan, descriptor)


def test_the_opening_join_has_no_degraded_cut() -> None:
    plan = _opening_plan(_tiles(0, 8_000), context=_opening_context(target=8))
    with pytest.raises(ProductionStoryboardError, match="degraded_join_segment_unavailable"):
        degraded_cut_segment(plan, plan.segments[0].segment_id)


def test_the_users_references_keep_the_opening_video() -> None:
    context = _opening_context(target=8, task_mode=TaskMode.REF2VA)
    plan = _opening_plan(_tiles(0, 8_000), context=context)
    described = SegmentationProposalV3.over(plan, SequenceExecutionDescriptorV1.user_references())

    assert described.opening_source_fingerprint == OPENING
    assert SegmentationProposalV3.from_wire(described.to_wire()) == described


# --- The managed sequence ------------------------------------------------------------------------


def _first_row(**overrides: Any) -> ManagedSequenceSegmentAuthorizationV1:
    values: dict[str, Any] = {
        "segment_id": "segment.1",
        "ordinal": 1,
        "task_mode": TaskMode.T2VA,
        "duration_milliseconds": 5_000,
        "frame_count": 122,
        "manifest_fingerprint": "sha256:" + "1" * 64,
        "materialization_receipt_fingerprint": "sha256:" + "2" * 64,
        "local_prompt_fingerprint": "sha256:" + "3" * 64,
        "intent_graph_fingerprint": "sha256:" + "4" * 64,
        "profile_fingerprint": "sha256:" + "5" * 64,
        "capability_fingerprint": "sha256:" + "6" * 64,
        "predecessor_segment_id": None,
        "predecessor_cut_receipt_fingerprint": None,
        "join_policy": JOIN_CONTINUATION_V1,
        "pin_frames": PIN_FRAMES,
        "head_trim_frames": PIN_FRAMES,
    }
    values.update(overrides)
    return ManagedSequenceSegmentAuthorizationV1(**values)


def test_a_joined_row_without_a_predecessor_is_segment_one() -> None:
    assert _first_row().predecessor_segment_id is None
    for overrides in (
        {"ordinal": 2},
        {
            "predecessor_segment_id": "segment.0",
            "predecessor_cut_receipt_fingerprint": "sha256:" + "a" * 64,
        },
    ):
        with pytest.raises(ManagedSequenceError, match="segment_continuation"):
            _first_row(**overrides)


def _opening_authorization() -> Any:
    base = _authorization(continuation=True)
    first = replace(
        base.segments[0],
        join_policy=JOIN_CONTINUATION_V1,
        pin_frames=PIN_FRAMES,
        head_trim_frames=PIN_FRAMES,
    )
    return replace(
        base,
        segments=(first, base.segments[1]),
        opening_source_fingerprint=OPENING,
    )


def test_an_authorization_names_the_opening_video_exactly_when_segment_one_is_joined() -> None:
    authority = _opening_authorization()
    assert authority.to_wire()["opening_source_fingerprint"] == OPENING

    with pytest.raises(ManagedSequenceError, match="opening_source"):
        replace(authority, opening_source_fingerprint=None)
    with pytest.raises(ManagedSequenceError, match="opening_source"):
        replace(_authorization(continuation=True), opening_source_fingerprint=OPENING)
    with pytest.raises(ManagedSequenceError):
        replace(authority, opening_source_fingerprint="sha256:xyz")
    assert "opening_source_fingerprint" not in _authorization(continuation=True).to_wire()


def _started_opening_sequence() -> ManagedSequenceV1:
    authority = _opening_authorization()
    sequence = authorize_managed_sequence(authority, now=10.0)
    return start_managed_sequence(sequence, _v3(authority, ContinuationReadiness(True)), now=20.0)


def _prepare_first(sequence: ManagedSequenceV1, **overrides: Any) -> PreparedManagedSequenceChildV1:
    values: dict[str, Any] = {
        "segment_id": "segment.1",
        "expected_revision": sequence.revision,
        "materialization_receipt_fingerprint": (
            sequence.authorization.segments[0].materialization_receipt_fingerprint
        ),
        "predecessor_terminal_fingerprint": None,
        "request_id": "prepare.segment.1",
    }
    values.update(overrides)
    return prepare_sequence_child(sequence, **values)


def test_the_opening_video_stands_in_for_segment_ones_predecessor_evidence() -> None:
    prepared = _prepare_first(_started_opening_sequence())
    assert prepared.execution.join_policy == JOIN_CONTINUATION_V1
    assert prepared.execution.predecessor_terminal_fingerprint == OPENING


def test_a_request_never_names_segment_ones_evidence_and_never_degrades_it() -> None:
    sequence = _started_opening_sequence()
    with pytest.raises(ManagedSequenceError, match="predecessor_evidence"):
        _prepare_first(sequence, predecessor_terminal_fingerprint=OPENING)
    with pytest.raises(ManagedSequenceError, match="degraded_join_not_continuous"):
        _prepare_first(sequence, degraded_join_reason=DEGRADED_JOIN_REASONS[0])
