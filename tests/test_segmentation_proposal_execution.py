"""A proposal that says how it runs, kept apart from what it was planned from.

A plan that executes as Ref2VA is stored as a third proposal version: the second version
unchanged, plus the execution descriptor. A reader without it refuses the new bytes, and a stored
second-version proposal keeps its own.
"""

from __future__ import annotations

from dataclasses import replace
from itertools import pairwise
from typing import cast

import pytest
from test_production_storyboard import _admit_rows, _context

from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_storyboard import (
    SEGMENTATION_PROPOSAL_V3_SCHEMA,
    ProductionStoryboardAdmissionV2,
    ProductionStoryboardError,
    SegmentationProposalV2,
    SegmentationProposalV3,
    StoryboardShotV1,
    build_segmentation_proposal,
)
from comfyui_h3_context.core.sequence_execution import SequenceExecutionDescriptorV1

_PENDING = SequenceExecutionDescriptorV1.pending_text_only("sha256:" + "a" * 64)
_READY = _PENDING.adopt_card("sha256:" + "b" * 64)
_USER = SequenceExecutionDescriptorV1.user_references()


def _proposal(task_mode: TaskMode = TaskMode.T2VA) -> SegmentationProposalV2:
    edges = (0, 10_000, 15_000)
    texts = ("A red car follows the coast road.", "A lighthouse stands above the bay.")
    rows = tuple(
        StoryboardShotV1(
            shot_id=f"shot_{index + 1}",
            ordinal=index + 1,
            start_milliseconds=start,
            end_milliseconds=end,
            text=text,
        )
        for index, ((start, end), text) in enumerate(zip(pairwise(edges), texts, strict=True))
    )
    context = _context(target=15, policy=SegmentationPolicyV1.FIXED_5, task_mode=task_mode)
    admission = _admit_rows(context, rows)
    assert isinstance(admission, ProductionStoryboardAdmissionV2), admission
    proposal = build_segmentation_proposal(context, admission)
    assert isinstance(proposal, SegmentationProposalV2), proposal
    return proposal


@pytest.mark.parametrize("execution", [_PENDING, _READY])
def test_a_text_only_plan_with_a_descriptor_round_trips(
    execution: SequenceExecutionDescriptorV1,
) -> None:
    proposal = SegmentationProposalV3.over(_proposal(), execution)

    wire = proposal.to_wire()
    assert wire["schema"] == SEGMENTATION_PROPOSAL_V3_SCHEMA
    assert wire["execution"] == execution.to_wire()
    assert SegmentationProposalV3.from_wire(wire) == proposal


def test_a_plan_with_the_users_references_round_trips() -> None:
    proposal = SegmentationProposalV3.over(_proposal(TaskMode.REF2VA), _USER)

    assert SegmentationProposalV3.from_wire(proposal.to_wire()) == proposal


def test_the_descriptor_is_the_only_thing_added_to_the_stored_plan() -> None:
    before = _proposal()
    stored = before.to_wire()

    after = SegmentationProposalV3.over(before, _PENDING).to_wire()

    assert before.to_wire() == stored
    assert set(after) - set(stored) == {"execution"}
    assert {key for key in stored if stored[key] != after[key]} == {"schema", "fingerprint"}


def test_the_card_state_is_part_of_the_plans_identity() -> None:
    plan = _proposal()

    pending = SegmentationProposalV3.over(plan, _PENDING)
    ready = SegmentationProposalV3.over(plan, _READY)

    assert len({plan.fingerprint, pending.fingerprint, ready.fingerprint}) == 3


def test_a_reader_without_the_descriptor_refuses_the_new_bytes() -> None:
    wire = SegmentationProposalV3.over(_proposal(), _PENDING).to_wire()

    with pytest.raises(ProductionStoryboardError):
        SegmentationProposalV2.from_wire(wire)


def test_the_new_reader_does_not_invent_a_descriptor_for_a_stored_plan() -> None:
    with pytest.raises(ProductionStoryboardError):
        SegmentationProposalV3.from_wire(_proposal().to_wire())


@pytest.mark.parametrize(
    ("task_mode", "execution"),
    [
        (TaskMode.T2VA, _USER),
        (TaskMode.REF2VA, _PENDING),
        (TaskMode.REF2VA, _READY),
        (TaskMode.I2VA, _PENDING),
        (TaskMode.I2VA, _USER),
    ],
)
def test_the_origin_must_match_what_the_plan_was_made_from(
    task_mode: TaskMode, execution: SequenceExecutionDescriptorV1
) -> None:
    with pytest.raises(ProductionStoryboardError) as refused:
        SegmentationProposalV3.over(_proposal(task_mode), execution)

    assert str(refused.value) == "proposal_execution_plan_mode"


def test_a_plan_without_a_descriptor_object_is_refused() -> None:
    with pytest.raises(ProductionStoryboardError) as refused:
        SegmentationProposalV3.over(
            _proposal(), cast(SequenceExecutionDescriptorV1, _PENDING.to_wire())
        )

    assert str(refused.value) == "proposal_execution"


def test_a_descriptor_changed_in_storage_is_refused() -> None:
    wire = SegmentationProposalV3.over(_proposal(), _PENDING).to_wire()

    for changed in (_READY.to_wire(), {**_PENDING.to_wire(), "origin": "somewhere"}, None):
        with pytest.raises(ProductionStoryboardError):
            SegmentationProposalV3.from_wire({**wire, "execution": changed})


def test_a_later_revision_keeps_every_check() -> None:
    proposal = SegmentationProposalV3.over(_proposal(), _PENDING)

    later = replace(proposal, revision=proposal.revision + 1, execution=_READY)

    assert later.execution == _READY
    with pytest.raises(ProductionStoryboardError):
        replace(proposal, execution=_USER)
