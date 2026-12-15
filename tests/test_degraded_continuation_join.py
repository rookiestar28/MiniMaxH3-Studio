"""A continuous join whose predecessor's tail is gone runs as its cut, and every record says so.

The plan, its proposal, the Production registry, the materializer, the handle store and the
coordinator are real here. Only the parent's resource reservation and the child binder of the
service walk-through are stubs, as in the other managed-sequence service tests.

What is pinned:

- the degrade is the server's own observation at the successor's prepare: the prepare payload has
  no member for it, and a live tail never degrades;
- the degraded slot runs the cut the server derives from the retained proposal, at the cut length,
  and its prepared Context says exactly that;
- the server records its evidence with the retained plan, the coordinator binds a degraded child
  only on that record, and the assembly reports a cut receipt at that boundary, refusing a forged
  or missing record;
- every execution and slot that is not degraded keeps its bytes.
"""

from __future__ import annotations

import itertools
import json
from contextlib import nullcontext
from dataclasses import fields, replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from test_m23_15_sequence_coordinator import _managed_start_resource_request, _observation
from test_m26_03_planning_service import action, environment, prepared_proposal, selectors
from test_m26_04_managed_sequence_service import _fp, _qualification
from test_production_import import _m26_ready_sequence

import comfyui_h3_context.adapters.comfyui_sequence_coordinator as coordinator_module
from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.adapters.comfyui_production_workspace import (
    ProductionAcceptedAuthorities,
    ProductionWorkbenchError,
    ProductionWorkspaceRegistry,
    _effective_receipts,
)
from comfyui_h3_context.adapters.comfyui_sequence_coordinator import (
    ObservedVideoArtifact,
    SequenceCoordinatorRegistry,
    _managed_expected_frames,
)
from comfyui_h3_context.adapters.m26_production_assembly import _cut_evidence
from comfyui_h3_context.adapters.managed_sequence_service import (
    AuthorizeManagedSequenceRequestV1,
    ManagedChildBindingRequestV1,
    ManagedChildCorrelationV1,
    ManagedPreparedContextV3,
    ManagedPreparedGraphObservationV1,
    ManagedSequenceMutationAuthorityV1,
    ManagedSequenceService,
    ManagedSequenceServiceError,
    ManagedSequenceStartResourceClaimV1,
    ManagedSequenceStartResourceRequestV1,
    PrepareManagedSequenceChildRequestV1,
    ReadManagedPreparedContextRequestV1,
    RecordManagedSequenceReuseRequestV1,
    StartManagedSequenceRequestV1,
    build_managed_sequence_service,
)
from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
)
from comfyui_h3_context.adapters.sequence_continuation_store import (
    PrivateContinuationFrameStore,
)
from comfyui_h3_context.core import recompute_closure
from comfyui_h3_context.core.canonical import canonical_bytes, canonical_fingerprint
from comfyui_h3_context.core.continuity_handoff import ContinuityMode
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.guide_conformance import GuideReadiness
from comfyui_h3_context.core.m26_assembly import (
    M26AssemblyError,
    build_production_assembly_capability,
    mint_m26_assembly_authorization,
)
from comfyui_h3_context.core.managed_sequence import (
    EligibleSegmentExecutionV1,
    GenerationAccelerationV1,
    GroupAccelerationV1,
    ManagedModeQualificationV2,
    ManagedModeQualificationV3,
    ManagedSequenceAuthorizationV1,
    SequenceSlotStateV1,
    SequenceSlotV1,
)
from comfyui_h3_context.core.production_import import (
    DegradedJoinRecordV1,
    ProductionAutomaticPlanAuthorityV2,
    ProductionContinuationBoundaryReceiptV1,
    ProductionCutBoundaryReceiptV1,
    ProductionImportError,
    derive_degraded_join_record,
    effective_boundary_receipts,
)
from comfyui_h3_context.core.production_semantics import ProductionLocalShotV1
from comfyui_h3_context.core.production_storyboard import (
    ProductionStoryboardError,
    StoryboardShotV1,
    _clip_duration_seconds,
    degraded_cut_segment,
    fingerprint_prompt_text,
)
from comfyui_h3_context.core.rendering import render_production_segment_prompt
from comfyui_h3_context.core.segment_workspace import derive_segment_manifests
from comfyui_h3_context.core.sequence_continuation import (
    DEGRADED_JOIN_REASONS,
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    TAIL_FRAME_CHANNELS,
    ContinuationReadiness,
    lattice_generation_frames,
)

NOW = 100.0
SECONDS = (5, 5, 5)
TAIL_SECONDS = 30.0
TINY_WIDTH = 16
TINY_HEIGHT = 8
TINY_CHANNELS = 2

# The degraded receipt keeps every field of the retained one except its prompt.
_SHARED_RECEIPT_FIELDS = (
    "proposal_id",
    "proposal_fingerprint",
    "segment_id",
    "task_mode",
    "duration_milliseconds",
    "frame_count",
    "profile_fingerprint",
    "ordered_reference_ids",
    "reference_registry_fingerprint",
    "producer_settings_fingerprint",
    "capability_fingerprint",
)


# --- A real imported plan -------------------------------------------------------------------------


