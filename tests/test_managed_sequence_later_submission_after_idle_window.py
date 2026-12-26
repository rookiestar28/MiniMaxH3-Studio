"""A later child's submission after the 900 s idle window, and Cancel after an unknown pause.

The parent lease and the coordinator each judge the pre-submit deadline of a bound child. The
parent spends its idle phase at the first recorded submission (``idle_expiry_handled``). The
coordinator used to keep judging every later bound child against Start + 900 s, marked the expiry
pending, and refused the submission report with ``lease_active``. The runner reads that refusal as
an ambiguous queue outcome and pauses the sequence with unknown ownership.

Part A makes the parent the only judge once a first submission is recorded. Part B stops a "not
expired" answer from refusing every later coordinator action. Part C lets Cancel (and the lease
expiry) settle a slot whose prompt was never recorded, so the parent can retire and the
Production workspace is released without a server restart.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Any, cast

import pytest
import test_m23_15_sequence_coordinator as coordinator_fixtures
import test_m26_04_managed_sequence_service as service_fixtures
import test_managed_sequence_expiry_recovery as recovery

from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.adapters.comfyui_sequence_coordinator import (
    SequenceCoordinatorError,
    SequenceCoordinatorResponse,
)
from comfyui_h3_context.core.managed_sequence import (
    MANAGED_SEQUENCE_IDLE_SECONDS,
    ManagedSequenceError,
    ManagedSequenceStateV1,
    SequenceSlotStateV1,
    expire_managed_sequence_lease,
    mark_managed_sequence_unknown_ownership,
    read_managed_sequence_projection,
    record_managed_sequence_artifact,
    record_managed_sequence_running,
    record_managed_sequence_terminal,
)

# What the product sends: the frontend's ``timeout_ms`` for a managed child.
_PRODUCT_TIMEOUT_MS = 3_600_000
# Film B v3, attempt 2: the fifth submission reached the host about this long after the deadline.
_LATE_BY_SECONDS = 15.0


@pytest.fixture(autouse=True)
def _product_observation_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    """The shared fixture observes a 60 s timeout; the product's runner observes 3_600_000 ms."""

    original = coordinator_fixtures._observation
    monkeypatch.setattr(
        coordinator_fixtures,
        "_observation",
        lambda: {**original(), "timeout_ms": _PRODUCT_TIMEOUT_MS},
    )


def _later_child_scenario(tmp_path: Path) -> recovery._Scenario:
    """A bound child whose parent has already recorded an earlier submission.

    The one-segment fixture binds its only child before any submission, so the lease is moved
    to the value that every recorded submission and terminal leaves (``idle_expiry_handled`` is
    set and the active deadline is cleared by a success): the state of every child after the
    first. Nothing else is touched. The clock then stands past Start + 900 s. The real
    multi-segment sequence is covered by ``test_managed_sequence_long_sequence.py``.
    """

    scenario = recovery._Scenario(tmp_path)
    sequence = scenario.entry.sequence
    lease = sequence.lease
    assert lease is not None
    assert lease.active_deadline is None and not lease.idle_expiry_handled
    scenario.entry.sequence = replace(sequence, lease=replace(lease, idle_expiry_handled=True))
    scenario.now = lease.idle_deadline + _LATE_BY_SECONDS
    assert lease.idle_deadline - lease.created_at == MANAGED_SEQUENCE_IDLE_SECONDS
    return scenario


def _submit_bound_child(scenario: recovery._Scenario) -> SequenceCoordinatorResponse:
    return coordinator_fixtures._submit(
        scenario.coordinator, scenario.coordinator._response(scenario.child, "prepared")
    )


def _read(scenario: recovery._Scenario, request_id: str) -> tuple[str, int]:
    """The coordinator's answer to a read of the bound child, as ``(code or "read", status)``."""

    try:
        response = scenario.coordinator.dispatch(
            coordinator_fixtures._action(request_id, "read_sequence", {"run_handle": scenario.run})
        )
    except SequenceCoordinatorError as exc:
        return exc.code, exc.status
    return "read", response.status


def _paused_scenario(tmp_path: Path) -> recovery._Scenario:
    """A one-segment scenario wired like production: the child owner answers the prompt probe.

    ``build_managed_sequence_service`` binds ``managed_child_holds_host_prompt``; the shared
    fixture binds only the child transition, which leaves every unknown-ownership child retained.
    """

    scenario = recovery._Scenario(tmp_path)
    scenario.service._lease_transition_owner.bind_child_prompt_probe(
        scenario.coordinator.managed_child_holds_host_prompt
    )
    return scenario


