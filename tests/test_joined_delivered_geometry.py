"""A joined segment's delivered geometry: the run's head trim, from the coordinator to both ends.

A continuous join generates the pinned lattice count for its whole seconds and delivers that count
minus the 39-frame pin; a cut, and a join that ran as its cut, deliver the duration's own count.
Neither count bounds the other (at 5 s a joined segment delivers 136 frames, its cut 124), so the
projection carries both counts and the trim, and the Python projection and the browser codec check
the same relations.

The shared fixture `frontend/tests/fixtures/delivered_geometry_wire_cases.json` holds the members
those relations read (`duration` and `delivered_geometry`): its accepted cases are this module's
own output from the real planning service and Production registry, and its refused cases are the
shapes both ends refuse. `frontend/tests/productionWorkbenchCodec.test.ts` decodes every case.
"""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from test_degraded_continuation_join import _degrade, _execution, _plan, _segment_id
from test_managed_sequence_service import _fp
from test_production_import import (
    _assembly_ready_sequence,
    _authorities,
    _Materializer,
    _production,
    _report,
    _request,
)
from test_sequence_coordinator import (
    _action,
    _managed_start_resource_request,
    _observation,
    _required_response,
)

from comfyui_h3_context.adapters.comfyui_production_workspace import (
    ProductionWorkbenchError,
    ProductionWorkspaceRegistry,
)
from comfyui_h3_context.adapters.comfyui_sequence_coordinator import (
    RELEASE_REQUEST_V2_SCHEMA,
    ObservedVideoArtifact,
    SequenceCoordinatorRegistry,
    _managed_expected_frames,
)
from comfyui_h3_context.adapters.managed_sequence_service import (
    ManagedChildBindingRequestV1,
    ManagedChildCorrelationV1,
    ManagedPreparedGraphObservationV1,
)
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.core import ExecutionCorrelation
from comfyui_h3_context.core.managed_sequence import ManagedSequenceStateV1, SequenceSlotStateV1
from comfyui_h3_context.core.native_h3 import build_native_h3_wiring
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_storyboard import ManagedExecutionQualificationV1
from comfyui_h3_context.core.production_workbench import (
    ProductionDeliveredVideoProjection,
    ProductionWorkbenchProjection,
    ProductionWorkbenchProjectionError,
)
from comfyui_h3_context.core.segment_workspace import derive_segment_manifests
from comfyui_h3_context.core.sequence_continuation import (
    PIN_FRAMES,
    SequenceContinuationError,
    lattice_generation_frames,
)

FIXTURE = (
    Path(__file__).resolve().parents[1]
    / "frontend"
    / "tests"
    / "fixtures"
    / "delivered_geometry_wire_cases.json"
)
ACTION_SCHEMA = "h3.context.production_workbench.action.v1"
CUT_FRAMES = 124
GENERATED_FRAMES = lattice_generation_frames(5, pinned=True)
JOINED_FRAMES = GENERATED_FRAMES - PIN_FRAMES
DEGRADED_REASON = "tail_expired"


def _ids(authority: Any) -> tuple[str, str, str]:
    first, second, third = (_segment_id(authority, ordinal) for ordinal in (1, 2, 3))
    return first, second, third


def _publish(
    production: ProductionWorkspaceRegistry,
    handle: str,
    authority: Any,
    store_root: Path,
    *,
    degraded: str | None = None,
    head_trims: tuple[tuple[str, int], ...] | None = None,
    delivered: dict[str, int] | None = None,
) -> ProductionWorkbenchProjection:
    """Publish the plan's three runs as the coordinator does.

    The cut runs at its duration's count; each joined segment that ran joined delivers the pinned
    count minus the pin and carries its trim; a degraded segment ran as its cut.
    """

    _first, second, third = _ids(authority)
    joined = tuple(item for item in (second, third) if item != degraded)
    sequence, receipts = _assembly_ready_sequence(
        authority,
        delivered_frames=(
            {item: JOINED_FRAMES for item in joined} if delivered is None else delivered
        ),
    )
    return production.replace_generation_authority(
        handle,
        expected_workspace_revision=authority.workspace.revision,
        expected_workspace_fingerprint=authority.workspace.fingerprint,
        expected_sequence_state_fingerprint=None,
        generation_sequence=sequence,
        artifact_receipts=receipts,
        artifact_store=PrivateSegmentArtifactStore(store_root, clock_ms=lambda: 2_000),
        expected_automatic_authority=authority,
        degraded_joins=() if degraded is None else ((degraded, DEGRADED_REASON),),
        head_trims=(
            tuple((item, PIN_FRAMES) for item in joined) if head_trims is None else head_trims
        ),
    )