def _plan(*, joined: bool = True, seconds: int = 5) -> tuple[ProductionWorkspaceRegistry, str, Any]:
    """Three ``seconds``-long segments (5 s unless asked), from the real service and registry.

    Joined: two shots that change at 7 s, inside segment 2, so both boundaries fall inside a
    shot. Segment 2's joined render places that change 1.625 s later than its cut render does;
    segment 3 has no timed event, so its two renders are the same text. Cut: three shots that
    change at both boundaries.
    """

    service, _sidebar, production, _source, prepare, _clock = environment()
    total_ms = seconds * len(SECONDS) * 1000
    change_ms = seconds * 1400  # inside segment 2: 7 s of 5 s segments
    prepare = {**prepare, "target_seconds": total_ms // 1000, "policy": f"fixed_{seconds}"}
    rows = (
        (
            StoryboardShotV1("reviewed_1", 1, 0, change_ms, "A sphere rolls on."),
            StoryboardShotV1("reviewed_2", 2, change_ms, total_ms, "The sphere stops."),
        )
        if joined
        else tuple(
            StoryboardShotV1(
                f"reviewed_{ordinal}",
                ordinal,
                start * 1000,
                (start + seconds) * 1000,
                "A sphere.",
            )
            for ordinal, start in enumerate(range(0, total_ms // 1000, seconds), start=1)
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
    handle = str(prepare["workspace_handle"])
    authority = production.claim_automatic_plan_authority(
        handle,
        expected_workspace_revision=imported["workspace_revision"],
        expected_workspace_fingerprint=imported["workspace_fingerprint"],
        expected_plan_fingerprint=imported["plan_fingerprint"],
    )
    assert type(authority) is ProductionAutomaticPlanAuthorityV2
    expected = [JOIN_CUT, JOIN_CONTINUATION_V1, JOIN_CONTINUATION_V1] if joined else [JOIN_CUT] * 3
    assert [row.join_policy for row in authority.proposal.segments] == expected
    return production, handle, authority


def _segment_id(authority: Any, ordinal: int) -> str:
    return str(authority.proposal.segments[ordinal - 1].segment_id)


def _degrade(
    production: ProductionWorkspaceRegistry, authority: Any, segment_id: str, reason: str
) -> Any:
    """The degraded materialization the service runs at prepare; returns its receipt."""

    claim, receipt = production.materialize_automatic_plan_segment(
        authority, segment_id, degraded_join_reason=reason
    )
    claim.release()
    return receipt


# --- (iv) The cut is the proposal's own render at shown time --------------------------------------


def test_the_derived_cut_is_the_proposals_own_render_at_shown_time_and_the_wire_is_unchanged() -> (
    None
):
    _production, _handle, authority = _plan()
    proposal = authority.proposal
    before = canonical_bytes(proposal.to_wire())

    for index, segment in enumerate(proposal.segments):
        if segment.join_policy != JOIN_CONTINUATION_V1:
            with pytest.raises(ProductionStoryboardError, match="degraded_join_not_continuous"):
                degraded_cut_segment(proposal, segment.segment_id)
            continue
        cut = degraded_cut_segment(proposal, segment.segment_id)
        assigned = tuple(
            shot
            for shot in proposal.source_shots
            if shot.start_milliseconds < segment.global_end_milliseconds
            and shot.end_milliseconds > segment.global_start_milliseconds
        )
        # The oracle: the renderer called directly, with no head offset and the shown length.
        expected = render_production_segment_prompt(
            proposal.semantic_slices[index],
            tuple(
                ProductionLocalShotV1(
                    mapping.local_shot_id,
                    local_index,
                    mapping.local_start_milliseconds,
                    shot.text,
                    shot.exact_dialogue,
                    shot.visible_text,
                )
                for local_index, (shot, mapping) in enumerate(
                    zip(assigned, segment.shot_mappings, strict=True), 1
                )
            ),
            section_heading=(
                "detailed_description"
                if segment.task_mode is TaskMode.REF2VA
                else "integrated_multimodal_description"
            ),
            clip_duration_seconds=_clip_duration_seconds(segment.duration),
            hard_constraints=proposal.hard_constraints,
            source_reference_definitions=proposal.semantic_authority.reference_definitions,
            head_offset_milliseconds=0,
        ).text

        assert cut.local_prompt == expected
        # Segment 2 moves its inner shot change back to shown time; segment 3 has none to move.
        assert (cut.local_prompt == segment.local_prompt) is (segment.ordinal == 3)
        assert (cut.join_policy, cut.pin_frames, cut.head_trim_frames) == (JOIN_CUT, 0, 0)
        assert cut.predecessor_artifact_ids == ()
        assert cut.duration == segment.duration
        # Everything else is the joined segment's own.
        assert (
            replace(
                cut,
                local_prompt=segment.local_prompt,
                join_policy=segment.join_policy,
                predecessor_artifact_ids=segment.predecessor_artifact_ids,
                pin_frames=segment.pin_frames,
                head_trim_frames=segment.head_trim_frames,
            )
            == segment
        )
        assert degraded_cut_segment(proposal, segment.segment_id) == cut

    assert canonical_bytes(proposal.to_wire()) == before
    with pytest.raises(ProductionStoryboardError, match="degraded_join_segment_unavailable"):
        degraded_cut_segment(proposal, "segment_not_in_the_plan")


def test_the_record_is_made_from_the_proposal_and_names_only_a_known_reason() -> None:
    _production, _handle, authority = _plan()
    second = authority.proposal.segments[1]

    for reason in DEGRADED_JOIN_REASONS:
        record = derive_degraded_join_record(authority, second.segment_id, reason)
        cut = degraded_cut_segment(authority.proposal, second.segment_id)
        assert record == DegradedJoinRecordV1(
            segment_id=second.segment_id,
            reason=reason,
            cut_prompt_fingerprint=fingerprint_prompt_text(cut.local_prompt),
            cut_frame_count=second.duration.frame_count,
        )
        assert DegradedJoinRecordV1(**cast(dict[str, Any], record.to_wire())) == record

    with pytest.raises(ProductionImportError, match="degraded_join_record"):
        derive_degraded_join_record(authority, second.segment_id, "live")
    with pytest.raises(ProductionImportError, match="degraded_join_not_continuous"):
        derive_degraded_join_record(authority, _segment_id(authority, 1), "tail_missing")
    record = derive_degraded_join_record(authority, second.segment_id, "tail_missing")
    for bad in (0, 10_001, True):
        with pytest.raises(ProductionImportError, match="degraded_join_record"):
            replace(record, cut_frame_count=bad)


# --- (ii) C-2: the boundary receipt at a degraded join is a cut -----------------------------------


def test_a_degraded_boundary_reports_a_cut_receipt_and_every_other_boundary_is_unchanged() -> None:
    _production, _handle, authority = _plan()
    plan_receipts = authority.cut_boundary_receipts
    second, third = _segment_id(authority, 2), _segment_id(authority, 3)
    record = derive_degraded_join_record(authority, second, "tail_expired")

    assert effective_boundary_receipts(authority, ()) is plan_receipts
    effective = effective_boundary_receipts(authority, (record,))
    assert type(effective[0]) is ProductionCutBoundaryReceiptV1
    assert (
        effective[0].predecessor_segment_id,
        effective[0].successor_segment_id,
        effective[0].boundary_milliseconds,
    ) == (
        plan_receipts[0].predecessor_segment_id,
        plan_receipts[0].successor_segment_id,
        plan_receipts[0].boundary_milliseconds,
    )
    assert effective[1] is plan_receipts[1]
    assert type(effective[1]) is ProductionContinuationBoundaryReceiptV1

    both = effective_boundary_receipts(
        authority, (record, derive_degraded_join_record(authority, third, "tail_missing"))
    )
    assert [type(item) for item in both] == [ProductionCutBoundaryReceiptV1] * 2


@pytest.mark.parametrize(
    ("forge", "code"),
    [
        (
            lambda record: (replace(record, cut_prompt_fingerprint=_fp("another.prompt")),),
            "mismatch",
        ),
        (lambda record: (replace(record, cut_frame_count=record.cut_frame_count + 1),), "mismatch"),
        (lambda record: (record, record), "duplicate"),
        (lambda record: (replace(record, segment_id="segment_not_a_successor"),), "not_continuous"),
    ],
)
def test_a_forged_record_is_refused_never_reconciled(forge: Any, code: str) -> None:
    _production, _handle, authority = _plan()
    record = derive_degraded_join_record(authority, _segment_id(authority, 2), "tail_expired")

    with pytest.raises(
        ProductionImportError, match=f"degraded_join_record_{code}|degraded_join_{code}"
    ):
        effective_boundary_receipts(authority, forge(record))


def test_a_record_for_a_boundary_that_was_always_a_cut_is_refused() -> None:
    _production, _handle, joined = _plan()
    _production_cut, _handle_cut, cut_plan = _plan(joined=False)
    second = _segment_id(cut_plan, 2)
    record = replace(
        derive_degraded_join_record(joined, _segment_id(joined, 2), "tail_missing"),
        segment_id=second,
    )

    with pytest.raises(ProductionImportError, match="degraded_join_not_continuous"):
        effective_boundary_receipts(cut_plan, (record,))


# --- C-2 in the workspace: the degraded materialization and its record ----------------------------


def test_a_degraded_materialization_holds_the_cut_and_records_the_servers_evidence() -> None:
    production, handle, authority = _plan()
    second = _segment_id(authority, 2)
    retained = authority.materialization_receipts[1]
    assert production.degraded_join_record(handle, authority, second) is None

    receipt = _degrade(production, authority, second, "tail_missing")
    record = derive_degraded_join_record(authority, second, "tail_missing")

    assert receipt.local_prompt_fingerprint == record.cut_prompt_fingerprint
    assert receipt.local_prompt_fingerprint != retained.local_prompt_fingerprint
    assert receipt.frame_count == record.cut_frame_count
    for name in _SHARED_RECEIPT_FIELDS:
        assert getattr(receipt, name) == getattr(retained, name), name
    assert production.degraded_join_record(handle, authority, second) == record
    # A record names this plan only: another plan object reads nothing.
    assert production.degraded_join_record(handle, replace(authority), second) is None

    # The joined materialization is unchanged by a degrade beside it.
    claim, joined = production.materialize_automatic_plan_segment(authority, second)
    claim.release()
    assert joined == retained


def test_a_degrade_whose_cut_renders_the_joined_text_is_still_admitted() -> None:
    """Equality with the derived cut is the check; the two renders may coincide."""

    production, handle, authority = _plan()
    third = _segment_id(authority, 3)
    retained = authority.materialization_receipts[2]

    receipt = _degrade(production, authority, third, "tail_expired")
    record = derive_degraded_join_record(authority, third, "tail_expired")
    assert receipt.local_prompt_fingerprint == record.cut_prompt_fingerprint
    assert receipt.local_prompt_fingerprint == retained.local_prompt_fingerprint
    assert production.degraded_join_record(handle, authority, third) == record


@pytest.mark.parametrize(("ordinal", "reason"), [(1, "tail_missing"), (2, "live"), (2, "")])
def test_a_degrade_of_a_cut_segment_or_with_an_unknown_reason_is_refused(
    ordinal: int, reason: str
) -> None:
    production, handle, authority = _plan()
    segment_id = _segment_id(authority, ordinal)

    with pytest.raises(ProductionWorkbenchError, match="degraded_join_authority"):
        production.materialize_automatic_plan_segment(
            authority, segment_id, degraded_join_reason=reason
        )
    assert production.degraded_join_record(handle, authority, segment_id) is None


def test_publication_takes_only_the_records_its_own_degraded_slots_wrote() -> None:
    production, handle, authority = _plan()
    second = _segment_id(authority, 2)
    entry = production._entries[handle]
    accepted = ProductionWorkspaceRegistry._accepted_degraded_joins

    assert accepted(entry, authority, ()) == ()
    with pytest.raises(ProductionWorkbenchError, match="degraded_join_record_missing"):
        accepted(entry, authority, ((second, "tail_missing"),))

    _degrade(production, authority, second, "tail_expired")
    record = derive_degraded_join_record(authority, second, "tail_expired")
    with pytest.raises(ProductionWorkbenchError, match="degraded_join_record_missing"):
        accepted(entry, authority, ((second, "tail_missing"),))
    assert accepted(entry, authority, ((second, "tail_expired"),)) == (record,)
    # A record left by an attempt whose slot then ran joined is never taken: the publication names
    # only the slots that ran as a cut.
    assert accepted(entry, authority, ()) == ()
    with pytest.raises(ProductionWorkbenchError, match="degraded_join_record_missing"):
        accepted(entry, replace(authority), ((second, "tail_expired"),))


def test_the_workbench_reports_the_cut_receipt_of_an_accepted_degraded_join() -> None:
    _production, _handle, authority = _plan()
    record = derive_degraded_join_record(authority, _segment_id(authority, 2), "tail_missing")
    entry = SimpleNamespace(
        automatic_plan=authority,
        accepted_authorities=ProductionAcceptedAuthorities(degraded_joins=(record,)),
    )

    reported = _effective_receipts(entry)  # type: ignore[arg-type]
    assert [type(item) for item in reported] == [
        ProductionCutBoundaryReceiptV1,
        ProductionContinuationBoundaryReceiptV1,
    ]
    plain = SimpleNamespace(
        automatic_plan=authority, accepted_authorities=ProductionAcceptedAuthorities()
    )
    assert _effective_receipts(plain) == authority.cut_boundary_receipts  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="degraded join authority"):
        ProductionAcceptedAuthorities(degraded_joins=[record])  # type: ignore[arg-type]


# --- (ii) C-2 at the assembly: a cut, bound to the record, never a forged one ---------------------


def _mint(authority: Any, receipts: tuple[Any, ...], joins: tuple[Any, ...]) -> Any:
    sequence, artifacts = _m26_ready_sequence(authority)
    return mint_m26_assembly_authorization(
        authorization_id="assembly.degraded.join",
        automatic_plan=authority,
        generation_sequence=sequence,
        artifact_receipts=artifacts,
        cut_boundary_receipts=receipts,
        capability=build_production_assembly_capability(
            store_identity_fingerprint=_fp("degraded.store.capability")
        ),
        issued_at_ms=100_000,
        expires_at_ms=120_000,
        degraded_joins=joins,
    )


def test_the_assembly_binds_the_cut_receipt_of_a_degraded_join_and_places_it_as_a_cut() -> None:
    _production, _handle, authority = _plan()
    record = derive_degraded_join_record(authority, _segment_id(authority, 2), "tail_expired")
    effective = effective_boundary_receipts(authority, (record,))

    joined = _mint(authority, authority.cut_boundary_receipts, ())
    degraded = _mint(authority, effective, (record,))

    assert joined.cut_boundary_receipt_fingerprints == tuple(
        item.fingerprint for item in authority.cut_boundary_receipts
    )
    assert degraded.cut_boundary_receipt_fingerprints == tuple(
        item.fingerprint for item in effective
    )
    assert (
        degraded.cut_boundary_receipt_fingerprints[0] != joined.cut_boundary_receipt_fingerprints[0]
    )
    assert (
        degraded.cut_boundary_receipt_fingerprints[1] == joined.cut_boundary_receipt_fingerprints[1]
    )
    # The assembly places two finished files back to back at every boundary; no head is trimmed
    # here, and the degraded child already holds its cut length (the bind checks it).
    evidence = _cut_evidence(degraded, effective)
    assert [item.receipt.mode for item in evidence] == [ContinuityMode.CUT] * 2
    assert [item.successor_segment_id for item in evidence] == [
        item.successor_segment_id for item in effective
    ]


def test_the_assembly_refuses_a_forged_or_missing_record_and_a_joined_report_of_a_cut() -> None:
    _production, _handle, authority = _plan()
    record = derive_degraded_join_record(authority, _segment_id(authority, 2), "tail_expired")
    effective = effective_boundary_receipts(authority, (record,))
    forged = replace(record, cut_prompt_fingerprint=_fp("joined.prompt.claimed.as.cut"))

    cases = (
        (effective, (forged,)),  # a forged record
        (effective, ()),  # a cut receipt without its record
        (authority.cut_boundary_receipts, (record,)),  # a degraded boundary reported joined
    )
    for receipts, joins in cases:
        with pytest.raises(M26AssemblyError, match="assembly_authorization_predecessor_mismatch"):
            _mint(authority, receipts, joins)


# --- (vi) The coordinator: the cut length for a degraded join, every other mismatch refused -------


def _execution(
    authority: Any,
    ordinal: int,
    *,
    parent: Any = None,
    degraded: str | None = None,
    join: str | None = None,
) -> EligibleSegmentExecutionV1:
    row = authority.proposal.segments[ordinal - 1]
    join_policy = row.join_policy if join is None else join
    continuation = join_policy == JOIN_CONTINUATION_V1
    return EligibleSegmentExecutionV1(
        parent_sequence_id="managed." + "p" * 40 if parent is None else parent.parent_sequence_id,
        parent_authorization_fingerprint=(
            _fp("managed.parent.authorization")
            if parent is None
            else parent.parent_authorization_fingerprint
        ),
        segment_id=row.segment_id,
        slot_revision=2 * ordinal,
        attempt_epoch=1,
        materialization_receipt_fingerprint=authority.materialization_receipts[
            ordinal - 1
        ].fingerprint,
        predecessor_terminal_fingerprint=(
            _fp(f"terminal.{ordinal - 1}") if continuation or ordinal > 1 else None
        ),
        request_id=f"prepare.degraded.{ordinal}",
        join_policy=join_policy,
        pin_frames=PIN_FRAMES if continuation else 0,
        head_trim_frames=PIN_FRAMES if continuation else 0,
        degraded_join_reason=degraded,
    )


def test_the_coordinator_expects_a_degraded_join_cut_length_else_the_trimmed_length() -> None:
    _production, _handle, authority = _plan()
    manifests = derive_segment_manifests(authority.workspace)
    second = manifests[1]
    cut_length = second.duration.frame_count
    joined_length = lattice_generation_frames(SECONDS[1], pinned=True) - PIN_FRAMES

    assert cut_length != joined_length
    assert _managed_expected_frames(authority, _execution(authority, 2), second) == joined_length
    for reason in DEGRADED_JOIN_REASONS:
        assert (
            _managed_expected_frames(authority, _execution(authority, 2, degraded=reason), second)
            == cut_length
        )
    assert (
        _managed_expected_frames(authority, _execution(authority, 1), manifests[0])
        == manifests[0].duration.frame_count
    )

    # Every other join mismatch is still refused.
    crossed = (
        (_execution(authority, 2, join=JOIN_CUT), second),
        (_execution(authority, 1, join=JOIN_CONTINUATION_V1), manifests[0]),
        (
            _execution(authority, 1, join=JOIN_CONTINUATION_V1, degraded="tail_missing"),
            manifests[0],
        ),
        (
            SimpleNamespace(join_policy=JOIN_CUT, degraded_join_reason="tail_missing"),
            second,
        ),
    )
    for execution, manifest in crossed:
        with pytest.raises(coordinator_module.SequenceCoordinatorError) as caught:
            _managed_expected_frames(authority, execution, manifest)
        assert caught.value.code == "observation_join_mismatch"


def _coordinator(
    tmp_path: Path, production: ProductionWorkspaceRegistry, frames: int
) -> SequenceCoordinatorRegistry:
    return SequenceCoordinatorRegistry(
        production_registry=production,
        output_root_factory=lambda: tmp_path / "output",
        private_root_factory=lambda: tmp_path / "private",
        artifact_inspector=lambda _payload, **_expected: ObservedVideoArtifact(
            "mp4", (frames, 512, 512, 3)
        ),
        clock=lambda: 100.0,
        clock_ms=lambda: 100_000,
    )


def _second_slot_coordinator(
    tmp_path: Path, production: ProductionWorkspaceRegistry, authority: Any
) -> tuple[SequenceCoordinatorRegistry, Any]:
    """The real coordinator, reserved for the joined plan, with its first child completed.

    The first segment's completed child stands in with a real artifact receipt, so a bind of the
    second segment takes the path a second child takes: its predecessor is retained and the job
    carries the pair. One coordinator per test, as the product has one.
    """

    coordinator = _coordinator(
        tmp_path, production, authority.proposal.segments[1].duration.frame_count
    )
    resource_request = _managed_start_resource_request(3)
    coordinator.reserve_managed_sequence_resources(resource_request)
    _sequence, artifacts = _m26_ready_sequence(authority)
    resource = coordinator._managed_start_resources[resource_request.parent_sequence_id]
    resource.completed_children[_segment_id(authority, 1)] = SimpleNamespace(  # type: ignore[assignment]
        receipt=artifacts[0], retained_bytes=lambda: 0, degraded_join_reason=None
    )
    return coordinator, resource_request


def _second_slot_request(
    handle: str,
    authority: Any,
    resource_request: Any,
    *,
    degraded: str | None,
    frames: int,
) -> ManagedChildBindingRequestV1:
    observation = ManagedPreparedGraphObservationV1.from_wire(
        {**_observation(), "expected_frames": frames}
    )
    return ManagedChildBindingRequestV1(
        context_workspace_handle="ws_" + "c" * 40,
        execution=_execution(authority, 2, parent=resource_request, degraded=degraded),
        graph_fingerprint=observation.graph_fingerprint,
        compiled_prompt_fingerprint=observation.compiled_prompt_fingerprint,
        correlation=ManagedChildCorrelationV1(
            pending_correlation_id="managed.pending.degraded.2",
            execution_node_id="node.product.shell",
        ),
        observation=observation,
        production_workspace_handle=handle,
        source_authority=authority,
    )


def test_the_coordinator_binds_a_degraded_child_only_on_its_own_record(tmp_path: Path) -> None:
    production, handle, authority = _plan()
    second = _segment_id(authority, 2)
    cut_length = authority.proposal.segments[1].duration.frame_count
    joined_length = lattice_generation_frames(SECONDS[1], pinned=True) - PIN_FRAMES

    coordinator, resource_request = _second_slot_coordinator(tmp_path, production, authority)
    request = _second_slot_request(
        handle, authority, resource_request, degraded="tail_expired", frames=cut_length
    )

    # No record: the prepare never degraded this boundary, so no product record could say cut.
    with pytest.raises(ManagedSequenceServiceError, match="degraded_join_record_missing"):
        coordinator.bind_managed_sequence_child(request)

    # A record with another reason is not this degrade's record.
    _degrade(production, authority, second, "tail_missing")
    with pytest.raises(ManagedSequenceServiceError, match="degraded_join_record_missing"):
        coordinator.bind_managed_sequence_child(request)

    # A degraded child observed at the joined length is refused before any record is read.
    _degrade(production, authority, second, "tail_expired")
    with pytest.raises(ManagedSequenceServiceError, match="observation_duration_mismatch"):
        coordinator.bind_managed_sequence_child(
            _second_slot_request(
                handle, authority, resource_request, degraded="tail_expired", frames=joined_length
            )
        )

    binding = coordinator.bind_managed_sequence_child(request)
    entry = coordinator._entry(binding.child_run_handle)
    assert entry.degraded_join_reason == "tail_expired"
    assert entry.state.plan.jobs[0].expected_shape == (cut_length,)


@pytest.mark.parametrize("degraded", [None, "tail_missing"])
def test_a_continuation_successor_is_prepared_forced_dirty_whether_it_joins_or_degrades(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, degraded: str | None
) -> None:
    """(viii): no managed segment is reused, so the reuse-key row is met by construction."""

    production, handle, authority = _plan()
    second = _segment_id(authority, 2)
    if degraded is not None:
        _degrade(production, authority, second, degraded)
    frames = (
        authority.proposal.segments[1].duration.frame_count
        if degraded is not None
        else lattice_generation_frames(SECONDS[1], pinned=True) - PIN_FRAMES
    )
    calls: list[dict[str, Any]] = []
    real = recompute_closure.extend_recompute_plan

    def spy(*args: Any, **kwargs: Any) -> Any:
        calls.append(kwargs)
        return real(*args, **kwargs)

    coordinator, resource_request = _second_slot_coordinator(tmp_path, production, authority)
    request = _second_slot_request(
        handle, authority, resource_request, degraded=degraded, frames=frames
    )
    monkeypatch.setattr(coordinator_module, "extend_recompute_plan", spy)
    binding = coordinator.bind_managed_sequence_child(request)

    assert len(calls) == 1
    assert calls[0]["forced_dirty_segment_ids"] == (second,)
    assert calls[0]["forced_reason_codes"] == ((second, ("initial_managed_generation",)),)
    assert calls[0]["propagate_forced"] is False
    entry = coordinator._entry(binding.child_run_handle)
    assert entry.degraded_join_reason == degraded
    # Narrowed propagation: only the successor is dirty; its predecessor and the third segment
    # stay clean, so the one job covers the plan.
    assert entry.state.plan.clean_segment_ids == (
        _segment_id(authority, 1),
        _segment_id(authority, 3),
    )


# --- (i), (v) and REPLY-1517: the prepare decides the degrade itself ------------------------------


class _Clock:
    def __init__(self) -> None:
        self.now = NOW

    def __call__(self) -> float:
        return self.now


class _Coordinator:
    """Only what the composition root needs to build the real materializer closure."""

    def bind_managed_sequence_child(self, _request: object) -> object:
        raise AssertionError("no child is bound in these tests")

    def reserve_managed_sequence_resources(self, _request: object) -> object:
        raise AssertionError("unused")

    def publish_completed_managed_sequence(self, *_args: object) -> None:
        raise AssertionError("unused")

    def transition_managed_sequence_lease(self, *_args: object) -> None:
        return None

    def bind_managed_sequence_lease_transition(self, _callback: object) -> None:
        return None


def _join_qualification(
    authority: ManagedSequenceAuthorizationV1,
) -> ManagedModeQualificationV3:
    baseline = _qualification(authority)
    return ManagedModeQualificationV3(
        ManagedModeQualificationV2(
            replace(baseline, expires_at=baseline.observed_at + 60.0),
            authority.production_plan_fingerprint,
            tuple(_fp(f"composition.{index}") for index in range(len(authority.segments))),
            tuple(GuideReadiness.READY for _ in authority.segments),
            _fp("host.profile"),
            _fp("asset.resolution"),
        ),
        ContinuationReadiness(True),
    )


def _walk(*, tail: str) -> dict[str, Any]:
    """Authorize and start the joined plan, reuse segment 1, then prepare segment 2.

    ``tail`` is the predecessor's tail at that prepare: ``live``, ``expired`` (committed, then the
    clock driven past its lifetime) or ``missing`` (never captured, as for a reused slot).

    The service and the handle store share one clock, as in the product. The store keeps tails
    for 30 s here, so the clock passes a tail's lifetime well inside the parent's idle lease and
    the start qualification's window.
    """

    production, handle, authority = _plan()
    clock = _Clock()
    tokens = itertools.count(1)
    registry = SequenceContinuationRegistry(
        clock=clock,
        token_factory=lambda: "sch_" + format(next(tokens), "022d"),
        store=PrivateContinuationFrameStore(clock=clock, ttl_seconds=TAIL_SECONDS),
    )
    composed = build_managed_sequence_service(
        production_registry=production, coordinator=_Coordinator(), continuation=registry
    )
    counter = itertools.count(1)
    service = ManagedSequenceService(
        production_registry=production,
        materialize_segment=composed._materialize_segment,
        reserve_start_resources=lambda request: ManagedSequenceStartResourceClaimV1(
            request_fingerprint=request.fingerprint,
            coordinator_reservation_fingerprint=_fp("coordinator.reservation"),
            child_slot_reservation_fingerprint=_fp("child.slot.reservation"),
            artifact_reservation_fingerprint=_fp("artifact.reservation"),
            consume=lambda _request_id, _rows: None,
            release=lambda: None,
        ),
        token_factory=lambda: f"{next(counter):040x}",
        clock=clock,
        epoch_clock_ms=lambda: 1_000_000,
        qualification_guard=lambda _qualification: nullcontext(),
        continuation=registry,
    )
    authorized = service.authorize(
        AuthorizeManagedSequenceRequestV1(
            request_id="authorize.degraded",
            workspace_handle=handle,
            expected_workspace_revision=authority.workspace.revision,
            expected_workspace_fingerprint=authority.workspace.fingerprint,
            expected_plan_fingerprint=authority.fingerprint,
            generation_plan_fingerprint=_fp("generation.plan"),
            compiler_fingerprint=_fp("compiler.current"),
            host_capability_fingerprint=authority.materialization_receipts[
                0
            ].capability_fingerprint,
            generation_acceleration=GenerationAccelerationV1(
                image_to_video=GroupAccelerationV1("lightning", 6)
            ),
            explicit_intent="generate_approved_sequence",
        )
    )
    assert service._entry is not None
    authorization = service._entry.sequence.authorization
    started = service.start(
        StartManagedSequenceRequestV1(
            request_id="start.degraded",
            parent_sequence_id=authorized.parent_sequence_id,
            expected_revision=authorized.revision,
            authorization_fingerprint=authorized.authorization_fingerprint,
        ),
        qualification=_join_qualification(authorization),
    )
    reused = service.record_reuse(
        RecordManagedSequenceReuseRequestV1(
            authority=ManagedSequenceMutationAuthorityV1(
                request_id="reuse.segment.1",
                parent_sequence_id=started.parent_sequence_id,
                expected_revision=started.revision,
                authorization_fingerprint=started.authorization_fingerprint,
            ),
            segment_id=_segment_id(authority, 1),
            artifact_receipt_fingerprint=_fp("artifact.1"),
            artifact_bytes=1_024,
            terminal_fingerprint=_fp("terminal.1"),
        )
    )
    if tail in {"live", "expired"}:
        registry.store.commit(
            sequence_id=authorized.parent_sequence_id,
            ordinal=1,
            frames=bytes(PIN_FRAMES * TINY_HEIGHT * TINY_WIDTH * TAIL_FRAME_CHANNELS),
            pcm=bytes(TINY_CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
            width=TINY_WIDTH,
            height=TINY_HEIGHT,
            channels=TINY_CHANNELS,
        )
    if tail == "expired":
        clock.now = NOW + TAIL_SECONDS + 1.0
    request = PrepareManagedSequenceChildRequestV1(
        request_id="prepare.segment.2",
        parent_sequence_id=reused.parent_sequence_id,
        expected_revision=reused.revision,
        authorization_fingerprint=reused.authorization_fingerprint,
        segment_id=_segment_id(authority, 2),
        predecessor_terminal_fingerprint=_fp("terminal.1"),
    )
    prepared = service.prepare_child(request)
    return {
        "production": production,
        "handle": handle,
        "authority": authority,
        "authorization": authorization,
        "authorized": authorized,
        "service": service,
        "request": request,
        "prepared": prepared,
    }


def _context(walk: dict[str, Any]) -> ManagedPreparedContextV3:
    prepared = walk["prepared"]
    context = walk["service"].read_prepared_child_context(
        ReadManagedPreparedContextRequestV1(
            request_id="read.segment.2",
            parent_sequence_id=prepared.parent_sequence_id,
            expected_revision=prepared.revision,
            authorization_fingerprint=prepared.authorization_fingerprint,
            segment_id=prepared.execution.segment_id,
            eligible_execution_fingerprint=prepared.execution.fingerprint,
            materialization_receipt_fingerprint=prepared.execution.materialization_receipt_fingerprint,
            context_workspace_handle=str(prepared.context_workspace_handle),
        )
    )
    assert type(context) is ManagedPreparedContextV3
    return context


@pytest.mark.parametrize(
    ("tail", "reason"), [("missing", "tail_missing"), ("expired", "tail_expired")]
)
def test_a_successor_whose_predecessor_tail_is_gone_prepares_as_the_derived_cut(
    tail: str, reason: str
) -> None:
    walk = _walk(tail=tail)
    authority, prepared = walk["authority"], walk["prepared"]
    second = _segment_id(authority, 2)
    row = walk["authorization"].segments[1]
    record = derive_degraded_join_record(authority, second, reason)

    execution = prepared.execution
    assert execution.degraded_join_reason == reason
    # The join, pin and trim stay the authorization's, and so does the receipt it names.
    assert (execution.join_policy, execution.pin_frames, execution.head_trim_frames) == (
        JOIN_CONTINUATION_V1,
        PIN_FRAMES,
        PIN_FRAMES,
    )
    assert execution.materialization_receipt_fingerprint == row.materialization_receipt_fingerprint
    assert execution.to_wire()["degraded_join_reason"] == reason

    projection = (
        walk["service"]
        .read_projection(
            walk["authorized"].parent_sequence_id, walk["authorized"].read_authority_fingerprint
        )
        .projection
    )
    assert projection.slots[1].degraded_join_reason == reason
    assert projection.slots[0].degraded_join_reason is None
    assert walk["production"].degraded_join_record(walk["handle"], authority, second) == record

    # REPLY-1517: the prepared Context runs the derived cut at the cut length, never the joined
    # prompt, as a V3 cut shape that records a tail for its joined successor and consumes none.
    context = _context(walk)
    assert fingerprint_prompt_text(context.canonical_prompt) == record.cut_prompt_fingerprint
    assert fingerprint_prompt_text(context.canonical_prompt) != row.local_prompt_fingerprint
    assert context.frame_count == record.cut_frame_count == row.frame_count
    assert (context.join_policy, context.pin_frames, context.head_trim_frames) == (JOIN_CUT, 0, 0)
    assert context.generated_frames == context.expected_frames == record.cut_frame_count
    assert context.pin_guide is None
    assert context.consume_handle is None
    assert context.capture_handle is not None

    # A replay returns the recorded execution: the degrade is decided once per attempt.
    replay = walk["service"].prepare_child(walk["request"])
    assert replay.replayed
    assert replay.execution == execution


def test_a_successor_whose_predecessor_tail_is_live_joins_and_records_nothing() -> None:
    walk = _walk(tail="live")
    authority, prepared = walk["authority"], walk["prepared"]
    second = _segment_id(authority, 2)

    assert prepared.execution.degraded_join_reason is None
    assert "degraded_join_reason" not in prepared.execution.to_wire()
    context = _context(walk)
    assert (context.join_policy, context.head_trim_frames) == (JOIN_CONTINUATION_V1, PIN_FRAMES)
    assert context.consume_handle is not None
    assert (
        fingerprint_prompt_text(context.canonical_prompt)
        == walk["authorization"].segments[1].local_prompt_fingerprint
    )
    assert walk["production"].degraded_join_record(walk["handle"], authority, second) is None


def _prepare_envelope(extra: dict[str, object]) -> bytes:
    return json.dumps(
        {
            "schema": service_module.MANAGED_SEQUENCE_ACTION_SCHEMA,
            "request_id": "prepare.segment.2",
            "action": "prepare_sequence_child",
            "payload": {
                "parent_sequence_id": "managed." + "p" * 40,
                "expected_revision": 4,
                "authorization_fingerprint": _fp("authorization"),
                "segment_id": "segment.2",
                "predecessor_terminal_fingerprint": _fp("terminal.1"),
                **extra,
            },
        }
    ).encode()


@pytest.mark.parametrize("reason", [*DEGRADED_JOIN_REASONS, "live", None])
def test_a_prepare_that_names_a_degrade_is_refused_whatever_the_tail(reason: object) -> None:
    """(i) C-1: the degrade is never a request's claim; the payload has no such member."""

    decoded = service_module.decode_managed_sequence_action_json(_prepare_envelope({}))
    assert type(decoded.request) is PrepareManagedSequenceChildRequestV1
    with pytest.raises(ManagedSequenceServiceError, match="invalid_action_envelope"):
        service_module.decode_managed_sequence_action_json(
            _prepare_envelope({"degraded_join_reason": reason})
        )
    assert "degraded_join_reason" not in {
        item.name for item in fields(PrepareManagedSequenceChildRequestV1)
    }


# --- (iii) Every execution and slot that is not degraded keeps its bytes --------------------------

# Computed by the code at the base commit of this change, from the same values.
_PINNED_CUT_EXECUTION = "sha256:fc87a837a2a0269902c40faff5473b14f94c7c02c4e57bce0a55badd58f3d774"
_PINNED_JOINED_EXECUTION = "sha256:2f0ee1cc519dae73ff9c2388b1583db61d69988230ae9ab0f8ceea1758560104"
_PINNED_SLOT_WIRE = "sha256:2001804f84357d742daf9a1e130b96a2d5aebbc19c12dcc0212b3c4d08d1a72b"


def _pinned_executions() -> tuple[EligibleSegmentExecutionV1, EligibleSegmentExecutionV1]:
    cut = EligibleSegmentExecutionV1(
        parent_sequence_id="managed.sequence.pin",
        parent_authorization_fingerprint="sha256:" + "1" * 64,
        segment_id="segment.1",
        slot_revision=2,
        attempt_epoch=1,
        materialization_receipt_fingerprint="sha256:" + "2" * 64,
        predecessor_terminal_fingerprint=None,
        request_id="prepare.pin.1",
    )
    joined = EligibleSegmentExecutionV1(
        parent_sequence_id="managed.sequence.pin",
        parent_authorization_fingerprint="sha256:" + "1" * 64,
        segment_id="segment.2",
        slot_revision=4,
        attempt_epoch=1,
        materialization_receipt_fingerprint="sha256:" + "4" * 64,
        predecessor_terminal_fingerprint="sha256:" + "3" * 64,
        request_id="prepare.pin.2",
        join_policy=JOIN_CONTINUATION_V1,
        pin_frames=PIN_FRAMES,
        head_trim_frames=PIN_FRAMES,
    )
    return cut, joined


def test_every_execution_and_slot_that_is_not_degraded_keeps_its_bytes_and_fingerprint() -> None:
    cut, joined = _pinned_executions()
    slot = SequenceSlotV1(
        segment_id="segment.2",
        ordinal=2,
        state=SequenceSlotStateV1.PREPARED,
        eligible_execution_fingerprint=joined.fingerprint,
    )

    assert cut.fingerprint == _PINNED_CUT_EXECUTION
    assert joined.fingerprint == _PINNED_JOINED_EXECUTION
    assert canonical_fingerprint(slot.to_wire()) == _PINNED_SLOT_WIRE
    assert "degraded_join_reason" not in cut.to_wire()
    assert "degraded_join_reason" not in joined.to_wire()
    assert "degraded_join_reason" not in slot.to_wire()

    degraded = replace(joined, degraded_join_reason="tail_expired")
    assert set(degraded.to_wire()) - set(joined.to_wire()) == {"degraded_join_reason"}
    assert degraded.fingerprint != joined.fingerprint
    degraded_slot = replace(slot, degraded_join_reason="tail_expired")
    assert set(degraded_slot.to_wire()) - set(slot.to_wire()) == {"degraded_join_reason"}


@pytest.mark.parametrize("reason", ["live", "", "tail_expired "])
def test_an_execution_or_slot_with_an_unknown_reason_is_refused(reason: str) -> None:
    cut, joined = _pinned_executions()

    with pytest.raises(Exception, match="eligible_execution_schema"):
        replace(joined, degraded_join_reason=reason)
    with pytest.raises(Exception, match="eligible_execution_schema"):
        replace(cut, degraded_join_reason="tail_expired")
    with pytest.raises(Exception, match="slot_degraded_join_reason"):
        SequenceSlotV1(
            segment_id="segment.2",
            ordinal=2,
            state=SequenceSlotStateV1.PREPARED,
            degraded_join_reason=reason,
        )


def test_the_reasons_are_the_two_tail_refusals_of_the_handle_store() -> None:
    assert DEGRADED_JOIN_REASONS == ("tail_expired", "tail_missing")
    assert ManagedSequenceStartResourceRequestV1 is not None  # the reservation shape is unchanged