def _pause_with_unknown_ownership(scenario: recovery._Scenario) -> None:
    """What the runner does when the host queue outcome is ambiguous: no prompt id is recorded."""

    scenario.service.mark_invocation_unknown(
        service_module.MarkManagedSequenceInvocationUnknownRequestV1(
            authority=scenario.authority("invocation.record"),
            segment_id=scenario.segment,
            child_run_handle=scenario.run,
            timeout_ms=_PRODUCT_TIMEOUT_MS,
            active_workflow_fingerprint=service_fixtures._fp("workflow.synthetic"),
            previous_owned_projection_fingerprint=service_fixtures._fp("graph.before"),
            written_owned_projection_fingerprint=service_fixtures._fp("graph.owned"),
        )
    )
    sequence = scenario.entry.sequence
    assert sequence.state is ManagedSequenceStateV1.PAUSED_UNKNOWN_OWNERSHIP
    assert sequence.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert sequence.slots[0].queue_prompt_id is None
    assert sequence.active_segment_id == scenario.segment


def _assert_child_released(scenario: recovery._Scenario) -> None:
    """The coordinator, ManagedRun and Production no longer hold the paused child."""

    assert scenario.run not in scenario.coordinator._runs
    assert scenario.run not in scenario.coordinator._managed._runs
    assert scenario.child.production.workspace_handle not in scenario.production._entries
    assert scenario.resource.bound_child_run_handle is None
    assert not scenario.resource.expiry_pending


def _assert_replacement_works(scenario: recovery._Scenario) -> None:
    """A new sequence can be authorized and started, and the old workspace hold is gone."""

    held_workspace = scenario.entry.production_workspace_handle
    assert held_workspace is not None
    assert not scenario.service.workspace_holds_live_parent(held_workspace)
    authorized = scenario.service.authorize(
        service_fixtures._authorize_request("authorize.replacement")
    )
    assert authorized.parent_sequence_id != scenario.authorized.parent_sequence_id


# -- part A: one owner for the pre-submit deadline ---------------------------------------------


def test_parent_lease_is_alive_after_the_idle_window_once_a_submission_was_recorded(
    tmp_path: Path,
) -> None:
    scenario = _later_child_scenario(tmp_path)
    with pytest.raises(ManagedSequenceError) as alive:
        expire_managed_sequence_lease(
            scenario.entry.sequence,
            expected_revision=scenario.entry.sequence.revision,
            now=scenario.now,
        )
    assert alive.value.code == "lease_active"


def test_later_child_submission_after_the_idle_window_is_accepted(tmp_path: Path) -> None:
    scenario = _later_child_scenario(tmp_path)
    submitted = _submit_bound_child(scenario)
    assert submitted is not None
    assert scenario.child.queue_prompt_id == "prompt.model.1"
    assert not scenario.resource.expiry_pending


