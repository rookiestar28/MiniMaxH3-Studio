"""Retained visual sets are released with their parent and are never served after that.

The retained pool is shared with the frame sets and is released from mode-agnostic service paths,
so each lifecycle clause is pinned here for a visual Ref2VA parent: a cancelled parent and a
succeeded parent each release their whole set, a set that outlived its expiry is neither served
nor replaced by another, and a second
authorization cannot displace an active parent's retained set. A released or expired set answers
the closed unavailable code, so a reload can never receive media other than the retained set.
"""

from dataclasses import replace
from typing import Any, cast

import pytest
from test_m26_04_managed_sequence_service import _authorize_request, _fp
from test_visual_reference_child_binding import prepared_visual
from test_visual_reference_start import visual_start_fixture

from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.adapters.sequence_media_bindings import SequenceMediaBindingError
from comfyui_h3_context.core.managed_sequence import (
    EligibleSegmentExecutionV1,
    ManagedSequenceStateV1,
)

_SETS = [(1, 0), (0, 1), (1, 1)]


def _reader(service: Any, started: Any) -> Any:
    """Prepare the first child once and return a function that reads its context by request id."""
    segment_id = (
        cast(service_module._ServiceEntry, service._entry)
        .sequence.authorization.segments[0]
        .segment_id
    )
    prepared = service.prepare_child(
        service_module.PrepareManagedSequenceChildRequestV1(
            request_id="prepare.visual",
            parent_sequence_id=started.parent_sequence_id,
            expected_revision=started.revision,
            authorization_fingerprint=started.authorization_fingerprint,
            segment_id=segment_id,
            predecessor_terminal_fingerprint=None,
        )
    )
    execution = cast(EligibleSegmentExecutionV1, prepared.execution)

    def read(request_id: str) -> Any:
        return service.read_prepared_child_context(
            service_module.ReadManagedPreparedContextRequestV1(
                request_id=request_id,
                parent_sequence_id=prepared.parent_sequence_id,
                expected_revision=prepared.revision,
                authorization_fingerprint=prepared.authorization_fingerprint,
                segment_id=segment_id,
                eligible_execution_fingerprint=execution.fingerprint,
                materialization_receipt_fingerprint=execution.materialization_receipt_fingerprint,
                context_workspace_handle=cast(str, prepared.context_workspace_handle),
            )
        )

    return read


def _started(images: int, videos: int) -> tuple[Any, Any, Any, Any]:
    service, request, qualification, bindings, *_ = visual_start_fixture(images, videos)
    started = service.start(replace(request, media_bindings=bindings), qualification=qualification)
    assert service._sequence_media.get_visual(started.parent_sequence_id) is bindings
    assert service._sequence_media.parent_count == 1
    return service, qualification, bindings, started


