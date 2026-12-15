"""The planning action's request to run a long film on the reference route."""

from __future__ import annotations

from typing import Any

import pytest
from test_continuous_join_planning import _admitted, _propose
from test_m26_03_planning_service import action, environment, selectors
from test_m26_08_reference_bearing_planning import SINGLE, compile_report

from comfyui_h3_context.adapters import production_context_materializer
from comfyui_h3_context.adapters.comfyui_production_workspace import (
    PRODUCTION_ACTION_SCHEMA,
    ProductionWorkbenchError,
    ProductionWorkspaceRegistry,
)
from comfyui_h3_context.adapters.comfyui_sidebar_workspace import SidebarWorkspaceRegistry
from comfyui_h3_context.adapters.managed_sequence_service import (
    ManagedSequenceServiceError,
    build_managed_sequence_authorization,
)
from comfyui_h3_context.adapters.production_planning_service import ProductionPlanningService
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.managed_sequence import GenerationAccelerationV1
from comfyui_h3_context.core.native_h3 import build_native_h3_wiring
from comfyui_h3_context.core.production_storyboard import (
    SegmentationProposalV2,
    SegmentationProposalV3,
    StoryboardShotV1,
)
from comfyui_h3_context.core.production_workbench import ProductionWorkbenchProjection
from comfyui_h3_context.core.reference_segment_execution import reference_prompt
from comfyui_h3_context.core.reference_still import (
    ReferenceStillRecipeV1,
    derive_reference_still_text,
)
from comfyui_h3_context.core.ui_projection import ExecutionCorrelation

BINDING = "sha256:" + "a" * 64
TEXT_ONLY: dict[str, Any] = {
    "origin": "text_only",
    "asset_binding_fingerprint": BINDING,
    "steps": 8,
    "fast_generation": True,
}


def _one_shot(seconds: int) -> tuple[StoryboardShotV1, ...]:
    return (
        StoryboardShotV1(
            "shot_1", 1, 0, seconds * 1000, "A blue sphere turns slowly on a white table."
        ),
    )


def _ready(seconds: int = 20, **prepare_extra: Any) -> tuple[Any, str, dict[str, Any]]:
    service, _sidebar, _production, _source, prepare, _clock = environment()
    prepare = {**prepare, "target_seconds": seconds, **prepare_extra}
    return service, prepare["workspace_handle"], _admitted(service, prepare, _one_shot(seconds))


def test_without_the_request_the_plan_and_its_projection_are_as_before() -> None:
    service, handle, admitted = _ready()
    proposed = _propose(service, admitted, "propose")
    assert type(service._entries[handle].proposal) is SegmentationProposalV2
    assert "execution" not in proposed["proposal"]


def test_a_text_only_request_adds_a_pending_card_and_changes_nothing_else() -> None:
    service, handle, admitted = _ready()
    plain = _propose(service, admitted, "propose.plain")
    asked = _propose(service, plain, "propose.reference", reference_route=TEXT_ONLY)

    proposal = service._entries[handle].proposal
    assert type(proposal) is SegmentationProposalV3
    still = derive_reference_still_text(proposal)
    recipe = ReferenceStillRecipeV1(still.text_digest, still.still_text_rule, BINDING, 8, True)
    assert asked["proposal"]["execution"] == {
        "schema": "h3.context.sequence_execution_descriptor.v1",
        "execution_mode": "ref2va",
        "origin": "text_only",
        "card": {"state": "pending", "recipe_key": recipe.key, "receipt_fingerprint": None},
    }
    # The plan stays the user's text plan: the same segments, task mode, joins and prompts.
    assert [row["task_mode"] for row in asked["proposal"]["segments"]] == ["t2va", "t2va"]
    assert [row["join_policy"] for row in asked["proposal"]["segments"]] == [
        row["join_policy"] for row in plain["proposal"]["segments"]
    ]
    assert [row["local_prompt"] for row in asked["proposal"]["segments"]] == [
        row["local_prompt"] for row in plain["proposal"]["segments"]
    ]
    assert asked["proposal"]["fingerprint"] != plain["proposal"]["fingerprint"]


@pytest.mark.parametrize(
    "change",
    [{"asset_binding_fingerprint": "sha256:" + "b" * 64}, {"steps": 4}, {"fast_generation": False}],
)
def test_each_member_of_the_request_is_part_of_the_card_recipe(change: dict[str, Any]) -> None:
    service, _handle, admitted = _ready()
    first = _propose(service, admitted, "propose.first", reference_route=TEXT_ONLY)
    second = _propose(service, first, "propose.second", reference_route={**TEXT_ONLY, **change})
    assert (
        first["proposal"]["execution"]["card"]["recipe_key"]
        != second["proposal"]["execution"]["card"]["recipe_key"]
    )