def test_later_child_submission_does_not_ask_the_parent_after_a_recorded_submission(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With the first submission recorded the coordinator has no idle deadline left to apply."""

    scenario = _later_child_scenario(tmp_path)
    scenario.resource.first_submission_recorded = True

    def fail(*_args: object, **_kwargs: object) -> None:
        pytest.fail("the parent must not be asked about a lease it has not expired")

    monkeypatch.setattr(scenario.coordinator, "_managed_lease_transition", fail)
    assert _submit_bound_child(scenario) is not None
    assert scenario.child.queue_prompt_id == "prompt.model.1"
    assert not scenario.resource.expiry_pending
    assert scenario.resource.lease_confirmed_at is None


def test_the_first_submission_before_the_idle_window_still_ends_at_the_idle_deadline(
    tmp_path: Path,
) -> None:
    """The first child is unchanged: a bound child never submitted expires at Start + 900."""

    scenario = recovery._Scenario(tmp_path)
    assert not scenario.resource.first_submission_recorded
    scenario.advance()
    scenario.expire()
    scenario.assert_removed()


def test_a_real_submission_records_the_first_submission_on_the_parent_resource(
    tmp_path: Path,
) -> None:
    scenario = recovery._Scenario(tmp_path)
    assert not scenario.resource.first_submission_recorded
    _submit_bound_child(scenario)
    assert scenario.resource.first_submission_recorded


def test_submitted_child_survives_a_quiet_900_seconds(tmp_path: Path) -> None:
    """Rules the ManagedRun sliding TTL out: a managed child is protected from it at bind."""

    scenario = recovery._Scenario(tmp_path)
    submitted = _submit_bound_child(scenario)
    scenario.service.record_submission(
        service_module.RecordManagedSequenceSubmissionRequestV1(
            authority=scenario.authority("submission.record"),
            segment_id=scenario.segment,
            child_run_handle=scenario.run,
            timeout_ms=_PRODUCT_TIMEOUT_MS,
            active_workflow_fingerprint=service_fixtures._fp("workflow.synthetic"),
            previous_owned_projection_fingerprint=service_fixtures._fp("graph.before"),
            written_owned_projection_fingerprint=service_fixtures._fp("graph.owned"),
            child_state_fingerprint=submitted.sequence.state.fingerprint,
            queue_prompt_id="prompt.model.1",
        )
    )
    scenario.now += 901.0
    assert _read(scenario, "quiet.read.1") == ("read", 200)


def test_a_later_child_that_is_never_submitted_ends_at_the_parents_absolute_deadline(
    tmp_path: Path,
) -> None:
    """The client left after an earlier submission: held to the parent's bound, then released."""

    scenario = _later_child_scenario(tmp_path)
    scenario.resource.first_submission_recorded = True
    # Past Start + 900 s the coordinator answers and keeps the child.
    assert _read(scenario, "idle.read.1") == ("read", 200)
    assert scenario.resource.bound_child_run_handle == scenario.run
    assert not scenario.resource.expiry_pending

    lease = scenario.entry.sequence.lease
    assert lease is not None
    scenario.now = max(lease.absolute_deadline, scenario.resource.expires_at) + 1.0
    _read(scenario, "absolute.read.1")
    # The parent decided: the child is released and the parent is paused without a client.
    _assert_child_released(scenario)
    assert scenario.entry.sequence.state is ManagedSequenceStateV1.PAUSED_CLIENT_ABSENT
    assert scenario.entry.sequence.slots[0].state is SequenceSlotStateV1.ELIGIBLE
    # And the coordinator still answers, with an ordinary refusal for the released child.
    code, _status = _read(scenario, "absolute.read.2")
    assert code != "managed_lease_transition_pending"


# -- part B: a "not expired" answer does not wedge the coordinator -----------------------------


def test_a_not_expired_answer_clears_the_pending_expiry_and_the_next_action_succeeds(
    tmp_path: Path,
) -> None:
    """Defence in depth: the coordinator marks expiry (no first submission recorded here), the
    parent says its lease is alive, and every later action must still be answered."""

    scenario = _later_child_scenario(tmp_path)
    assert not scenario.resource.first_submission_recorded
    assert _read(scenario, "alive.read.1") == ("read", 200)
    assert not scenario.resource.expiry_pending
    assert scenario.resource.lease_confirmed_at == scenario.now
    assert not scenario.resource.expiry_transition_complete
    scenario.now += 1.0
    assert _read(scenario, "alive.read.2") == ("read", 200)
    assert scenario.resource.bound_child_run_handle == scenario.run


# -- part C: Cancel frees the host -------------------------------------------------------------


def test_cancel_after_an_unknown_ownership_pause_frees_the_parent_and_the_workspace(
    tmp_path: Path,
) -> None:
    scenario = _paused_scenario(tmp_path)
    _pause_with_unknown_ownership(scenario)
    scenario.service.cancel(scenario.authority("cancel.ambiguous"))

    cancelled = scenario.entry.sequence
    assert cancelled.state is ManagedSequenceStateV1.CANCELLED
    # The slot keeps the truth (no result was observed); only the parent's resources are released.
    assert cancelled.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert cancelled.active_segment_id is None
    assert cancelled.ledger_reservation is not None and cancelled.ledger_reservation.released
    assert cancelled.artifact_reservation is not None and cancelled.artifact_reservation.released
    _assert_child_released(scenario)
    assert _read(scenario, "after.cancel.read")[0] != "managed_lease_transition_pending"
    _assert_replacement_works(scenario)


def test_cancel_after_the_active_deadline_settles_without_host_ownership(
    tmp_path: Path,
) -> None:
    scenario = _paused_scenario(tmp_path)
    _pause_with_unknown_ownership(scenario)
    lease = scenario.entry.sequence.lease
    assert lease is not None and lease.active_deadline is not None
    scenario.now = lease.active_deadline + 1.0

    # Past its deadline the lease owner publishes the truthful pause, and the Cancel then runs on
    # the published sequence in the same call (a Cancel has no host effect). Here that publication
    # settles the unrecorded slot: it used to fail `not_host_owned` and refuse Cancel for good.
    scenario.service.cancel(scenario.authority("cancel.late"))
    cancelled = scenario.entry.sequence
    assert cancelled.state is ManagedSequenceStateV1.CANCELLED
    assert cancelled.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert cancelled.active_segment_id is None
    _assert_child_released(scenario)
    _assert_replacement_works(scenario)


def test_a_late_cancel_works_in_one_call_with_the_revision_held_before_the_pause(
    tmp_path: Path,
) -> None:
    """Gate C4: the panel's runner keeps the revision it adopted at the pause.

    The published expiry moves the revision, so a Cancel that is refused for it leaves the client
    on a revision the server no longer accepts. The Cancel has to succeed on that first call.
    """

    scenario = _paused_scenario(tmp_path)
    _pause_with_unknown_ownership(scenario)
    held = scenario.authority("late.cancel")
    paused_revision = held.expected_revision
    lease = scenario.entry.sequence.lease
    assert lease is not None and lease.active_deadline is not None
    scenario.now = lease.active_deadline + 1.0

    result = scenario.service.cancel(held)

    assert result.state is ManagedSequenceStateV1.CANCELLED
    # Both transitions were published: the settled pause, then the Cancel.
    assert result.revision == paused_revision + 2
    assert scenario.entry.sequence.revision == paused_revision + 2
    assert scenario.entry.sequence.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert scenario.entry.sequence.active_segment_id is None
    _assert_child_released(scenario)
    # The same request id answers from the ledger: no third transition and no `mutation_no_change`.
    again = scenario.service.cancel(held)
    assert again.replayed and again.state is ManagedSequenceStateV1.CANCELLED
    assert again.revision == result.revision
    _assert_replacement_works(scenario)


def test_a_revision_older_than_the_pause_is_still_refused_as_stale(tmp_path: Path) -> None:
    scenario = _paused_scenario(tmp_path)
    _pause_with_unknown_ownership(scenario)
    held = scenario.authority("late.cancel")
    lease = scenario.entry.sequence.lease
    assert lease is not None and lease.active_deadline is not None
    scenario.now = lease.active_deadline + 1.0
    before = scenario.entry.sequence

    older_revision = held.expected_revision - 1
    older = replace(held, request_id="late.cancel.older", expected_revision=older_revision)
    with pytest.raises(service_module.ManagedSequenceServiceError, match="stale_parent"):
        scenario.service.cancel(older)
    # A refused request publishes nothing: not the expiry, not the Cancel.
    assert scenario.entry.sequence is before


def test_every_other_mutation_past_the_active_deadline_still_answers_lease_expired(
    tmp_path: Path,
) -> None:
    scenario = _paused_scenario(tmp_path)
    _pause_with_unknown_ownership(scenario)
    lease = scenario.entry.sequence.lease
    assert lease is not None and lease.active_deadline is not None
    scenario.now = lease.active_deadline + 1.0

    with pytest.raises(service_module.ManagedSequenceServiceError, match="lease_expired"):
        scenario.service.prepare_child(
            service_module.PrepareManagedSequenceChildRequestV1(
                request_id="prepare.after.the.deadline",
                parent_sequence_id=scenario.authorized.parent_sequence_id,
                expected_revision=scenario.entry.sequence.revision,
                authorization_fingerprint=scenario.authorized.authorization_fingerprint,
                segment_id=scenario.segment,
                predecessor_terminal_fingerprint=None,
            )
        )
    # The refusal still publishes the truthful pause first, so the next call is not a late one.
    paused = scenario.entry.sequence
    assert paused.state is ManagedSequenceStateV1.PAUSED_UNKNOWN_OWNERSHIP
    assert paused.active_segment_id is None


def test_lease_expiry_of_an_unrecorded_unknown_slot_releases_the_child_and_cancel_works(
    tmp_path: Path,
) -> None:
    scenario = _paused_scenario(tmp_path)
    _pause_with_unknown_ownership(scenario)
    lease = scenario.entry.sequence.lease
    assert lease is not None and lease.active_deadline is not None
    scenario.now = lease.active_deadline + 1.0

    scenario.expire()
    paused = scenario.entry.sequence
    assert paused.state is ManagedSequenceStateV1.PAUSED_UNKNOWN_OWNERSHIP
    assert paused.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert not paused.client_attached
    assert paused.active_segment_id is None
    _assert_child_released(scenario)

    scenario.service.cancel(scenario.authority("cancel.after.expiry"))
    assert scenario.entry.sequence.state is ManagedSequenceStateV1.CANCELLED
    _assert_replacement_works(scenario)


def test_settling_never_gives_an_unknown_ownership_slot_a_result(tmp_path: Path) -> None:
    """Every core transition that could end the pause still refuses the slot, before and after."""

    scenario = _paused_scenario(tmp_path)
    _pause_with_unknown_ownership(scenario)
    before = _wire(scenario)

    sequence = scenario.entry.sequence
    segment_id = scenario.segment
    revision = sequence.revision
    prompt_id = "prompt.model.1"
    fp = service_fixtures._fp
    refusals: tuple[Callable[[], object], ...] = (
        lambda: record_managed_sequence_running(
            sequence,
            segment_id=segment_id,
            expected_revision=revision,
            queue_prompt_id=prompt_id,
            child_state_fingerprint=fp("child.state"),
            now=scenario.now,
        ),
        lambda: record_managed_sequence_artifact(
            sequence,
            segment_id=segment_id,
            expected_revision=revision,
            queue_prompt_id=prompt_id,
            artifact_receipt_fingerprint=fp("artifact"),
            artifact_bytes=1,
        ),
        lambda: record_managed_sequence_terminal(
            sequence,
            segment_id=segment_id,
            expected_revision=revision,
            queue_prompt_id=prompt_id,
            kind="error",
            terminal_fingerprint=fp("terminal"),
        ),
        lambda: record_managed_sequence_terminal(
            sequence,
            segment_id=segment_id,
            expected_revision=revision,
            queue_prompt_id=prompt_id,
            kind="success",
            terminal_fingerprint=fp("terminal"),
        ),
        lambda: mark_managed_sequence_unknown_ownership(
            sequence,
            segment_id=segment_id,
            expected_revision=revision,
            queue_prompt_id=prompt_id,
        ),
    )
    for call in refusals:
        with pytest.raises(ManagedSequenceError, match="foreign_prompt"):
            call()

    scenario.service.cancel(scenario.authority("cancel.ambiguous"))
    after = _wire(scenario)
    # The projection keeps its shape, and the slot still reads unknown ownership: no result.
    assert set(after) == set(before)
    assert set(after["lease"]) == set(before["lease"])
    assert after["slots"][0]["state"] == "unknown_ownership"
    assert set(after["slots"][0]) == set(before["slots"][0])
    assert after["active_segment_id"] is None
    assert after["state"] == "cancelled"


def _wire(scenario: recovery._Scenario) -> dict[str, Any]:
    return cast(
        "dict[str, Any]", read_managed_sequence_projection(scenario.entry.sequence).to_wire()
    )


# -- part C, the branch where the coordinator holds the submission the parent lacks --------------
#
# The coordinator records a submission before the parent does, and the parent's acknowledgement is
# lost or refused: the parent pauses with unknown ownership and no prompt id while the host may run
# the prompt. Cancel then keeps the child (the child owner answers "held"), and the parent frees
# itself later, as soon as the child owner has nothing left the product could accept.


def _submitted_and_cancelled(
    tmp_path: Path,
) -> tuple[recovery._Scenario, SequenceCoordinatorResponse]:
    scenario = _paused_scenario(tmp_path)
    submitted = _submit_bound_child(scenario)
    _pause_with_unknown_ownership(scenario)
    assert scenario.coordinator.managed_child_holds_host_prompt(scenario.run)
    scenario.service.cancel(scenario.authority("cancel.held"))
    assert scenario.entry.sequence.state is ManagedSequenceStateV1.CANCELLED
    return scenario, submitted


def _assert_still_held(scenario: recovery._Scenario) -> None:
    """The child owner keeps its authority and nothing was released as pre-submit cleanup."""

    assert scenario.entry.sequence.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert scenario.run in scenario.coordinator._runs
    assert scenario.resource.bound_child_run_handle == scenario.run
    assert scenario.resource.pre_submit_cleaned_child_run_handle is None
    assert scenario.child.production.workspace_handle in scenario.production._entries
    assert scenario.entry.sequence.active_segment_id == scenario.segment
    held_workspace = scenario.entry.production_workspace_handle
    assert held_workspace is not None
    assert scenario.service.workspace_holds_live_parent(held_workspace)
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="active_sequence_capacity"
    ):
        scenario.service.authorize(service_fixtures._authorize_request("blocked.replacement"))