def _select_all(
    production: ProductionWorkspaceRegistry, projection: ProductionWorkbenchProjection
) -> ProductionWorkbenchProjection:
    selected = production.dispatch(
        {
            "schema": ACTION_SCHEMA,
            "request_id": "joined.geometry.select",
            "action": "set_selection",
            "payload": {
                "workspace_handle": projection.workspace_handle,
                "expected_workspace_revision": projection.workspace_revision,
                "expected_workspace_fingerprint": projection.workspace_fingerprint,
                "segment_ids": [segment.segment_id for segment in projection.segments],
            },
        }
    ).projection
    assert isinstance(selected, ProductionWorkbenchProjection)
    return selected


def _members(projection: ProductionWorkbenchProjection, segment_id: str) -> dict[str, Any]:
    wire = json.loads(json.dumps(projection.to_wire()))
    segment = next(item for item in wire["segments"] if item["segment_id"] == segment_id)
    return {"duration": segment["duration"], "delivered_geometry": segment["delivered_geometry"]}


def _geometry(projection: ProductionWorkbenchProjection) -> list[tuple[int, int, int] | None]:
    return [
        None
        if segment.delivered_geometry is None
        else (
            segment.delivered_geometry.frame_count,
            segment.delivered_geometry.generated_frames,
            segment.delivered_geometry.head_trim_frames,
        )
        for segment in projection.segments
    ]


def _pinned_generation_frames(seconds: int) -> int | None:
    try:
        return lattice_generation_frames(seconds, pinned=True)
    except SequenceContinuationError:
        return None


def wire_cases(root: Path) -> dict[str, Any]:
    """The shared fixture, built from the real planning service and Production registry."""

    production, handle, authority = _plan()
    first, second, _third = _ids(authority)
    published = _publish(production, handle, authority, root / "joined")
    selected = _select_all(production, published)

    degraded_production, degraded_handle, degraded_authority = _plan()
    degraded_id = _segment_id(degraded_authority, 2)
    _degrade(degraded_production, degraded_authority, degraded_id, DEGRADED_REASON)
    degraded = _publish(
        degraded_production,
        degraded_handle,
        degraded_authority,
        root / "degraded",
        degraded=degraded_id,
    )

    joined = _members(published, second)
    duration = joined["duration"]
    geometry = joined["delivered_geometry"]
    return {
        "schema": "h3.context.delivered_geometry_wire_cases.v1",
        # The backend's pinned generation count for each whole second, `null` past the trained
        # ceiling: the browser's own copy of the lattice must give the same values.
        "pinned_generation_frames": {
            str(seconds): _pinned_generation_frames(seconds) for seconds in range(1, 16)
        },
        "accepted": {
            "cut": _members(published, first),
            "joined": joined,
            "joined_after_a_selection_change": _members(selected, second),
            "degraded_join_at_its_cut_shape": _members(degraded, degraded_id),
        },
        "refused": {
            # A cut, trim 0, claiming the joined delivered count.
            "cut_at_the_joined_shape": {
                "duration": duration,
                "delivered_geometry": {
                    **geometry,
                    "generated_frames": JOINED_FRAMES,
                    "head_trim_frames": 0,
                },
            },
            # Internally consistent (192 - 39 = 153), but 192 is not 5 s's pinned count.
            "joined_with_a_wrong_generated_count": {
                "duration": duration,
                "delivered_geometry": {**geometry, "frame_count": 153, "generated_frames": 192},
            },
            # Internally consistent (175 - 38 = 137), but 38 is no trim a run applies.
            "joined_with_a_wrong_trim": {
                "duration": duration,
                "delivered_geometry": {**geometry, "frame_count": 137, "head_trim_frames": 38},
            },
        },
    }