def _succeed_the_only_child(service: Any, started: Any, bind: Any) -> Any:
    """Bind the prepared child and carry it through submission, running, artifact and success."""
    segment_id = bind.segment_id
    # The service takes the native child binder as a dependency; this double stands in for it.
    service._bind_child = lambda _request: service_module.ManagedChildBindingClaimV1(
        child_run_handle="mc_" + "d" * 40,
        child_state_fingerprint=_fp("child.bound"),
        child_job_id="job.visual",
        child_transaction_id="transaction.visual",
        rollback=lambda: None,
    )

    def authority(request_id: str, revision: int) -> Any:
        return service_module.ManagedSequenceMutationAuthorityV1(
            request_id=request_id,
            parent_sequence_id=started.parent_sequence_id,
            expected_revision=revision,
            authorization_fingerprint=started.authorization_fingerprint,
        )

    bound = service.bind_child(bind)
    # A refused bind answers a paused parent and not an error, so name the precondition here.
    assert bound.state is ManagedSequenceStateV1.ACTIVE
    submitted = service.record_submission(
        service_module.RecordManagedSequenceSubmissionRequestV1(
            authority=authority("submit.visual.success", bound.revision),
            segment_id=segment_id,
            child_run_handle="mc_" + "d" * 40,
            child_state_fingerprint=_fp("child.submitted"),
            queue_prompt_id="prompt.visual",
            timeout_ms=60_000,
            active_workflow_fingerprint=bind.active_workflow_fingerprint,
            previous_owned_projection_fingerprint=bind.previous_owned_projection_fingerprint,
            written_owned_projection_fingerprint=bind.owned_projection_fingerprint,
        )
    )
    running = service.record_running(
        service_module.RecordManagedSequenceRunningRequestV1(
            authority=authority("running.visual.success", submitted.revision),
            segment_id=segment_id,
            queue_prompt_id="prompt.visual",
            child_state_fingerprint=_fp("child.running"),
        )
    )
    artifact = service.record_artifact(
        service_module.RecordManagedSequenceArtifactRequestV1(
            authority=authority("artifact.visual.success", running.revision),
            segment_id=segment_id,
            queue_prompt_id="prompt.visual",
            artifact_receipt_fingerprint=_fp("artifact.visual"),
            artifact_bytes=1_024,
        )
    )
    return service.record_terminal(
        service_module.RecordManagedSequenceTerminalRequestV1(
            authority=authority("terminal.visual.success", artifact.revision),
            segment_id=segment_id,
            queue_prompt_id="prompt.visual",
            kind="success",
            terminal_fingerprint=_fp("terminal.visual"),
        )
    )


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_a_succeeded_visual_parent_releases_its_whole_set(images: int, videos: int) -> None:
    service, started, bind, _child, _bindings = prepared_visual(images, videos)
    assert service._sequence_media.parent_count == 1
    completed = _succeed_the_only_child(service, started, bind)
    assert completed.state is ManagedSequenceStateV1.SUCCEEDED
    assert service._sequence_media.parent_count == 0
    with pytest.raises(SequenceMediaBindingError, match="sequence_media_unavailable"):
        service._sequence_media.get_visual(started.parent_sequence_id)


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_a_cancelled_visual_parent_releases_its_whole_set(images: int, videos: int) -> None:
    service, _qualification, _bindings, started = _started(images, videos)
    service.cancel(
        service_module.ManagedSequenceMutationAuthorityV1(
            request_id="cancel.visual",
            parent_sequence_id=started.parent_sequence_id,
            expected_revision=started.revision,
            authorization_fingerprint=started.authorization_fingerprint,
        )
    )
    assert service._sequence_media.parent_count == 0
    with pytest.raises(SequenceMediaBindingError, match="sequence_media_unavailable"):
        service._sequence_media.get_visual(started.parent_sequence_id)


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_an_expired_visual_set_is_neither_served_nor_replaced(
    images: int, videos: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, _qualification, _bindings, started = _started(images, videos)
    monkeypatch.setattr(service._sequence_media, "_clock", lambda: 10_000_000.0)
    with pytest.raises(SequenceMediaBindingError, match="sequence_media_unavailable"):
        service._sequence_media.get_visual(started.parent_sequence_id)
    assert service._sequence_media.parent_count == 0


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_a_second_authorization_cannot_displace_an_active_visual_parents_set(
    images: int, videos: int
) -> None:
    service, qualification, bindings, started = _started(images, videos)
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="active_sequence_capacity"
    ):
        service.authorize(
            replace(
                _authorize_request(),
                request_id="authorize.second",
                host_capability_fingerprint=qualification.host_capability_fingerprint,
            )
        )
    assert service._sequence_media.get_visual(started.parent_sequence_id) is bindings
    assert service._sequence_media.parent_count == 1


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_a_reload_reads_the_same_whole_visual_set_again(images: int, videos: int) -> None:
    service, _qualification, bindings, started = _started(images, videos)
    read = _reader(service, started)
    first = read("read.visual.first")
    # A reloaded page reads the prepared context again under a new request id; the retained set is
    # served unchanged and whole, and the pool still holds exactly the one parent.
    second = read("read.visual.reload")
    assert first.media_bindings == bindings and second.media_bindings == bindings
    assert first.to_wire() == second.to_wire()
    assert service._sequence_media.parent_count == 1


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_a_read_after_the_set_expired_is_refused_as_unavailable(
    images: int, videos: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, _qualification, _bindings, started = _started(images, videos)
    read = _reader(service, started)
    read("read.visual.first")
    monkeypatch.setattr(service._sequence_media, "_clock", lambda: 10_000_000.0)
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="sequence_media_unavailable"
    ):
        read("read.visual.late")
