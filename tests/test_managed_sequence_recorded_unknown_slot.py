"""A managed sequence whose recorded segment lost its report can be cancelled without a restart.

The parent recorded the segment's prompt, then the stream or the terminal report was lost. Nothing
reports the terminal before the parent's active deadline, or the parent was cancelled while the
segment ran and the report never came. The child owner (the coordinator) answers "not held" once
its own bounded wait is over; the parent then releases its active segment, its reservations and the
Production workspace, and keeps the slot as unknown ownership with its prompt id. No result is
claimed for it.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest
import test_m23_15_sequence_coordinator as coordinator_fixtures
import test_m26_04_managed_sequence_service as service_fixtures
import test_managed_sequence_expiry_recovery as recovery

from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.core.managed_sequence import (
    MAX_SEQUENCE_RECOVERY_ACTIONS,
    ManagedSequenceStateV1,
    SequenceSlotStateV1,
    cancel_managed_sequence,
)

_PRODUCT_TIMEOUT_MS = 3_600_000
_PROMPT_ID = "prompt.model.1"


@pytest.fixture(autouse=True)
def _product_observation_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    original = coordinator_fixtures._observation
    monkeypatch.setattr(
        coordinator_fixtures,
        "_observation",
        lambda: {**original(), "timeout_ms": _PRODUCT_TIMEOUT_MS},
    )


def _scenario(tmp_path: Path) -> recovery._Scenario:
    """A one-segment scenario wired like production: the child owner answers the prompt probe.

    ``build_managed_sequence_service`` binds ``managed_child_holds_host_prompt``; the shared
    fixture binds only the child transition, which leaves every unknown-ownership child retained.
    """

    scenario = recovery._Scenario(tmp_path)
    scenario.service._lease_transition_owner.bind_child_prompt_probe(
        scenario.coordinator.managed_child_holds_host_prompt
    )
    return scenario


def _recorded_submission(scenario: recovery._Scenario) -> None:
    """The coordinator accepts the submission and the parent records the same prompt."""

    submitted = coordinator_fixtures._submit(
        scenario.coordinator, scenario.coordinator._response(scenario.child, "prepared")
    )
    scenario.service.record_submission(
        service_module.RecordManagedSequenceSubmissionRequestV1(
            authority=scenario.authority("submission.parent"),
            segment_id=scenario.segment,
            child_run_handle=scenario.run,
            child_state_fingerprint=submitted.sequence.state.fingerprint,
            queue_prompt_id=_PROMPT_ID,
            timeout_ms=_PRODUCT_TIMEOUT_MS,
            active_workflow_fingerprint=service_fixtures._fp("workflow.synthetic"),
            previous_owned_projection_fingerprint=service_fixtures._fp("graph.before"),
            written_owned_projection_fingerprint=service_fixtures._fp("graph.owned"),
        )
    )
    slot = scenario.entry.sequence.slots[0]
    assert slot.state is SequenceSlotStateV1.SUBMITTED and slot.queue_prompt_id == _PROMPT_ID


def _past_the_active_deadline(scenario: recovery._Scenario) -> None:
    lease = scenario.entry.sequence.lease
    assert lease is not None and lease.active_deadline is not None
    scenario.now = lease.active_deadline + 1.0


def _cancel(scenario: recovery._Scenario, label: str) -> None:
    """The panel's Cancel past the deadline: the first call may publish the expiry first."""

    try:
        scenario.service.cancel(scenario.authority(f"cancel.{label}.first"))
    except service_module.ManagedSequenceServiceError as exc:
        assert exc.code == "lease_expired"
        scenario.service.cancel(scenario.authority(f"cancel.{label}.second"))


def _assert_settled(scenario: recovery._Scenario) -> None:
    """The parent released everything it held and kept the slot as unknown ownership."""

    sequence = scenario.entry.sequence
    assert sequence.state is ManagedSequenceStateV1.CANCELLED
    assert sequence.active_segment_id is None
    slot = sequence.slots[0]
    assert slot.state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert slot.queue_prompt_id == _PROMPT_ID
    assert sequence.ledger_reservation is not None and sequence.ledger_reservation.released
    assert sequence.artifact_reservation is not None and sequence.artifact_reservation.released
    assert scenario.run not in scenario.coordinator._runs
    assert scenario.child.production.workspace_handle not in scenario.production._entries
    held = scenario.entry.production_workspace_handle
    assert held is not None and not scenario.service.workspace_holds_live_parent(held)