def _fixture() -> dict[str, Any]:
    cases: dict[str, Any] = json.loads(FIXTURE.read_text(encoding="utf-8"))
    return cases


def _from_wire(wire: dict[str, Any]) -> ProductionDeliveredVideoProjection:
    """The Python geometry a wire names (the wire's `format` is the field `format_label`)."""

    fields = dict(wire)
    return ProductionDeliveredVideoProjection(format_label=fields.pop("format"), **fields)


def test_wire_cases_are_the_servers_own_output(tmp_path: Path) -> None:
    built = wire_cases(tmp_path)
    assert _fixture() == built
    accepted = built["accepted"]
    assert accepted["cut"]["duration"] == accepted["joined"]["duration"]
    assert accepted["cut"]["duration"]["frame_count"] == CUT_FRAMES
    assert accepted["joined"]["delivered_geometry"]["frame_count"] == JOINED_FRAMES == 136
    assert accepted["joined"]["delivered_geometry"]["generated_frames"] == GENERATED_FRAMES == 175
    assert accepted["joined"]["delivered_geometry"]["head_trim_frames"] == PIN_FRAMES
    assert accepted["joined_after_a_selection_change"] == accepted["joined"]
    assert accepted["degraded_join_at_its_cut_shape"] == accepted["cut"]


@pytest.mark.parametrize(
    "name",
    ["cut_at_the_joined_shape", "joined_with_a_wrong_generated_count", "joined_with_a_wrong_trim"],
)
def test_the_python_end_refuses_every_refused_case(tmp_path: Path, name: str) -> None:
    production, handle, authority = _plan()
    published = _publish(production, handle, authority, tmp_path / "artifacts")
    segment = published.segments[1]
    case = _fixture()["refused"][name]
    assert _members(published, segment.segment_id)["duration"] == case["duration"]

    with pytest.raises(ProductionWorkbenchProjectionError, match="invalid_delivered"):
        replace(segment, delivered_geometry=_from_wire(case["delivered_geometry"]))

    # Every accepted case holds against the same segment, so only the refused shape differs.
    for accepted in _fixture()["accepted"].values():
        replace(segment, delivered_geometry=_from_wire(accepted["delivered_geometry"]))


def test_a_publication_carries_the_trim_of_each_joined_run_into_the_projection(
    tmp_path: Path,
) -> None:
    production, handle, authority = _plan()
    first, second, third = _ids(authority)
    published = _publish(production, handle, authority, tmp_path / "artifacts")

    assert _geometry(published) == [
        (CUT_FRAMES, CUT_FRAMES, 0),
        (JOINED_FRAMES, GENERATED_FRAMES, PIN_FRAMES),
        (JOINED_FRAMES, GENERATED_FRAMES, PIN_FRAMES),
    ]
    kept = production._entries[handle].accepted_authorities.head_trims
    assert [(item.segment_id, item.head_trim_frames) for item in kept] == [
        (second, PIN_FRAMES),
        (third, PIN_FRAMES),
    ]
    assert first not in {item.segment_id for item in kept}


