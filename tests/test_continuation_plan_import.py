"""A continuous join through the product's own proposal, wire, import and authorization chain.

The builder emits the join itself (F4): one long shot of a T2VA plan, split at 5 and 10 s, joins
segments 2 and 3, and a storyboard that changes shot at both boundaries stays a cut plan. Earlier
these tests wrote the three join members onto a cut plan by hand, because no builder emitted a join;
a hand-written join is now refused, since its prompt is rendered on the shown clock (F6) and its
boundary may sit at a shot change. Everything is the product's own code: the builder, the V2
proposal wire, the planning service, the importer, the authority validator and the authorization
builder. Two defects of the first continuation commit sat on this seam and no test reached it: the
validator still demanded CUT for every successor while the importer declared PREDECESSOR for a
join, and a joined V2 proposal could not be read back from its own wire.
"""

from __future__ import annotations

from dataclasses import fields
from typing import Any

import pytest
from test_m26_03_planning_service import action, environment, prepared_proposal, selectors
from test_production_storyboard import _admit_rows, _context, _rows

from comfyui_h3_context.adapters.managed_sequence_service import (
    build_managed_sequence_authorization,
)
from comfyui_h3_context.core.managed_sequence import GenerationAccelerationV1, GroupAccelerationV1
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_import import ProductionAutomaticPlanAuthorityV2
from comfyui_h3_context.core.production_storyboard import (
    ProductionStoryboardAdmissionV2,
    ProductionStoryboardError,
    SegmentationProposalV1,
    SegmentationProposalV2,
    StoryboardShotV1,
    build_segmentation_proposal,
)
from comfyui_h3_context.core.segment_workspace import SegmentRelationKind
from comfyui_h3_context.core.sequence_continuation import (
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    PIN_FRAMES,
)

SECONDS = (5, 5, 5)


def _long_shot() -> tuple[StoryboardShotV1, ...]:
    """One shot across the whole plan, with no dialogue, so both boundaries fall inside it."""

    return (StoryboardShotV1("shot_1", 1, 0, sum(SECONDS) * 1000, "A sphere rolls on."),)


def _built_plan(*, joined: bool) -> SegmentationProposalV2:
    context = _context(target=sum(SECONDS), policy=SegmentationPolicyV1.FIXED_5)
    admission = _admit_rows(context, _long_shot() if joined else _rows(SECONDS))
    assert isinstance(admission, ProductionStoryboardAdmissionV2)
    proposal = build_segmentation_proposal(context, admission)
    assert type(proposal) is SegmentationProposalV2
    assert [item.duration.requested_milliseconds for item in proposal.segments] == [5000] * 3
    return proposal


def test_a_v2_proposal_with_continuous_joins_reads_back_from_its_own_wire() -> None:
    joined = _built_plan(joined=True)

    assert [item.join_policy for item in joined.segments] == [
        JOIN_CUT,
        JOIN_CONTINUATION_V1,
        JOIN_CONTINUATION_V1,
    ]
    assert SegmentationProposalV2.from_wire(joined.to_wire()) == joined


def test_a_cut_proposal_still_reads_back_and_the_v1_class_still_refuses_a_join() -> None:
    plain = _built_plan(joined=False)
    assert [item.join_policy for item in plain.segments] == [JOIN_CUT] * 3
    assert SegmentationProposalV2.from_wire(plain.to_wire()) == plain

    joined = _built_plan(joined=True)
    base = {member.name: getattr(joined, member.name) for member in fields(SegmentationProposalV1)}
    with pytest.raises(ProductionStoryboardError, match="segmentation_proposal_segments"):
        SegmentationProposalV1(**base)


def test_a_corrupted_joined_wire_is_refused_by_its_flags_and_its_fingerprint() -> None:
    wire = _built_plan(joined=True).to_wire()
    for member in ("importable", "startable"):
        forged = {**wire, member: not wire[member]}
        with pytest.raises(
            ProductionStoryboardError, match="segmentation_proposal_capability_flags"
        ):
            SegmentationProposalV2.from_wire(forged)
    with pytest.raises(ProductionStoryboardError, match="proposal_semantic_fingerprint"):
        SegmentationProposalV2.from_wire({**wire, "fingerprint": "sha256:" + "0" * 64})


