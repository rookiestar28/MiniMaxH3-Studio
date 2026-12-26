"""Generate again on the same plan after a Cancel; after a finished film, in a new project.

The client derives the authorize request id from the plan alone, so the same plan sends the same
id and the same body again. The service used to replay that id from its ledger before it looked at
the parent the old answer names: after a Cancel or a finished film the replay handed back the dead
parent, the Start under it reused the first Start's id with a fresh qualification and answered
``request_id_conflict``, and the panel kept the dead parent until a page reload.

The contract these tests pin (``authorize`` only; Start, Cancel and every other action keep their
replays):

* the same id with a different body is ``request_id_conflict`` in every state;
* the same id with the same body is replayed only while the parent it names is live (the service's
  current entry, neither cancelled nor succeeded; a paused parent is live);
* otherwise it authorizes anew, replacing the old ledger row, and the capacity rules apply. A
  finished film is the exception: its project holds the results, so the plan's claim is refused
  ``generation_authority_closed`` and nothing changes. A new project from the same Context imports
  the same plan and authorizes anew.

Real registries, coordinator and managed service (the harness of
``test_managed_generation_publication_bridge.py``). Every case that makes a new parent goes on
through its Start and its first segment's recorded submission.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest
from test_m23_15_sequence_coordinator import _action, _fp, _observation, _required_response
from test_m26_04_managed_sequence_service import _qualification
from test_managed_generation_publication_bridge import _PublicationBridge
from test_production_import import _request

from comfyui_h3_context.adapters.managed_sequence_service import (
    AuthorizeManagedSequenceRequestV1,
    BindManagedSequenceChildRequestV1,
    ManagedChildCorrelationV1,
    ManagedPreparedGraphObservationV1,
    ManagedSequenceMutationAuthorityV1,
    ManagedSequenceMutationResultV1,
    ManagedSequenceService,
    ManagedSequenceServiceError,
    MarkManagedSequenceInvocationUnknownRequestV1,
    PrepareManagedSequenceChildRequestV1,
    RecordManagedSequenceSubmissionRequestV1,
    StartManagedSequenceRequestV1,
)
from comfyui_h3_context.core.managed_sequence import (
    ManagedSequenceStateV1,
    SequenceSlotStateV1,
)
from comfyui_h3_context.core.production_workbench import ProductionWorkbenchProjection
from comfyui_h3_context.core.segment_workspace import derive_segment_manifests


def _bridge(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[_PublicationBridge, AuthorizeManagedSequenceRequestV1]:
    """A started first parent, and the exact authorize request the harness sent for it."""

    seen: list[AuthorizeManagedSequenceRequestV1] = []
    original = ManagedSequenceService.authorize

    def recording(
        self: ManagedSequenceService, request: AuthorizeManagedSequenceRequestV1
    ) -> ManagedSequenceMutationResultV1:
        seen.append(request)
        return original(self, request)

    monkeypatch.setattr(ManagedSequenceService, "authorize", recording)
    bridge = _PublicationBridge(tmp_path, monkeypatch)
    monkeypatch.setattr(ManagedSequenceService, "authorize", original)
    assert len(seen) == 1
    return bridge, seen[0]


def _same_plan_request(
    bridge: _PublicationBridge, request: AuthorizeManagedSequenceRequestV1
) -> AuthorizeManagedSequenceRequestV1:
    """What the client sends for the same plan now: the current workspace, the same ids."""

    entry = bridge.production._entries[bridge.handle]
    assert entry.automatic_plan is not None
    current = replace(
        request,
        expected_workspace_revision=entry.workspace.revision,
        expected_workspace_fingerprint=entry.workspace.fingerprint,
        expected_plan_fingerprint=entry.automatic_plan.fingerprint,
    )
    # The premise of the product flow: nothing in the body moved, so the id and the body repeat.
    assert current == request, "the same plan must send the same authorize request again"
    return current


def _import_in_a_new_project(
    bridge: _PublicationBridge, request: AuthorizeManagedSequenceRequestV1
) -> AuthorizeManagedSequenceRequestV1:
    """Create planned project: the same plan imported into a new project from the same Context.

    The bridge then drives the new project; returns the authorize request for its plan.
    """

    created = bridge.production.dispatch(
        {
            "schema": "h3.context.production_workbench.action.v1",
            "request_id": "r2.create",
            "action": "create_workspace_from_context",
            "payload": {"context_workspace_handle": bridge.source.workspace_id},
        }
    ).projection
    assert isinstance(created, ProductionWorkbenchProjection)
    imported = bridge.production.import_automatic_plan(
        replace(_request(created, bridge.context, bridge.proposal), request_id="r2.import"),
        planning_context=bridge.context,
        proposal=bridge.proposal,
        materialize=bridge.materialize,
    ).projection
    bridge.handle = created.workspace_handle
    bridge.original = bridge.production.claim_automatic_plan_authority(
        bridge.handle,
        expected_workspace_revision=imported.workspace_revision,
        expected_workspace_fingerprint=imported.workspace_fingerprint,
        expected_plan_fingerprint=imported.plan_fingerprint,
    )
    bridge.manifests = derive_segment_manifests(bridge.original.workspace)
    return replace(
        request,
        request_id="r2.authorize",
        workspace_handle=bridge.handle,
        expected_workspace_revision=imported.workspace_revision,
        expected_workspace_fingerprint=imported.workspace_fingerprint,
        expected_plan_fingerprint=imported.plan_fingerprint,
    )


def _cancel_when_retirable(bridge: _PublicationBridge) -> ManagedSequenceMutationAuthorityV1:
    """Cancel after the first segment finished, and settle until the parent can retire.

    Returns the Cancel's own authority, so a test can send the very same request again.
    """

    bridge.complete_child(0)
    authority = bridge.mutation("bridge.cancel")
    bridge.parent = bridge.service.cancel(authority)
    entry = bridge.service._entry
    assert entry is not None
    assert entry.sequence.state is ManagedSequenceStateV1.CANCELLED
    assert bridge.service._can_retire(entry)
    return authority


def _finish_film(bridge: _PublicationBridge) -> None:
    bridge.complete_child(0)
    bridge.complete_child(1)
    entry = bridge.service._entry
    assert entry is not None
    assert entry.sequence.state is ManagedSequenceStateV1.SUCCEEDED
    assert bridge.service._can_retire(entry)


def _assert_authorize_row_replaced(
    bridge: _PublicationBridge,
    request: AuthorizeManagedSequenceRequestV1,
    second: ManagedSequenceMutationResultV1,
    rows_before: int,
) -> None:
    """The old row is replaced, not added, and the new row is the newest in the bounded ledger.

    Right after the second authorize, before Start adds rows: one row answers the id and it names
    the new parent, the ledger did not grow, and that row sits at the end like every new row (an
    in-place overwrite would keep the old row's age, and the eviction loop would count it).
    """

    ledger = bridge.service._ledger
    assert ledger[request.request_id].result.parent_sequence_id == second.parent_sequence_id
    assert len(ledger) == rows_before
    assert next(reversed(ledger)) == request.request_id


def _start(
    bridge: _PublicationBridge, authorized: ManagedSequenceMutationResultV1, request_id: str
) -> ManagedSequenceMutationResultV1:
    entry = bridge.service._entry
    assert entry is not None
    return bridge.service.start(
        StartManagedSequenceRequestV1(
            request_id=request_id,
            parent_sequence_id=authorized.parent_sequence_id,
            expected_revision=authorized.revision,
            authorization_fingerprint=authorized.authorization_fingerprint,
        ),
        qualification=_qualification(entry.sequence.authorization),
    )


def _bind_first_child(
    bridge: _PublicationBridge, parent: ManagedSequenceMutationResultV1, tag: str
) -> tuple[ManagedSequenceMutationResultV1, ManagedPreparedGraphObservationV1]:
    """Prepare and bind the first segment of ``parent``; every request id carries ``tag``."""

    segment_id = bridge.manifests[0].segment_id
    prepared = bridge.service.prepare_child(
        PrepareManagedSequenceChildRequestV1(
            request_id=f"{tag}.prepare",
            parent_sequence_id=parent.parent_sequence_id,
            expected_revision=parent.revision,
            authorization_fingerprint=parent.authorization_fingerprint,
            segment_id=segment_id,
            predecessor_terminal_fingerprint=None,
        )
    )
    assert prepared.execution is not None
    observation = ManagedPreparedGraphObservationV1.from_wire(
        {
            **_observation(),
            "expected_frames": 362,
            "graph_fingerprint": _fp(f"{tag}.graph"),
            "compiled_prompt_fingerprint": _fp(f"{tag}.prompt"),
            "owned_projection_fingerprint": _fp(f"{tag}.owned"),
        }
    )
    bound = bridge.service.bind_child(
        BindManagedSequenceChildRequestV1(
            request_id=f"{tag}.bind",
            parent_sequence_id=prepared.parent_sequence_id,
            expected_revision=prepared.revision,
            authorization_fingerprint=prepared.authorization_fingerprint,
            segment_id=segment_id,
            eligible_execution_fingerprint=prepared.execution.fingerprint,
            materialization_receipt_fingerprint=bridge.original.materialization_receipts[
                0
            ].fingerprint,
            graph_fingerprint=observation.graph_fingerprint,
            compiled_prompt_fingerprint=observation.compiled_prompt_fingerprint,
            owned_projection_fingerprint=observation.owned_projection_fingerprint,
            previous_owned_projection_fingerprint=_fp(f"{tag}.owned.before"),
            active_workflow_fingerprint=_fp(f"{tag}.workflow"),
            correlation=ManagedChildCorrelationV1(
                pending_correlation_id=f"managed.pending.{tag}",
                execution_node_id="node.shell",
            ),
            observation=observation,
        )
    )
    assert bound.child_authority is not None, bridge.binding_failures
    return bound, observation


def _record_first_submission(
    bridge: _PublicationBridge,
    bound: ManagedSequenceMutationResultV1,
    observation: ManagedPreparedGraphObservationV1,
    tag: str,
) -> ManagedSequenceMutationResultV1:
    """What the runner does after the host accepted the prompt: the coordinator, then the parent."""

    assert bound.child_authority is not None
    child = _required_response(
        bridge.coordinator.dispatch(
            _action(
                f"{tag}.child.read",
                "read_sequence",
                {"run_handle": bound.child_authority.run_handle},
            )
        )
    )
    command = child.sequence.eligible_commands[0]
    prompt_id = f"prompt.{tag}"
    submitted = _required_response(
        bridge.coordinator.dispatch(
            _action(
                f"{tag}.submit",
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
    bridge.parent = bound
    recorded = bridge.service.record_submission(
        RecordManagedSequenceSubmissionRequestV1(
            authority=bridge.mutation(f"{tag}.parent.submit"),
            segment_id=bridge.manifests[0].segment_id,
            child_run_handle=child.run_handle,
            child_state_fingerprint=submitted.sequence.state.fingerprint,
            queue_prompt_id=prompt_id,
            timeout_ms=60000,
            active_workflow_fingerprint=_fp(f"{tag}.workflow"),
            previous_owned_projection_fingerprint=_fp(f"{tag}.owned.before"),
            written_owned_projection_fingerprint=observation.owned_projection_fingerprint,
        )
    )
    entry = bridge.service._entry
    assert entry is not None
    first = entry.sequence.slots[0]
    assert first.queue_prompt_id == prompt_id
    assert first.state in {SequenceSlotStateV1.SUBMITTED, SequenceSlotStateV1.RUNNING}
    return recorded


def _go_through_the_first_submission(
    bridge: _PublicationBridge, parent: ManagedSequenceMutationResultV1, tag: str
) -> ManagedSequenceMutationResultV1:
    bound, observation = _bind_first_child(bridge, parent, tag)
    return _record_first_submission(bridge, bound, observation, tag)


# -- R1, R2: the same plan again, after a Cancel and after a finished film ------------------------


def test_the_same_plan_after_cancel_authorizes_anew_and_records_a_first_submission(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Gate R1. Before the repair the answer was the cancelled first parent, replayed."""

    bridge, request = _bridge(tmp_path, monkeypatch)
    first = bridge.authorized
    _cancel_when_retirable(bridge)

    rows_before = len(bridge.service._ledger)
    second = bridge.service.authorize(_same_plan_request(bridge, request))

    assert not second.replayed
    assert second.parent_sequence_id != first.parent_sequence_id
    assert second.state is ManagedSequenceStateV1.AUTHORIZED
    _assert_authorize_row_replaced(bridge, request, second, rows_before)
    # Start with its own id (the id carries the parent), then the first segment's submission.
    started = _start(bridge, second, "r1.start")
    assert started.state is ManagedSequenceStateV1.ACTIVE
    recorded = _go_through_the_first_submission(bridge, started, "r1")
    assert recorded.parent_sequence_id == second.parent_sequence_id


def test_the_same_plan_after_a_finished_film_is_refused_and_a_new_project_authorizes_anew(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Gate R2. After ``SUCCEEDED`` the plan is closed; a new project generates it again."""

    bridge, request = _bridge(tmp_path, monkeypatch)
    first = bridge.authorized
    _finish_film(bridge)
    finished = bridge.service._entry
    ledger_before = dict(bridge.service._ledger)

    with pytest.raises(ManagedSequenceServiceError) as raised:
        bridge.service.authorize(_same_plan_request(bridge, request))

    # Neither the dead parent's replay nor a new parent, and nothing moved.
    assert raised.value.code == "generation_authority_closed"
    assert bridge.service._entry is finished
    assert finished is not None and finished.sequence.state is ManagedSequenceStateV1.SUCCEEDED
    assert dict(bridge.service._ledger) == ledger_before

    second = bridge.service.authorize(_import_in_a_new_project(bridge, request))

    assert not second.replayed
    assert second.parent_sequence_id != first.parent_sequence_id
    started = _start(bridge, second, "r2.start")
    recorded = _go_through_the_first_submission(bridge, started, "r2")
    assert recorded.parent_sequence_id == second.parent_sequence_id


# -- R3: a live duplicate is still a replay --------------------------------------------------------


def test_a_duplicate_authorize_while_the_parent_is_live_is_replayed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Gate R3, active and paused. (Authorized, not started: the existing idempotency test.)"""

    bridge, request = _bridge(tmp_path, monkeypatch)
    first = bridge.authorized
    assert bridge.service._entry is not None
    assert bridge.service._entry.sequence.state is ManagedSequenceStateV1.ACTIVE

    again = bridge.service.authorize(request)
    assert again.replayed and again.parent_sequence_id == first.parent_sequence_id

    # A paused parent is still live: the child is bound, then the host outcome is unknown.
    bound, observation = _bind_first_child(bridge, bridge.parent, "r3")
    assert bound.child_authority is not None
    bridge.parent = bound
    bridge.service.mark_invocation_unknown(
        MarkManagedSequenceInvocationUnknownRequestV1(
            authority=bridge.mutation("r3.unknown"),
            segment_id=bridge.manifests[0].segment_id,
            child_run_handle=bound.child_authority.run_handle,
            timeout_ms=60000,
            active_workflow_fingerprint=_fp("r3.workflow"),
            previous_owned_projection_fingerprint=_fp("r3.owned.before"),
            written_owned_projection_fingerprint=observation.owned_projection_fingerprint,
        )
    )
    entry = bridge.service._entry
    assert entry is not None
    assert entry.sequence.state is ManagedSequenceStateV1.PAUSED_UNKNOWN_OWNERSHIP
    paused = bridge.service.authorize(request)
    assert paused.replayed and paused.parent_sequence_id == first.parent_sequence_id


# -- R4: a different body under the same id conflicts in every state -------------------------------


@pytest.mark.parametrize("state", ["live", "cancelled", "succeeded"])
def test_a_different_body_under_the_same_id_conflicts_in_every_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, state: str
) -> None:
    """Gate R4. The strict half of the idempotency contract never relaxes."""

    bridge, request = _bridge(tmp_path, monkeypatch)
    if state == "cancelled":
        _cancel_when_retirable(bridge)
    elif state == "succeeded":
        _finish_film(bridge)
    other = replace(request, generation_plan_fingerprint=_fp("r4.another.generation.plan"))

    with pytest.raises(ManagedSequenceServiceError) as raised:
        bridge.service.authorize(other)

    assert raised.value.code == "request_id_conflict"


# -- R5: Start and Cancel replays are unchanged ----------------------------------------------------


def test_start_and_cancel_replays_are_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Gate R5. Their ids carry the parent id, so a new parent has new ids."""

    bridge, request = _bridge(tmp_path, monkeypatch)
    first = bridge.authorized
    start_again = _start(bridge, first, "bridge.start")
    assert start_again.replayed and start_again.parent_sequence_id == first.parent_sequence_id

    cancel = _cancel_when_retirable(bridge)
    cancel_again = bridge.service.cancel(cancel)
    assert cancel_again.replayed and cancel_again.state is ManagedSequenceStateV1.CANCELLED

    second = bridge.service.authorize(_same_plan_request(bridge, request))
    assert second.parent_sequence_id != first.parent_sequence_id
    # The first parent's Start id still answers from the ledger; it is a different request now.
    with pytest.raises(ManagedSequenceServiceError) as raised:
        _start(bridge, second, "bridge.start")
    assert raised.value.code == "request_id_conflict"


# -- R6: a reload re-adopts the live parent --------------------------------------------------------


def test_a_reloaded_page_readopts_the_live_parent_and_goes_on_to_a_first_submission(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Gate R6. A fresh runner sends what the old one sent: the same ids and the same bodies."""

    bridge, request = _bridge(tmp_path, monkeypatch)
    first = bridge.authorized

    adopted = bridge.service.authorize(request)
    assert adopted.replayed and adopted.parent_sequence_id == first.parent_sequence_id
    # Its Start (the same id and body) is the stored answer of the live parent.
    started = _start(bridge, adopted, "bridge.start")
    assert started.replayed and started.parent_sequence_id == first.parent_sequence_id
    assert bridge.service._entry is not None
    assert bridge.service._entry.sequence.state is ManagedSequenceStateV1.ACTIVE

    recorded = _go_through_the_first_submission(bridge, bridge.parent, "r6")
    assert recorded.parent_sequence_id == first.parent_sequence_id