def _read_parent(scenario: recovery._Scenario) -> None:
    """The read the panel makes after Cancel and on every reopen."""

    scenario.service.read_projection(
        scenario.authorized.parent_sequence_id,
        scenario.entry.read_authority_fingerprint,
    )


def _host_terminal(
    scenario: recovery._Scenario, submitted: SequenceCoordinatorResponse, kind: str
) -> None:
    """The host reports the prompt's end to the coordinator, as a returning client does."""

    scenario.coordinator.dispatch(
        coordinator_fixtures._action(
            f"host.terminal.{kind}",
            "record_terminal",
            {
                "run_handle": scenario.run,
                "expected_state_fingerprint": submitted.sequence.state.fingerprint,
                "queue_prompt_id": "prompt.model.1",
                "kind": kind,
            },
        )
    )


def test_a_child_the_coordinator_submitted_stays_host_owned_inside_its_bounded_wait(
    tmp_path: Path,
) -> None:
    """The parent's missing prompt id alone never releases a child the host may hold.

    Inside the child's own bounded wait every ask answers "held": the repeat Cancel, the parent
    read and the replacement all leave the parent and the child exactly as they were.
    """

    scenario, _submitted = _submitted_and_cancelled(tmp_path)
    before = scenario.entry.sequence
    _assert_still_held(scenario)
    _read_parent(scenario)
    assert scenario.entry.sequence is before
    with pytest.raises(service_module.ManagedSequenceServiceError, match="mutation_no_change"):
        scenario.service.cancel(scenario.authority("cancel.held.again"))
    assert scenario.entry.sequence is before
    _assert_still_held(scenario)


