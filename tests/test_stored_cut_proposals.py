"""A proposal stored or imported before continuous joins existed runs exactly as it did.

`fixtures/stored_cut_proposals_v2.json` was frozen by the product's own builder, importer and
materializer before the planner learned continuous joins: two 20 s plans at fixed 10 s, one whose
boundary falls at its shot change and one whose single shot is split inside (a boundary a new build
may now join). These tests read the frozen proposal and never build a fresh one, so they fail if
anything re-derives the joins of a stored plan, changes its ids, or changes what its children are
prepared with. The cut-plan rebuild is the one place a fresh build runs: its bytes must not move.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from test_m26_03_planning_service import action, environment, prepared_proposal, selectors

from comfyui_h3_context.adapters import production_planning_service as planning
from comfyui_h3_context.adapters.managed_sequence_service import (
    build_managed_sequence_authorization,
)
from comfyui_h3_context.core.canonical import canonical_bytes
from comfyui_h3_context.core.managed_sequence import GenerationAccelerationV1, GroupAccelerationV1
from comfyui_h3_context.core.production_import import ProductionAutomaticPlanAuthorityV2
from comfyui_h3_context.core.production_storyboard import (
    ProductionPlanningContextV2,
    ProductionStoryboardAdmissionV2,
    SegmentationProposalV2,
    StoryboardShotV1,
    build_segmentation_proposal,
)
from comfyui_h3_context.core.sequence_continuation import JOIN_CUT

FIXTURE: dict[str, Any] = json.loads(
    (Path(__file__).parent / "fixtures" / "stored_cut_proposals_v2.json").read_text(
        encoding="utf-8"
    )
)
STORED = sorted(FIXTURE["stored_cases"])
# The test Production workspace gets a random id, and the authorization binds it through these
# members. They name the workspace instance, not the plan, so the plan-bound comparison omits them.
WORKSPACE_BOUND = frozenset(
    {"workspace_id", "workspace_fingerprint", "production_plan_fingerprint", "manifest_fingerprint"}
)


def _digest(value: Any) -> str:
    return "sha256:" + hashlib.sha256(canonical_bytes(value)).hexdigest()


def _plan_bound(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _plan_bound(item) for key, item in value.items() if key not in WORKSPACE_BOUND}
    if isinstance(value, list):
        return [_plan_bound(item) for item in value]
    return value


class _FixedSecrets:
    """The planning-context token of the fixture; the ids hash the Context that holds it."""

    @staticmethod
    def token_hex(size: int) -> str:
        assert size == 16
        return str(FIXTURE["planning_token"])


@pytest.mark.parametrize("name", STORED)
def test_a_stored_proposal_decodes_to_its_own_bytes_with_every_boundary_a_cut(name: str) -> None:
    case = FIXTURE["stored_cases"][name]

    stored = SegmentationProposalV2.from_wire(case["proposal"])

    assert canonical_bytes(stored.to_wire()) == canonical_bytes(case["proposal"])
    assert [segment.segment_id for segment in stored.segments] == case["segment_ids"]
    assert [segment.join_policy for segment in stored.segments] == [JOIN_CUT] * len(stored.segments)
    assert {(segment.pin_frames, segment.head_trim_frames) for segment in stored.segments} == {
        (0, 0)
    }
    assert [
        "sha256:" + hashlib.sha256(segment.local_prompt.encode("utf-8")).hexdigest()
        for segment in stored.segments
    ] == case["local_prompt_fingerprints"]


@pytest.mark.parametrize("name", STORED)
def test_a_stored_proposal_imports_and_prepares_its_children_as_it_did(
    name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    case = FIXTURE["stored_cases"][name]
    stored = SegmentationProposalV2.from_wire(case["proposal"])
    contexts: list[str] = []

    def the_stored_proposal(
        context: Any, *_arguments: Any, **_keywords: Any
    ) -> SegmentationProposalV2:
        # The import receives the stored proposal itself; nothing may re-derive its joins.
        contexts.append(context.fingerprint)
        return stored

    monkeypatch.setattr(planning, "secrets", _FixedSecrets)
    monkeypatch.setattr(planning, "build_segmentation_proposal", the_stored_proposal)
    service, _sidebar, production, _source, prepare, _clock = environment()
    rows = tuple(StoryboardShotV1.from_wire(row) for row in case["rows"])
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
    inputs = FIXTURE["authorization_inputs"]
    authorization = build_managed_sequence_authorization(
        authority,
        sequence_id=inputs["sequence_id"],
        generation_plan_fingerprint=inputs["generation_plan_fingerprint"],
        compiler_fingerprint=inputs["compiler_fingerprint"],
        host_capability_fingerprint=authority.materialization_receipts[0].capability_fingerprint,
        generation_acceleration=GenerationAccelerationV1(
            image_to_video=GroupAccelerationV1("lightning", inputs["lightning_steps"])
        ),
    )

    # The same Context the plan was stored under: a default-setting Context keeps its fingerprint.
    assert contexts == [case["planning_context_fingerprint"]]
    assert authority.proposal == stored
    assert [row.relation.value for row in authority.workspace.segments] == case["relations"]
    assert [type(item).__name__ for item in authority.cut_boundary_receipts] == case[
        "boundary_receipt_kinds"
    ]
    assert [_digest(item.to_wire()) for item in authority.materialization_receipts] == case[
        "materialization_receipts"
    ]
    assert [row.join_policy for row in authorization.segments] == case[
        "authorization_join_policies"
    ]
    assert [row.segment_id for row in authorization.segments] == case["segment_ids"]
    assert _digest(_plan_bound(authorization.to_wire())) == case["authorization_plan_bound"]


def test_a_cut_plan_rebuilds_to_the_same_bytes() -> None:
    frozen = FIXTURE["cut_plan_rebuild"]
    context = ProductionPlanningContextV2.from_wire(frozen["context"])
    admission = ProductionStoryboardAdmissionV2.from_wire(frozen["admission"])

    rebuilt = build_segmentation_proposal(context, admission)

    assert isinstance(rebuilt, SegmentationProposalV2)
    assert canonical_bytes(rebuilt.to_wire()) == canonical_bytes(frozen["proposal"])