def test_cancel_past_the_deadline_settles_a_recorded_slot_and_frees_the_next_sequence(
    tmp_path: Path,
) -> None:
    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    _past_the_active_deadline(scenario)
    _cancel(scenario, "past")
    _assert_settled(scenario)
    authorized = scenario.service.authorize(
        service_fixtures._authorize_request("authorize.replacement")
    )
    assert authorized.parent_sequence_id != scenario.authorized.parent_sequence_id


def test_cancel_during_the_segment_with_the_report_lost_is_settled_once_the_child_gave_up(
    tmp_path: Path,
) -> None:
    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    scenario.service.cancel(scenario.authority("cancel.during"))
    cancelled = scenario.entry.sequence
    assert cancelled.state is ManagedSequenceStateV1.CANCELLED
    assert cancelled.slots[0].state is SequenceSlotStateV1.SUBMITTED
    assert cancelled.active_segment_id == scenario.segment
    _past_the_active_deadline(scenario)
    scenario.now += 24 * 3600.0
    authorized = scenario.service.authorize(
        service_fixtures._authorize_request("authorize.replacement")
    )
    assert authorized.parent_sequence_id != scenario.authorized.parent_sequence_id


def test_a_read_after_the_child_gave_up_settles_a_cancelled_parent_without_a_replacement(
    tmp_path: Path,
) -> None:
    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    scenario.service.cancel(scenario.authority("cancel.during"))
    _past_the_active_deadline(scenario)
    scenario.service.read_projection(
        scenario.authorized.parent_sequence_id, scenario.entry.read_authority_fingerprint
    )
    _assert_settled(scenario)


def test_a_child_the_owner_still_holds_is_never_settled_by_cancel_a_read_or_a_replacement(
    tmp_path: Path,
) -> None:
    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    scenario.service.mark_unknown_ownership(
        service_module.UnknownManagedSequenceOwnershipRequestV1(
            authority=scenario.authority("unknown.early"),
            segment_id=scenario.segment,
            queue_prompt_id=_PROMPT_ID,
        )
    )
    assert scenario.entry.sequence.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    scenario.service.cancel(scenario.authority("cancel.early"))
    held = scenario.entry.sequence
    assert held.active_segment_id == scenario.segment
    assert held.ledger_reservation is not None and not held.ledger_reservation.released
    for label in ("one", "two"):
        scenario.service.read_projection(
            scenario.authorized.parent_sequence_id, scenario.entry.read_authority_fingerprint
        )
        with pytest.raises(
            service_module.ManagedSequenceServiceError, match="active_sequence_capacity"
        ):
            scenario.service.authorize(service_fixtures._authorize_request(f"authorize.{label}"))
    assert scenario.entry.sequence is held
    assert scenario.run in scenario.coordinator._runs
    # The same entries settle it once the child owner's bounded wait is over.
    _past_the_active_deadline(scenario)
    scenario.service.read_projection(
        scenario.authorized.parent_sequence_id, scenario.entry.read_authority_fingerprint
    )
    _assert_settled(scenario)
    scenario.service.authorize(service_fixtures._authorize_request("authorize.after"))


def test_a_repeat_cancel_after_the_settlement_releases_nothing_twice(tmp_path: Path) -> None:
    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    _past_the_active_deadline(scenario)
    _cancel(scenario, "past")
    _assert_settled(scenario)
    settled = scenario.entry.sequence
    with pytest.raises(service_module.ManagedSequenceServiceError, match="mutation_no_change"):
        scenario.service.cancel(scenario.authority("cancel.again"))
    assert scenario.entry.sequence is settled


def test_a_late_terminal_for_a_settled_slot_is_refused_as_before(tmp_path: Path) -> None:
    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    _past_the_active_deadline(scenario)
    _cancel(scenario, "past")
    settled = scenario.entry.sequence
    with pytest.raises(service_module.ManagedSequenceServiceError):
        scenario.service.record_terminal(
            service_module.RecordManagedSequenceTerminalRequestV1(
                authority=scenario.authority("terminal.late"),
                segment_id=scenario.segment,
                queue_prompt_id=_PROMPT_ID,
                kind="error",
                terminal_fingerprint=service_fixtures._fp("terminal.late"),
            )
        )
    assert scenario.entry.sequence is settled


def test_an_unknown_slot_that_still_holds_its_active_segment_never_retires(
    tmp_path: Path,
) -> None:
    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    _past_the_active_deadline(scenario)
    scenario.expire()
    paused = scenario.entry.sequence
    assert paused.state is ManagedSequenceStateV1.PAUSED_UNKNOWN_OWNERSHIP
    assert paused.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert paused.active_segment_id == scenario.segment
    assert not service_module.ManagedSequenceService._can_retire(scenario.entry)
    held = scenario.entry.production_workspace_handle
    assert held is not None and scenario.service.workspace_holds_live_parent(held)