@pytest.mark.parametrize("ask", ("authorize", "read", "repeat_cancel"))
def test_the_host_terminal_settles_a_cancelled_parent_without_moving_the_clock(
    tmp_path: Path, ask: str
) -> None:
    """Parity with a submitted child: the observed host terminal frees a cancelled parent."""

    scenario, submitted = _submitted_and_cancelled(tmp_path)
    clock = scenario.now
    _host_terminal(scenario, submitted, "error")
    assert scenario.coordinator._managed.read(scenario.run).state.value == "terminal_failed"
    # Nothing has asked yet: Production's stale-safe check still sees the live parent.
    held_workspace = scenario.entry.production_workspace_handle
    assert held_workspace is not None
    assert scenario.service.workspace_holds_live_parent(held_workspace)

    if ask == "authorize":
        authorized = scenario.service.authorize(
            service_fixtures._authorize_request("authorize.after.terminal")
        )
        assert authorized.parent_sequence_id != scenario.authorized.parent_sequence_id
        _assert_child_released(scenario)
        return
    if ask == "read":
        _read_parent(scenario)
    else:
        scenario.service.cancel(scenario.authority("cancel.held.again"))
    assert scenario.now == clock
    settled = scenario.entry.sequence
    assert settled.state is ManagedSequenceStateV1.CANCELLED
    assert settled.active_segment_id is None
    # The slot keeps the truth: no prompt id and no result were ever recorded for it.
    assert settled.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert settled.slots[0].queue_prompt_id is None
    assert settled.ledger_reservation is not None and settled.ledger_reservation.released
    assert settled.artifact_reservation is not None and settled.artifact_reservation.released
    _assert_child_released(scenario)
    _assert_replacement_works(scenario)