@pytest.mark.parametrize(
    "value",
    [
        None,
        "text_only",
        {},
        {"origin": "text"},
        {"origin": ["text_only"]},
        {key: value for key, value in TEXT_ONLY.items() if key != "steps"},
        {**TEXT_ONLY, "recipe_key": BINDING},
        {**TEXT_ONLY, "asset_binding_fingerprint": "model.safetensors"},
        {**TEXT_ONLY, "steps": 0},
        {**TEXT_ONLY, "steps": 201},
        {**TEXT_ONLY, "steps": True},
        {**TEXT_ONLY, "fast_generation": 1},
        {"origin": "user_references", "steps": 8},
    ],
)
def test_a_malformed_request_is_refused(value: Any) -> None:
    service, _handle, admitted = _ready()
    with pytest.raises(ProductionWorkbenchError, match="invalid_planning_action") as refused:
        _propose(service, admitted, "propose", reference_route=value)
    assert refused.value.status == 400


def _refused(service: Any, admitted: dict[str, Any], request: dict[str, Any], code: str) -> None:
    with pytest.raises(ProductionWorkbenchError, match=code) as refused:
        _propose(service, admitted, "propose.refused", reference_route=request)
    assert refused.value.status == 422
    # A refusal publishes nothing: the same revision still takes a plain proposal.
    assert _propose(service, admitted, "propose.after")["proposal"] is not None


def test_a_cuts_only_plan_gets_no_descriptor() -> None:
    service, _handle, admitted = _ready(segment_joins="cuts")
    _refused(service, admitted, TEXT_ONLY, "planning_reference_route_unsupported")


def test_a_plan_of_one_segment_gets_no_descriptor() -> None:
    service, _handle, admitted = _ready(seconds=10)
    _refused(service, admitted, TEXT_ONLY, "planning_reference_route_unsupported")


def test_a_text_plan_cannot_claim_references_it_does_not_have() -> None:
    service, _handle, admitted = _ready()
    _refused(
        service, admitted, {"origin": "user_references"}, "planning_reference_route_unsupported"
    )


@pytest.mark.parametrize("room", [True, False])
def test_a_prompt_without_room_for_the_binding_sentence_is_refused_by_name(
    monkeypatch: pytest.MonkeyPatch, room: bool
) -> None:
    service, _handle, admitted = _ready()
    plain = _propose(service, admitted, "propose.plain")
    longest = max(
        len(reference_prompt(row["local_prompt"])) for row in plain["proposal"]["segments"]
    )
    # The lowering admits a prompt of exactly its bound and refuses one code point more.
    monkeypatch.setattr(
        production_context_materializer,
        "MAX_PRODUCTION_CANONICAL_LOWERING_PROMPT_LENGTH",
        longest if room else longest - 1,
    )
    if room:
        asked = _propose(service, plain, "propose.fits", reference_route=TEXT_ONLY)
        assert asked["proposal"]["execution"]["card"]["state"] == "pending"
    else:
        _refused(service, plain, TEXT_ONLY, "planning_reference_prompt_too_long")


def test_a_read_returns_the_descriptor() -> None:
    service, _handle, admitted = _ready()
    asked = _propose(service, admitted, "propose", reference_route=TEXT_ONLY)
    read = service.dispatch(action("read_plan", selectors(asked), "read")).to_wire()
    assert read["proposal"] == asked["proposal"]


def _imported(
    service: Any, production: Any, handle: str, proposed: dict[str, Any]
) -> tuple[dict[str, Any], Any]:
    imported = service.dispatch(
        action(
            "import_plan",
            {**selectors(proposed), "proposal_id": proposed["proposal"]["proposal_id"]},
            "import",
        )
    ).to_wire()
    authority = production.claim_automatic_plan_authority(
        handle,
        expected_workspace_revision=imported["workspace_revision"],
        expected_workspace_fingerprint=imported["workspace_fingerprint"],
        expected_plan_fingerprint=imported["plan_fingerprint"],
    )
    return imported, authority


