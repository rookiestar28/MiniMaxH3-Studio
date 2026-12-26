"""Settling a verified segment as unknown ownership never touches the verified bytes.

The parent recorded the artifact receipt of a segment (the slot is `artifact_verified`), then the
terminal report was lost. Once the child owner gives up on the child, the parent releases its
active segment and reservations, and the Production workspace. The host output file, the private
artifact store's artifact file and its receipt file must be byte-identical before and after.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import pytest
import test_managed_generation_publication_bridge as bridge_fixtures
from test_m23_15_sequence_coordinator import _action, _fp, _observation, _required_response

from comfyui_h3_context.adapters.comfyui_sequence_coordinator import RELEASE_REQUEST_V2_SCHEMA
from comfyui_h3_context.adapters.managed_sequence_service import (
    BindManagedSequenceChildRequestV1,
    ManagedChildCorrelationV1,
    ManagedPreparedGraphObservationV1,
    ManagedSequenceMutationAuthorityV1,
    ManagedSequenceServiceError,
    PrepareManagedSequenceChildRequestV1,
    RecordManagedSequenceArtifactRequestV1,
    RecordManagedSequenceSubmissionRequestV1,
    RecordManagedSequenceTerminalRequestV1,
)
from comfyui_h3_context.adapters.segment_artifact_store import ArtifactInspectionStatus
from comfyui_h3_context.core.managed_sequence import ManagedSequenceStateV1, SequenceSlotStateV1

_PROMPT_ID = "prompt.verified.0"


class _VerifiedBridge(bridge_fixtures._PublicationBridge):
    """The publication bridge, stopped after the parent recorded the artifact receipt."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        super().__init__(tmp_path, monkeypatch)
        self.private_root = tmp_path / "private"
        self.run_handle = ""
        self.receipt: Any = None
        self.terminal_fingerprint = ""
        self.completed_state_fingerprint = ""
        self.host_output = self.output / "child-verified.mp4"
        self.payload = b""

    def verify_without_terminal(self) -> None:
        index = 0
        segment_id = self.manifests[index].segment_id
        prepared = self.service.prepare_child(
            PrepareManagedSequenceChildRequestV1(
                request_id="verified.prepare",
                parent_sequence_id=self.parent.parent_sequence_id,
                expected_revision=self.parent.revision,
                authorization_fingerprint=self.parent.authorization_fingerprint,
                segment_id=segment_id,
                predecessor_terminal_fingerprint=None,
            )
        )
        assert prepared.execution is not None
        observation = ManagedPreparedGraphObservationV1.from_wire(
            {
                **_observation(),
                "expected_frames": 362,
                "graph_fingerprint": _fp("verified.graph"),
                "compiled_prompt_fingerprint": _fp("verified.prompt"),
                "owned_projection_fingerprint": _fp("verified.owned"),
            }
        )
        bound = self.service.bind_child(
            BindManagedSequenceChildRequestV1(
                request_id="verified.bind",
                parent_sequence_id=prepared.parent_sequence_id,
                expected_revision=prepared.revision,
                authorization_fingerprint=prepared.authorization_fingerprint,
                segment_id=segment_id,
                eligible_execution_fingerprint=prepared.execution.fingerprint,
                materialization_receipt_fingerprint=self.original.materialization_receipts[
                    index
                ].fingerprint,
                graph_fingerprint=observation.graph_fingerprint,
                compiled_prompt_fingerprint=observation.compiled_prompt_fingerprint,
                owned_projection_fingerprint=observation.owned_projection_fingerprint,
                previous_owned_projection_fingerprint=_fp("verified.owned.before"),
                active_workflow_fingerprint=_fp("bridge.workflow"),
                correlation=ManagedChildCorrelationV1(
                    pending_correlation_id="managed.pending.verified",
                    execution_node_id="node.shell",
                ),
                observation=observation,
            )
        )
        assert bound.child_authority is not None, self.binding_failures
        self.parent = bound
        self.run_handle = bound.child_authority.run_handle
        child = _required_response(
            self.coordinator.dispatch(
                _action("verified.child.read", "read_sequence", {"run_handle": self.run_handle})
            )
        )
        command = child.sequence.eligible_commands[0]
        submitted = _required_response(
            self.coordinator.dispatch(
                _action(
                    "verified.submit",
                    "record_submission",
                    {
                        "run_handle": child.run_handle,
                        "expected_state_fingerprint": child.sequence.state.fingerprint,
                        "job_id": command.job_id,
                        "transaction_id": command.transaction_id,
                        "graph_fingerprint": command.job.graph_fingerprint,
                        "compiled_prompt_fingerprint": command.job.compiled_prompt_fingerprint,
                        "queue_prompt_id": _PROMPT_ID,
                    },
                )
            )
        )
        self.parent = self.service.record_submission(
            RecordManagedSequenceSubmissionRequestV1(
                authority=self.mutation("verified.parent.submit"),
                segment_id=segment_id,
                child_run_handle=child.run_handle,
                child_state_fingerprint=submitted.sequence.state.fingerprint,
                queue_prompt_id=_PROMPT_ID,
                timeout_ms=60000,
                active_workflow_fingerprint=_fp("bridge.workflow"),
                previous_owned_projection_fingerprint=_fp("verified.owned.before"),
                written_owned_projection_fingerprint=observation.owned_projection_fingerprint,
            )
        )
        self.host_output = self.output / "child-verified.mp4"
        self.payload = b"synthetic-encoded-child-verified"
        self.host_output.write_bytes(self.payload)
        captured = _required_response(
            self.coordinator.dispatch(
                _action(
                    "verified.capture",
                    "record_artifact",
                    {
                        "run_handle": child.run_handle,
                        "expected_state_fingerprint": submitted.sequence.state.fingerprint,
                        "queue_prompt_id": _PROMPT_ID,
                        "output_node_id": "node.save.video",
                        "locator": {
                            "filename": self.host_output.name,
                            "subfolder": "",
                            "type": "output",
                        },
                    },
                )
            )
        )
        completed = _required_response(
            self.coordinator.dispatch(
                _action(
                    "verified.terminal",
                    "record_terminal",
                    {
                        "run_handle": child.run_handle,
                        "expected_state_fingerprint": captured.sequence.state.fingerprint,
                        "queue_prompt_id": _PROMPT_ID,
                        "kind": "success",
                    },
                )
            )
        )
        assert completed.terminal_fingerprint is not None
        self.terminal_fingerprint = completed.terminal_fingerprint
        self.completed_state_fingerprint = completed.sequence.state.fingerprint
        receipt = self.coordinator._entry(child.run_handle).artifact_receipt
        assert receipt is not None
        self.receipt = receipt
        self.parent = self.service.record_artifact(
            RecordManagedSequenceArtifactRequestV1(
                authority=self.mutation("verified.parent.artifact"),
                segment_id=segment_id,
                queue_prompt_id=_PROMPT_ID,
                artifact_receipt_fingerprint=receipt.fingerprint,
                artifact_bytes=len(self.payload),
            )
        )

    def private_files(self) -> dict[str, str]:
        """The sha256 of every file under the private artifact root, keyed by relative path."""

        root = self.private_root
        return {
            str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(root.rglob("*"))
            if path.is_file()
        }