def test_a_prompt_the_host_never_ends_is_settled_at_the_childs_own_deadline(
    tmp_path: Path,
) -> None:
    """The fallback for a prompt whose terminal is never observed (a cleared host queue)."""

    scenario, _submitted = _submitted_and_cancelled(tmp_path)
    submitted_at = scenario.child.submitted_at
    assert submitted_at is not None
    deadline = submitted_at + _PRODUCT_TIMEOUT_MS / 1000.0 + 300.0
    # One instant before the deadline the answer is still "held".
    scenario.now = deadline - 1.0
    _read_parent(scenario)
    _assert_still_held(scenario)

    scenario.now = deadline + 1.0
    entries_before = set(scenario.production._entries)
    _read_parent(scenario)
    settled = scenario.entry.sequence
    assert settled.state is ManagedSequenceStateV1.CANCELLED
    assert settled.active_segment_id is None
    assert settled.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert settled.slots[0].queue_prompt_id is None
    _assert_child_released(scenario)
    # Production lost this child's private workspace and nothing else.
    assert entries_before - set(scenario.production._entries) == {
        scenario.child.production.workspace_handle
    }
    assert set(scenario.production._entries) <= entries_before
    _assert_replacement_works(scenario)


def test_an_event_for_a_prompt_whose_child_was_dropped_changes_nothing(tmp_path: Path) -> None:
    """A late host event for the released child is a typed refusal, never a result or a failure."""

    scenario, submitted = _submitted_and_cancelled(tmp_path)
    assert scenario.child.submitted_at is not None
    scenario.now = scenario.child.submitted_at + _PRODUCT_TIMEOUT_MS / 1000.0 + 301.0
    _read_parent(scenario)
    _assert_child_released(scenario)
    settled = scenario.entry.sequence
    resources_before = (
        scenario.resource.bound_child_run_handle,
        scenario.resource.ledger_released,
        scenario.resource.child_slot_released,
        dict(scenario.resource.completed_children),
    )

    for kind in ("success", "error"):
        with pytest.raises(SequenceCoordinatorError) as refused:
            _host_terminal(scenario, submitted, kind)
        assert (refused.value.code, refused.value.status) == ("run_gone", 410)
    assert scenario.entry.sequence is settled
    assert scenario.entry.sequence.slots[0].queue_prompt_id is None
    assert resources_before == (
        scenario.resource.bound_child_run_handle,
        scenario.resource.ledger_released,
        scenario.resource.child_slot_released,
        dict(scenario.resource.completed_children),
    )
    # The same ask again is a no-op: the settlement is idempotent.
    _read_parent(scenario)
    assert scenario.entry.sequence is settled