def test_a_selection_change_keeps_the_trim_and_a_replace_drops_every_run(tmp_path: Path) -> None:
    # A selection change drops the automatic plan and keeps the accepted runs: the trim travels
    # with its receipt, so the joined segment still projects, and decodes, at the joined shape.
    production, handle, authority = _plan()
    _first, second, third = _ids(authority)
    published = _publish(production, handle, authority, tmp_path / "selection")
    selected = _select_all(production, published)
    entry = production._entries[handle]
    assert entry.automatic_plan is None
    assert [
        (item.segment_id, item.head_trim_frames) for item in entry.accepted_authorities.head_trims
    ] == [
        (second, PIN_FRAMES),
        (third, PIN_FRAMES),
    ]
    assert _geometry(selected) == _geometry(published)

    # The control: a replace in a plain workspace drops every run, and with them every trim.
    context, _admission, proposal = _authorities(
        policy=SegmentationPolicyV1.FIXED_5,
        qualification=ManagedExecutionQualificationV1.QUALIFIED,
        parts=(5, 5, 5),
        shots=(4, 7, 4),
    )
    sidebar, registry, created = _production(context)
    imported = registry.import_automatic_plan(
        _request(created, context, proposal),
        planning_context=context,
        proposal=proposal,
        materialize=_Materializer(context),
    )
    plain = registry.claim_automatic_plan_authority(
        created.workspace_handle,
        expected_workspace_revision=imported.projection.workspace_revision,
        expected_workspace_fingerprint=imported.projection.workspace_fingerprint,
        expected_plan_fingerprint=imported.projection.plan_fingerprint,
    )
    ready = _publish(registry, created.workspace_handle, plain, tmp_path / "replace")
    assert _geometry(ready)[1] == (JOINED_FRAMES, GENERATED_FRAMES, PIN_FRAMES)
    replacement = _report(
        context.global_task_mode,
        duration_seconds=5,
        user_intent="A replacement clip.",
        assets=context.assets,
    )
    seed = sidebar.publish(
        replacement,
        build_native_h3_wiring(replacement),
        ExecutionCorrelation("prompt.replacement", "node.replacement"),
    )
    replaced = registry.dispatch(
        {
            "schema": ACTION_SCHEMA,
            "request_id": "joined.geometry.replace",
            "action": "replace_segment_from_context",
            "payload": {
                "workspace_handle": ready.workspace_handle,
                "expected_workspace_revision": ready.workspace_revision,
                "expected_workspace_fingerprint": ready.workspace_fingerprint,
                "segment_id": _segment_id(plain, 1),
                "context_workspace_handle": seed.workspace_id,
            },
        }
    ).projection
    assert isinstance(replaced, ProductionWorkbenchProjection)
    assert _geometry(replaced) == [None, None, None]
    retained = registry._entries[replaced.workspace_handle].accepted_authorities
    assert retained.artifact_receipts == ()
    assert retained.head_trims == ()


def test_the_registry_refuses_a_trim_it_cannot_confirm_and_publishes_nothing(
    tmp_path: Path,
) -> None:
    production, handle, authority = _plan()
    first, second, third = _ids(authority)
    entry = production._entries[handle]
    before = entry.accepted_authorities
    joined = {second: JOINED_FRAMES, third: JOINED_FRAMES}

    refused: list[dict[str, Any]] = [
        # A trim for the cut segment.
        {"head_trims": ((first, PIN_FRAMES), (second, PIN_FRAMES), (third, PIN_FRAMES))},
        # A joined run published without its trim.
        {"head_trims": ((second, PIN_FRAMES),)},
        # A trim that is not the pin.
        {"head_trims": ((second, 38), (third, PIN_FRAMES))},
        # The same trim twice.
        {"head_trims": ((second, PIN_FRAMES), (second, PIN_FRAMES), (third, PIN_FRAMES))},
        # The lattice relation broken: the trim on runs at the cut's count.
        {"delivered": {}},
    ]
    for index, case in enumerate(refused):
        with pytest.raises(ProductionWorkbenchError, match="continuation_trim_mismatch"):
            _publish(
                production,
                handle,
                authority,
                tmp_path / f"refused-{index}",
                head_trims=case.get("head_trims"),
                delivered=case.get("delivered", joined),
            )
        assert production._entries[handle].accepted_authorities is before

    # A trim needs the automatic plan that cross-checks it.
    sequence, receipts = _assembly_ready_sequence(authority, delivered_frames=joined)
    with pytest.raises(ProductionWorkbenchError, match="continuation_trim_mismatch"):
        production.replace_generation_authority(
            handle,
            expected_workspace_revision=authority.workspace.revision,
            expected_workspace_fingerprint=authority.workspace.fingerprint,
            expected_sequence_state_fingerprint=None,
            generation_sequence=sequence,
            artifact_receipts=receipts,
            head_trims=((second, PIN_FRAMES), (third, PIN_FRAMES)),
        )
    assert production._entries[handle].accepted_authorities is before

    # A degraded join ran as its cut: a trim for it is refused, and without one it publishes.
    _degrade(production, authority, second, DEGRADED_REASON)
    with pytest.raises(ProductionWorkbenchError, match="continuation_trim_mismatch"):
        _publish(
            production,
            handle,
            authority,
            tmp_path / "degraded-refused",
            degraded=second,
            head_trims=((second, PIN_FRAMES), (third, PIN_FRAMES)),
            delivered={third: JOINED_FRAMES},
        )
    assert production._entries[handle].accepted_authorities is before
    published = _publish(production, handle, authority, tmp_path / "degraded", degraded=second)
    assert _geometry(published) == [
        (CUT_FRAMES, CUT_FRAMES, 0),
        (CUT_FRAMES, CUT_FRAMES, 0),
        (JOINED_FRAMES, GENERATED_FRAMES, PIN_FRAMES),
    ]