def _authorize(authority: Any, *groups: str) -> Any:
    return build_managed_sequence_authorization(
        authority,
        sequence_id="managed.sequence.reference",
        generation_plan_fingerprint="sha256:" + "7" * 64,
        compiler_fingerprint="sha256:" + "8" * 64,
        host_capability_fingerprint=authority.materialization_receipts[0].capability_fingerprint,
        generation_acceleration=GenerationAccelerationV1.from_wire(
            {
                group: {"mode": "lightning", "steps": 6}
                for group in groups or ("reference_to_video",)
            }
        ),
    )


def _refused_groups(authority: Any, *groups: str) -> None:
    with pytest.raises(ManagedSequenceServiceError) as refused:
        _authorize(authority, *groups)
    assert (refused.value.code, refused.value.status) == ("generation_acceleration", 422)


@pytest.mark.parametrize("asked", [False, True])
def test_a_plan_whose_card_is_pending_imports_but_is_never_authorized(asked: bool) -> None:
    service, _sidebar, production, _source, prepare, _clock = environment()
    admitted = _admitted(service, {**prepare, "target_seconds": 20}, _one_shot(20))
    request = {"reference_route": TEXT_ONLY} if asked else {}
    proposed = _propose(service, admitted, "propose", **request)
    imported, authority = _imported(service, production, prepare["workspace_handle"], proposed)

    assert len(imported["materialization_receipt_fingerprints"]) == 2
    if not asked:
        # The control: the same plan without the request authorizes.
        assert type(authority.proposal) is SegmentationProposalV2
        assert len(_authorize(authority, "image_to_video").segments) == 2
        _refused_groups(authority, "reference_to_video")
        return
    assert type(authority.proposal) is SegmentationProposalV3
    assert authority.proposal.execution.to_wire() == proposed["proposal"]["execution"]
    with pytest.raises(ManagedSequenceServiceError) as refused:
        _authorize(authority)
    assert (refused.value.code, refused.value.status) == ("execution_card_pending", 409)


def test_a_plan_with_the_users_own_references_imports_and_authorizes() -> None:
    report = compile_report(TaskMode.REF2VA, SINGLE, 10, images=[object()], videos=[object()])
    sidebar = SidebarWorkspaceRegistry(clock=lambda: 10.0, ttl_seconds=60)
    published = sidebar.publish(
        report, build_native_h3_wiring(report), ExecutionCorrelation("owned", "node")
    )
    production = ProductionWorkspaceRegistry(
        seed_claim=sidebar.claim_production_seed, clock=lambda: 10.0
    )
    created = production.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": "create",
            "action": "create_workspace_from_context",
            "payload": {"context_workspace_handle": published.workspace_id},
        }
    ).projection
    assert isinstance(created, ProductionWorkbenchProjection)
    service = ProductionPlanningService(
        sidebar_registry=sidebar, production_registry=production, clock=lambda: 10.0
    )
    prepared = service.dispatch(
        action(
            "prepare_context",
            {
                "workspace_handle": created.workspace_handle,
                "expected_workspace_revision": created.workspace_revision,
                "expected_workspace_fingerprint": created.workspace_fingerprint,
                "context_workspace_handle": published.workspace_id,
                "expected_report_revision": published.report_revision,
                "expected_report_fingerprint": published.report_fingerprint,
                "expected_planning_revision": 0,
                "target_seconds": 20,
                "policy": "fixed_10",
            },
            "prepare",
        )
    ).to_wire()
    admitted = service.dispatch(
        action(
            "admit_storyboard",
            {
                **selectors(prepared),
                "source_kind": "canonical_optimized_prompt",
                "typed_rows": [],
                "user_reviewed": False,
            },
            "admit",
        )
    ).to_wire()
    proposed = _propose(service, admitted, "propose", reference_route={"origin": "user_references"})
    assert proposed["proposal"]["execution"]["card"] is None
    # The user's own references need no still.
    begin = {**selectors(proposed), "proposal_id": proposed["proposal"]["proposal_id"]}
    with pytest.raises(ProductionWorkbenchError) as raised:
        service.dispatch(action("begin_reference_still", begin, "begin"))
    assert (raised.value.code, raised.value.status) == ("planning_reference_still_not_pending", 409)

    _imported_wire, authority = _imported(service, production, created.workspace_handle, proposed)
    assert type(authority.proposal) is SegmentationProposalV3
    assert [row.task_mode for row in _authorize(authority).segments] == [
        TaskMode.REF2VA,
        TaskMode.REF2VA,
    ]
    # The record names exactly the groups these segments run: another group, or one too many,
    # authorizes nothing.
    _refused_groups(authority, "image_to_video")
    _refused_groups(authority, "image_to_video", "reference_to_video")