class _FailsOnce:
    """The parent's start-resource claim, failing its first release like a transient fault."""

    def __init__(self, inner: object) -> None:
        self._inner = inner
        self.calls = 0

    @property
    def released(self) -> bool:
        return self._inner.released  # type: ignore[attr-defined, no-any-return]

    def release_once(self) -> None:
        self.calls += 1
        if self.calls == 1:
            raise RuntimeError("synthetic release failure")
        self._inner.release_once()  # type: ignore[attr-defined]


def test_a_failed_release_after_the_child_was_removed_is_retried(tmp_path: Path) -> None:
    """The child half can finish while the parent's own release fails; the next ask completes."""

    scenario, submitted = _submitted_and_cancelled(tmp_path)
    _host_terminal(scenario, submitted, "error")
    inner = scenario.entry.start_resources
    assert inner is not None
    flaky = _FailsOnce(inner)
    scenario.entry.start_resources = flaky  # type: ignore[assignment]
    before = scenario.entry.sequence
    _read_parent(scenario)
    # The child owner already removed its row; the parent could not publish, so it is unchanged.
    assert scenario.run not in scenario.coordinator._runs
    assert scenario.entry.sequence is before
    _read_parent(scenario)
    assert scenario.entry.sequence is not before
    assert scenario.entry.sequence.active_segment_id is None
    assert flaky.calls == 2
    _assert_replacement_works(scenario)


def test_a_read_of_any_other_parent_never_reaches_the_child_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Polling stays a pure read: only a cancelled parent holding an unrecorded child asks."""

    scenario = _paused_scenario(tmp_path)
    owner = scenario.service._lease_transition_owner
    asked: list[object] = []
    original = owner.given_up_children

    def counting(sequence: object) -> frozenset[str]:
        asked.append(sequence)
        return original(sequence)  # type: ignore[arg-type]

    monkeypatch.setattr(owner, "given_up_children", counting)
    _read_parent(scenario)
    assert asked == []
    # A paused (not cancelled) parent is read the same way. Mutations ask the owner, reads never.
    _pause_with_unknown_ownership(scenario)
    asked.clear()
    _read_parent(scenario)
    assert asked == []
    # A cancelled parent that kept nothing is read the same way as well.
    scenario.service.cancel(scenario.authority("cancel.pure.read"))
    asked.clear()
    _read_parent(scenario)
    assert asked == []


# -- gate C5: a Cancel may skip server-side settlements, and nothing else --------------------------
#
# The runner keeps the revision it adopted from its last accepted mutation. The service publishes
# some revisions on its own (the lease expiry, the settlement of a retained child), and the panel's
# polls never hand them to the runner. A Cancel that names a revision only such publications have
# moved past is accepted; a revision older than any client's mutation is stale, as is every other
# action's revision.


def _paused_held_child_past_its_deadline(
    tmp_path: Path,
) -> tuple[recovery._Scenario, service_module.ManagedSequenceMutationAuthorityV1]:
    """The held branch with the clock past the child's own deadline, expiry not yet published."""

    scenario = _paused_scenario(tmp_path)
    _submit_bound_child(scenario)
    _pause_with_unknown_ownership(scenario)
    held = scenario.authority("held.runner.authority")
    submitted_at = scenario.child.submitted_at
    lease = scenario.entry.sequence.lease
    assert submitted_at is not None and lease is not None and lease.active_deadline is not None
    child_deadline = submitted_at + _PRODUCT_TIMEOUT_MS / 1000.0 + 300.0
    scenario.now = max(child_deadline, lease.active_deadline) + 1.0
    assert scenario.entry.sequence.revision == held.expected_revision
    return scenario, held