# --- The coordinator: the trim each child was bound with, published with its receipt -------------


def _run_child(
    coordinator: SequenceCoordinatorRegistry,
    handle: str,
    authority: Any,
    resource_request: Any,
    ordinal: int,
    output: Path,
    *,
    degraded: str | None,
) -> Any:
    """Bind, run and release one managed child through the coordinator's own actions."""

    manifest = derive_segment_manifests(authority.workspace)[ordinal - 1]
    execution = _execution(authority, ordinal, parent=resource_request, degraded=degraded)
    observation = ManagedPreparedGraphObservationV1.from_wire(
        {
            **_observation(),
            "expected_frames": _managed_expected_frames(authority, execution, manifest),
            "graph_fingerprint": _fp(f"trim.graph.{ordinal}"),
            "compiled_prompt_fingerprint": _fp(f"trim.prompt.{ordinal}"),
        }
    )
    binding = coordinator.bind_managed_sequence_child(
        ManagedChildBindingRequestV1(
            context_workspace_handle="ws_" + str(ordinal) * 40,
            execution=execution,
            graph_fingerprint=observation.graph_fingerprint,
            compiled_prompt_fingerprint=observation.compiled_prompt_fingerprint,
            correlation=ManagedChildCorrelationV1(
                pending_correlation_id=f"managed.pending.trim.{ordinal}",
                execution_node_id="node.product.shell",
            ),
            observation=observation,
            production_workspace_handle=handle,
            source_authority=authority,
        )
    )
    child = _required_response(
        coordinator.dispatch(
            _action(
                f"trim.read.{ordinal}", "read_sequence", {"run_handle": binding.child_run_handle}
            )
        )
    )
    command = child.sequence.eligible_commands[0]
    prompt_id = f"prompt.trim.{ordinal}"
    submitted = _required_response(
        coordinator.dispatch(
            _action(
                f"trim.submit.{ordinal}",
                "record_submission",
                {
                    "run_handle": child.run_handle,
                    "expected_state_fingerprint": child.sequence.state.fingerprint,
                    "job_id": command.job_id,
                    "transaction_id": command.transaction_id,
                    "graph_fingerprint": command.job.graph_fingerprint,
                    "compiled_prompt_fingerprint": command.job.compiled_prompt_fingerprint,
                    "queue_prompt_id": prompt_id,
                },
            )
        )
    )
    media = output / f"child-{ordinal}.mp4"
    media.write_bytes(f"synthetic-encoded-child-{ordinal}".encode())
    captured = _required_response(
        coordinator.dispatch(
            _action(
                f"trim.capture.{ordinal}",
                "record_artifact",
                {
                    "run_handle": child.run_handle,
                    "expected_state_fingerprint": submitted.sequence.state.fingerprint,
                    "queue_prompt_id": prompt_id,
                    "output_node_id": "node.save.video",
                    "locator": {"filename": media.name, "subfolder": "", "type": "output"},
                },
            )
        )
    )
    completed = _required_response(
        coordinator.dispatch(
            _action(
                f"trim.terminal.{ordinal}",
                "record_terminal",
                {
                    "run_handle": child.run_handle,
                    "expected_state_fingerprint": captured.sequence.state.fingerprint,
                    "queue_prompt_id": prompt_id,
                    "kind": "success",
                },
            )
        )
    )
    assert completed.terminal_fingerprint is not None
    coordinator.dispatch(
        _action(
            f"trim.release.{ordinal}",
            "release_sequence",
            {
                "schema": RELEASE_REQUEST_V2_SCHEMA,
                "run_handle": child.run_handle,
                "intent": "cleanup_terminal",
                "expected_state_fingerprint": completed.sequence.state.fingerprint,
                "observed_terminal_fingerprint": completed.terminal_fingerprint,
            },
        )
    )
    return completed