def test_a_settlement_consumes_no_recovery_row_even_when_the_ledger_has_none_left(
    tmp_path: Path,
) -> None:
    """After a retry the ledger has used its recovery rows; the settlement still releases."""

    # Imported here, not at module level: the file must still collect on the code before the item,
    # so that its other tests fail there for their behaviour and not for a missing name.
    from comfyui_h3_context.core.managed_sequence import settle_cancelled_given_up_child

    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    sequence = scenario.entry.sequence
    cancelled = cancel_managed_sequence(sequence, expected_revision=sequence.revision)
    assert cancelled.state is ManagedSequenceStateV1.CANCELLED
    assert cancelled.slots[0].state is SequenceSlotStateV1.SUBMITTED
    ledger = cancelled.ledger_reservation
    assert ledger is not None and not ledger.released
    exhausted = replace(
        cancelled,
        slots=(replace(cancelled.slots[0], attempt_epoch=2),),
        ledger_reservation=replace(ledger, recovery_rows_consumed=MAX_SEQUENCE_RECOVERY_ACTIONS),
    )
    given_up = frozenset({scenario.segment})
    settled = settle_cancelled_given_up_child(
        exhausted, expected_revision=exhausted.revision, given_up_children=given_up
    )
    assert settled.active_segment_id is None
    assert settled.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert settled.slots[0].queue_prompt_id == _PROMPT_ID
    assert settled.ledger_reservation is not None and settled.ledger_reservation.released
    assert settled.ledger_reservation.recovery_rows_consumed == MAX_SEQUENCE_RECOVERY_ACTIONS, (
        "a settlement is the service's own publication and consumes no recovery row"
    )
    assert settled.artifact_reservation is not None and settled.artifact_reservation.released
    # A child owner that still holds the child settles nothing.
    assert (
        settle_cancelled_given_up_child(
            exhausted, expected_revision=exhausted.revision, given_up_children=frozenset()
        )
        is exhausted
    )
    # A parent that is not cancelled is never settled by this transition.
    assert (
        settle_cancelled_given_up_child(
            sequence, expected_revision=sequence.revision, given_up_children=given_up
        )
        is sequence
    )


def test_a_same_plan_generate_after_a_settled_cancel_authorizes_anew_and_starts(
    tmp_path: Path,
) -> None:
    """The settled unknown slot frees the parent, so the same plan's Generate must not replay it.

    The panel derives the authorize request id from the two plan fingerprints, so the second
    Generate of an unchanged plan sends the first request again, byte for byte.
    """

    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    _past_the_active_deadline(scenario)
    _cancel(scenario, "past")
    _assert_settled(scenario)
    first_parent = scenario.authorized.parent_sequence_id
    again = scenario.service.authorize(service_fixtures._authorize_request())
    assert again.replayed is False
    assert again.parent_sequence_id != first_parent
    assert scenario.entry.sequence.authorization.sequence_id == again.parent_sequence_id
    ledger = scenario.service._ledger["authorize.sequence.1"]
    assert ledger.result.parent_sequence_id == again.parent_sequence_id
    scenario.authorized = again
    started = scenario.start("start.same.plan")
    assert started.state is ManagedSequenceStateV1.ACTIVE


def test_a_same_plan_generate_while_the_slot_is_unsettled_is_refused_never_replayed(
    tmp_path: Path,
) -> None:
    """A host-owned unknown slot keeps the parent: capacity answers, nothing is replayed."""

    scenario = _scenario(tmp_path)
    _recorded_submission(scenario)
    scenario.service.mark_unknown_ownership(
        service_module.UnknownManagedSequenceOwnershipRequestV1(
            authority=scenario.authority("unknown.early"),
            segment_id=scenario.segment,
            queue_prompt_id=_PROMPT_ID,
        )
    )
    scenario.service.cancel(scenario.authority("cancel.early"))
    held = scenario.entry.sequence
    assert (
        held.state is ManagedSequenceStateV1.CANCELLED
        and held.active_segment_id == scenario.segment
    )
    for _ in range(2):
        with pytest.raises(
            service_module.ManagedSequenceServiceError, match="active_sequence_capacity"
        ):
            scenario.service.authorize(service_fixtures._authorize_request())
    assert scenario.entry.sequence is held
    # Once the child owner has given up on it, the same request authorizes anew.
    _past_the_active_deadline(scenario)
    scenario.service.read_projection(
        scenario.authorized.parent_sequence_id, scenario.entry.read_authority_fingerprint
    )
    _assert_settled(scenario)
    again = scenario.service.authorize(service_fixtures._authorize_request())
    assert again.replayed is False
    assert again.parent_sequence_id != scenario.authorized.parent_sequence_id