def _bridge(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> _VerifiedBridge:
    bridge = _VerifiedBridge(tmp_path, monkeypatch)
    bridge.verify_without_terminal()
    slot = bridge.service._entry.sequence.slots[0]  # type: ignore[union-attr]
    assert slot.state is SequenceSlotStateV1.ARTIFACT_VERIFIED
    return bridge


def _current_authority(
    bridge: _VerifiedBridge, request_id: str
) -> ManagedSequenceMutationAuthorityV1:
    """A mutation authority at the parent's current revision (a published expiry moves it)."""

    sequence = bridge.service._entry.sequence  # type: ignore[union-attr]
    return ManagedSequenceMutationAuthorityV1(
        request_id=request_id,
        parent_sequence_id=sequence.authorization.sequence_id,
        expected_revision=sequence.revision,
        authorization_fingerprint=sequence.authorization.fingerprint,
    )


def _bytes_before_and_after(bridge: _VerifiedBridge) -> tuple[str, dict[str, str]]:
    return hashlib.sha256(bridge.host_output.read_bytes()).hexdigest(), bridge.private_files()


def _assert_settled_and_bytes_untouched(
    bridge: _VerifiedBridge, before: tuple[str, dict[str, str]]
) -> None:
    sequence = bridge.service._entry.sequence  # type: ignore[union-attr]
    assert sequence.state is ManagedSequenceStateV1.CANCELLED
    assert sequence.active_segment_id is None
    slot = sequence.slots[0]
    assert slot.state is SequenceSlotStateV1.UNKNOWN_OWNERSHIP
    assert slot.queue_prompt_id == _PROMPT_ID
    assert slot.artifact_receipt_fingerprint == bridge.receipt.fingerprint
    assert sequence.ledger_reservation is not None and sequence.ledger_reservation.released
    assert sequence.artifact_reservation is not None and sequence.artifact_reservation.released
    assert _bytes_before_and_after(bridge) == before
    store = bridge.coordinator._store()
    assert store.inspect(bridge.receipt).status is ArtifactInspectionStatus.REUSABLE


def test_cancel_past_the_deadline_settles_a_verified_slot_and_leaves_its_bytes_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bridge = _bridge(tmp_path, monkeypatch)
    before = _bytes_before_and_after(bridge)
    assert len(before[1]) == 4  # marker, artifact, receipt and state file
    lease = bridge.service._entry.sequence.lease  # type: ignore[union-attr]
    assert lease is not None and lease.active_deadline is not None
    bridge.now[0] = lease.active_deadline + 1.0
    try:
        bridge.service.cancel(bridge.mutation("verified.cancel.first"))
    except ManagedSequenceServiceError as exc:
        assert exc.code == "lease_expired"
        bridge.service.cancel(_current_authority(bridge, "verified.cancel.second"))
    _assert_settled_and_bytes_untouched(bridge, before)


def test_cancel_during_the_segment_then_the_deadline_settles_a_verified_slot_bytes_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bridge = _bridge(tmp_path, monkeypatch)
    before = _bytes_before_and_after(bridge)
    bridge.parent = bridge.service.cancel(bridge.mutation("verified.cancel"))
    sequence = bridge.service._entry.sequence  # type: ignore[union-attr]
    assert sequence.slots[0].state is SequenceSlotStateV1.ARTIFACT_VERIFIED
    assert sequence.active_segment_id == bridge.manifests[0].segment_id
    lease = sequence.lease
    assert lease is not None
    deadline = lease.active_deadline if lease.active_deadline is not None else 0.0
    bridge.now[0] = max(deadline, lease.absolute_deadline) + 1.0
    entry = bridge.service._entry
    assert entry is not None
    bridge.service.read_projection(
        bridge.parent.parent_sequence_id, entry.read_authority_fingerprint
    )
    _assert_settled_and_bytes_untouched(bridge, before)


def test_a_legitimate_terminal_after_cancel_and_a_read_is_still_accepted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The child owner saw the host's terminal; the report on its way must not be refused."""

    bridge = _bridge(tmp_path, monkeypatch)
    bridge.parent = bridge.service.cancel(bridge.mutation("verified.cancel"))
    entry = bridge.service._entry
    assert entry is not None
    assert bridge.coordinator.managed_child_holds_host_prompt(bridge.run_handle) is False
    bridge.service.read_projection(
        bridge.parent.parent_sequence_id, entry.read_authority_fingerprint
    )
    assert entry.sequence.slots[0].state is SequenceSlotStateV1.ARTIFACT_VERIFIED
    assert entry.sequence.active_segment_id == bridge.manifests[0].segment_id
    # The runner releases the child by proof before it reports the terminal to the parent.
    bridge.coordinator.dispatch(
        _action(
            "verified.release",
            "release_sequence",
            {
                "schema": RELEASE_REQUEST_V2_SCHEMA,
                "run_handle": bridge.run_handle,
                "intent": "cleanup_terminal",
                "expected_state_fingerprint": bridge.completed_state_fingerprint,
                "observed_terminal_fingerprint": bridge.terminal_fingerprint,
            },
        )
    )
    bridge.parent = bridge.service.record_terminal(
        RecordManagedSequenceTerminalRequestV1(
            authority=bridge.mutation("verified.terminal.parent"),
            segment_id=bridge.manifests[0].segment_id,
            queue_prompt_id=_PROMPT_ID,
            kind="success",
            terminal_fingerprint=bridge.terminal_fingerprint,
        )
    )
    assert bridge.service._entry.sequence.slots[0].state is SequenceSlotStateV1.SUCCEEDED  # type: ignore[union-attr]