def test_a_cancel_with_the_revision_held_before_a_coordinator_published_expiry_works(
    tmp_path: Path,
) -> None:
    scenario, held = _paused_held_child_past_its_deadline(tmp_path)

    # A later request reaches the coordinator first (here the poll-like read of the child), and the
    # coordinator's pending-expiry apply publishes the expiry: the runner never sees that revision.
    _read(scenario, "late.coordinator.request")
    paused = scenario.entry.sequence
    assert paused.revision == held.expected_revision + 1
    assert paused.state is ManagedSequenceStateV1.PAUSED_UNKNOWN_OWNERSHIP
    assert scenario.entry.client_revision_floor == held.expected_revision

    result = scenario.service.cancel(held)

    assert result.state is ManagedSequenceStateV1.CANCELLED
    assert result.revision == held.expected_revision + 2
    assert scenario.entry.sequence.slots[0].state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    _assert_child_released(scenario)
    _assert_replacement_works(scenario)


def test_a_poll_settlement_keeps_the_floor_and_an_older_cancel_is_stale(
    tmp_path: Path,
) -> None:
    scenario, submitted = _submitted_and_cancelled(tmp_path)
    cancelled_revision = scenario.entry.sequence.revision
    # The first Cancel was a client's mutation: it is the floor, and a runner that never saw it
    # holds a revision a Cancel may not name.
    assert scenario.entry.client_revision_floor == cancelled_revision
    before_the_cancel = replace(
        scenario.authority("cancel.from.another.tab"),
        expected_revision=cancelled_revision - 1,
    )

    _host_terminal(scenario, submitted, "error")
    _read_parent(scenario)  # the panel's poll settles the retained child: the service's own write
    settled = scenario.entry.sequence
    assert settled.revision == cancelled_revision + 1
    assert settled.active_segment_id is None
    # The settlement left the floor where the client's Cancel put it.
    assert scenario.entry.client_revision_floor == cancelled_revision
    assert scenario.entry.holds_revision_a_cancel_may_use(cancelled_revision)
    assert scenario.entry.holds_revision_a_cancel_may_use(settled.revision)

    with pytest.raises(service_module.ManagedSequenceServiceError, match="stale_parent"):
        scenario.service.cancel(before_the_cancel)


def test_every_publication_that_is_not_a_settlement_closes_the_floor(tmp_path: Path) -> None:
    """The closed default: only `publish_settlement` keeps the floor; any other write moves it."""

    scenario = _paused_scenario(tmp_path)
    entry = scenario.entry
    first = entry.sequence
    assert entry.client_revision_floor == first.revision

    second = replace(first, revision=first.revision + 1)
    third = replace(first, revision=first.revision + 2)
    entry.publish_settlement(second)
    entry.publish_settlement(third)
    # Two settlements in a row: every revision from the first one on is acceptable to a Cancel.
    assert entry.client_revision_floor == first.revision
    assert not entry.holds_revision_a_cancel_may_use(first.revision - 1)
    assert entry.holds_revision_a_cancel_may_use(first.revision)
    assert entry.holds_revision_a_cancel_may_use(third.revision)
    assert not entry.holds_revision_a_cancel_may_use(third.revision + 1)

    # A plain write is a client mutation: the floor jumps to it, so nothing older is acceptable.
    fourth = replace(first, revision=first.revision + 3)
    entry.sequence = fourth
    assert entry.client_revision_floor == fourth.revision
    assert not entry.holds_revision_a_cancel_may_use(first.revision)
    assert entry.holds_revision_a_cancel_may_use(fourth.revision)
    # Settlements after that client write keep the new floor, not the old one.
    fifth = replace(first, revision=first.revision + 4)
    entry.publish_settlement(fifth)
    assert entry.client_revision_floor == fourth.revision
    assert not entry.holds_revision_a_cancel_may_use(third.revision)


def test_a_non_cancel_mutation_with_the_revision_held_before_the_expiry_is_still_stale(
    tmp_path: Path,
) -> None:
    scenario, held = _paused_held_child_past_its_deadline(tmp_path)
    _read(scenario, "late.coordinator.request")
    assert scenario.entry.sequence.revision == held.expected_revision + 1

    with pytest.raises(service_module.ManagedSequenceServiceError, match="stale_parent"):
        scenario.service.prepare_child(
            service_module.PrepareManagedSequenceChildRequestV1(
                request_id="prepare.with.the.pre.expiry.revision",
                parent_sequence_id=scenario.authorized.parent_sequence_id,
                expected_revision=held.expected_revision,
                authorization_fingerprint=scenario.authorized.authorization_fingerprint,
                segment_id=scenario.segment,
                predecessor_terminal_fingerprint=None,
            )
        )