def _publish_run(
    coordinator: SequenceCoordinatorRegistry, handle: str, authority: Any, resource_request: Any
) -> list[Any]:
    """Publish the three completed children as one managed run."""

    resource = coordinator._managed_start_resources[resource_request.parent_sequence_id]
    children = [resource.completed_children[item] for item in _ids(authority)]
    transactions = [child.state.runtimes[0].transaction for child in children]
    assert all(transaction is not None for transaction in transactions)
    candidate = SimpleNamespace(
        authorization=SimpleNamespace(
            sequence_id=resource_request.parent_sequence_id,
            fingerprint=resource_request.parent_authorization_fingerprint,
        ),
        state=ManagedSequenceStateV1.SUCCEEDED,
        slots=tuple(
            SimpleNamespace(
                segment_id=child.receipt.segment_id,
                state=SequenceSlotStateV1.SUCCEEDED,
                artifact_receipt_fingerprint=child.receipt.fingerprint,
                terminal_fingerprint=child.terminal_fingerprint,
                child_run_handle=child.run_handle,
                queue_prompt_id=transaction.queue_prompt_id,  # type: ignore[union-attr]
                degraded_join_reason=child.degraded_join_reason,
            )
            for child, transaction in zip(children, transactions, strict=True)
        ),
        artifact_reservation=SimpleNamespace(
            consumed_entries=len(children),
            consumed_bytes=sum(child.receipt.byte_length for child in children),
        ),
    )
    coordinator.publish_completed_managed_sequence(authority, handle, candidate)  # type: ignore[arg-type]
    return children