def _imported_chain(*, joined: bool) -> tuple[Any, Any]:
    service, _sidebar, production, _source, prepare, _clock = environment()
    prepare = {**prepare, "target_seconds": sum(SECONDS), "policy": "fixed_5"}
    # The service builds the join itself from the reviewed rows: one long shot joins both
    # boundaries, three shots that change at both boundaries keep them cuts.
    rows = (
        (StoryboardShotV1("reviewed_1", 1, 0, sum(SECONDS) * 1000, "A sphere rolls on."),)
        if joined
        else tuple(
            StoryboardShotV1(
                f"reviewed_{ordinal}", ordinal, start * 1000, (start + 5) * 1000, "A sphere."
            )
            for ordinal, start in enumerate((0, 5, 10), start=1)
        )
    )
    _prepared, proposed = prepared_proposal(service, prepare, reviewed_rows=rows)
    imported: dict[str, Any] = service.dispatch(
        action(
            "import_plan",
            {**selectors(proposed), "proposal_id": proposed["proposal"]["proposal_id"]},
            "import",
        )
    ).to_wire()
    authority = production.claim_automatic_plan_authority(
        prepare["workspace_handle"],
        expected_workspace_revision=imported["workspace_revision"],
        expected_workspace_fingerprint=imported["workspace_fingerprint"],
        expected_plan_fingerprint=imported["plan_fingerprint"],
    )
    assert isinstance(authority, ProductionAutomaticPlanAuthorityV2)
    authorization = build_managed_sequence_authorization(
        authority,
        sequence_id="managed.sequence.import",
        generation_plan_fingerprint="sha256:" + "7" * 64,
        compiler_fingerprint="sha256:" + "8" * 64,
        host_capability_fingerprint=authority.materialization_receipts[0].capability_fingerprint,
        generation_acceleration=GenerationAccelerationV1(
            image_to_video=GroupAccelerationV1("lightning", 6)
        ),
    )
    return authority, authorization


def test_the_importer_and_the_authority_validator_agree_on_a_continuous_join() -> None:
    authority, authorization = _imported_chain(joined=True)

    segments = authority.workspace.segments
    assert [row.relation for row in segments] == [
        SegmentRelationKind.INDEPENDENT,
        SegmentRelationKind.PREDECESSOR,
        SegmentRelationKind.PREDECESSOR,
    ]
    assert [row.predecessor_segment_id for row in segments] == [
        None,
        segments[0].segment_id,
        segments[1].segment_id,
    ]
    assert [type(item).__name__ for item in authority.cut_boundary_receipts] == [
        "ProductionContinuationBoundaryReceiptV1"
    ] * 2
    assert [row.join_policy for row in authorization.segments] == [
        JOIN_CUT,
        JOIN_CONTINUATION_V1,
        JOIN_CONTINUATION_V1,
    ]
    assert [(row.pin_frames, row.head_trim_frames) for row in authorization.segments] == [
        (0, 0),
        (PIN_FRAMES, PIN_FRAMES),
        (PIN_FRAMES, PIN_FRAMES),
    ]


def test_a_cut_plan_keeps_its_cut_declarations_and_receipts() -> None:
    authority, authorization = _imported_chain(joined=False)

    assert [row.relation for row in authority.workspace.segments] == [
        SegmentRelationKind.INDEPENDENT,
        SegmentRelationKind.CUT,
        SegmentRelationKind.CUT,
    ]
    assert [row.predecessor_segment_id for row in authority.workspace.segments] == [None] * 3
    assert [type(item).__name__ for item in authority.cut_boundary_receipts] == [
        "ProductionCutBoundaryReceiptV1"
    ] * 2
    assert [row.join_policy for row in authorization.segments] == [JOIN_CUT] * 3