@pytest.mark.parametrize("degraded", [None, DEGRADED_REASON])
def test_the_coordinator_publishes_the_trim_of_a_joined_child_and_none_for_a_cut_or_degraded_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, degraded: str | None
) -> None:
    monkeypatch.setattr(
        "comfyui_h3_context.adapters.comfyui_media_preview.ensure_media_preview_route_registered",
        lambda: False,
    )
    production, handle, authority = _plan()
    first, second, third = _ids(authority)
    if degraded is not None:
        _degrade(production, authority, second, degraded)
    output = tmp_path / "output"
    output.mkdir()
    coordinator = SequenceCoordinatorRegistry(
        production_registry=production,
        output_root_factory=lambda: output,
        private_root_factory=lambda: tmp_path / "private",
        # The inspected count is the one the bind admitted, as the real inspector checks.
        artifact_inspector=lambda _payload, **expected: ObservedVideoArtifact(
            "mp4", (expected["expected_frames"], 512, 512, 3)
        ),
        clock=lambda: 100.0,
        clock_ms=lambda: 100_000,
    )
    resource_request = _managed_start_resource_request(3)
    coordinator.reserve_managed_sequence_resources(resource_request)

    responses = [
        _run_child(
            coordinator,
            handle,
            authority,
            resource_request,
            ordinal,
            output,
            degraded=degraded if ordinal == 2 else None,
        )
        for ordinal in (1, 2, 3)
    ]
    joined_second = (JOINED_FRAMES, GENERATED_FRAMES, PIN_FRAMES)
    cut = (CUT_FRAMES, CUT_FRAMES, 0)
    second_shape = cut if degraded is not None else joined_second
    # Each child's own response projects its run with the trim it was bound with.
    assert _geometry(responses[0].production)[0] == cut
    assert _geometry(responses[1].production)[1] == second_shape
    assert _geometry(responses[2].production)[2] == joined_second

    children = _publish_run(coordinator, handle, authority, resource_request)
    assert [child.head_trim_frames for child in children] == [
        0,
        0 if degraded is not None else PIN_FRAMES,
        PIN_FRAMES,
    ]

    accepted = production._entries[handle].accepted_authorities
    assert [(item.segment_id, item.head_trim_frames) for item in accepted.head_trims] == (
        [(third, PIN_FRAMES)]
        if degraded is not None
        else [(second, PIN_FRAMES), (third, PIN_FRAMES)]
    )
    assert [record.segment_id for record in accepted.degraded_joins] == (
        [second] if degraded is not None else []
    )
    read = production.dispatch(
        {
            "schema": ACTION_SCHEMA,
            "request_id": "joined.geometry.read",
            "action": "read_projection",
            "payload": {"workspace_handle": handle},
        }
    ).projection
    assert isinstance(read, ProductionWorkbenchProjection)
    assert _geometry(read) == [cut, second_shape, joined_second]


@pytest.mark.parametrize("degraded", [None, DEGRADED_REASON])
def test_a_joined_child_keeps_its_preview_at_the_delivered_length(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, degraded: str | None
) -> None:
    # Ten second segments: a cut delivers the shown 243 frames, a pinned join 255.
    monkeypatch.setattr(
        "comfyui_h3_context.adapters.comfyui_media_preview.ensure_media_preview_route_registered",
        lambda: True,
    )
    production, handle, authority = _plan(seconds=10)
    second = _ids(authority)[1]
    if degraded is not None:
        _degrade(production, authority, second, degraded)
    output = tmp_path / "output"
    output.mkdir()
    coordinator = SequenceCoordinatorRegistry(
        production_registry=production,
        output_root_factory=lambda: output,
        private_root_factory=lambda: tmp_path / "private",
        artifact_inspector=lambda _payload, **expected: ObservedVideoArtifact(
            "mp4", (expected["expected_frames"], 512, 512, 3)
        ),
        clock=lambda: 100.0,
        clock_ms=lambda: 100_000,
    )
    resource_request = _managed_start_resource_request(3)
    coordinator.reserve_managed_sequence_resources(resource_request)

    for ordinal in (1, 2, 3):
        _run_child(
            coordinator,
            handle,
            authority,
            resource_request,
            ordinal,
            output,
            degraded=degraded if ordinal == 2 else None,
        )

    _publish_run(coordinator, handle, authority, resource_request)
    projection = production.dispatch(
        {
            "schema": ACTION_SCHEMA,
            "request_id": "joined.preview.read",
            "action": "read_projection",
            "payload": {"workspace_handle": handle},
        }
    ).projection
    assert isinstance(projection, ProductionWorkbenchProjection)
    rows = {item.segment_id: item for item in projection.outputs}
    durations = []
    for ordinal in (1, 2, 3):
        row = rows[_segment_id(authority, ordinal)]
        assert row.preview is True, ordinal
        source = production.admit_media_preview_source(
            workspace_handle=projection.workspace_handle,
            expected_workspace_revision=projection.workspace_revision,
            expected_workspace_fingerprint=projection.workspace_fingerprint,
            output_handle=row.output_handle,
        )
        durations.append(source.duration_ms)
    # 243 frames last 10125 ms and 255 frames 10625 ms.
    assert durations == [10125, 10125 if degraded is not None else 10625, 10625]
