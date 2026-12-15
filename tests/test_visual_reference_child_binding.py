"""U5d: binding one visual Ref2VA child.

A visual child observes its complete ordered set through the flat kind-bearing observation
alternative (schema v6). The service proves the whole set before it hands the request to the
coordinator, and the coordinator claims every retained source, by kind, before any child
authority or reservation is written. Frame children keep their exact v5 contract.
"""

import json
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from typing import Any, NoReturn, cast

import pytest
from test_m26_04_managed_sequence_service import _child_correlation, _child_observation
from test_managed_child_response import _original_child
from test_sequence_media_bindings import set_wire
from test_visual_reference_start import visual_start_fixture, visual_wire

from comfyui_h3_context.adapters import managed_sequence_service as m
from comfyui_h3_context.adapters.comfyui_input_geometry import (
    GeometryPreflightError,
    InputGeometryReceipt,
    InputVideoIdentityReceipt,
)
from comfyui_h3_context.adapters.comfyui_sequence_coordinator import (
    PreparedGraphObservation,
    SequenceCoordinatorError,
    SequenceCoordinatorRegistry,
)
from comfyui_h3_context.adapters.sequence_media_bindings import (
    SequenceMediaBindingError,
    SequenceMediaBindingSetV1,
    SequenceMediaBindingSetV2,
)
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.managed_sequence import EligibleSegmentExecutionV1

_V5 = "h3.context.prepared_graph_observation.v5"
_V6 = "h3.context.prepared_graph_observation.v6"
_SETS = [(1, 0), (0, 1), (1, 1)]


def visual_observation_wire(
    bindings: SequenceMediaBindingSetV2,
    segment: str = "segment1",
    base: dict[str, Any] | None = None,
) -> dict[str, Any]:
    wire = deepcopy(base) if base is not None else _child_observation(segment).to_wire()
    wire = cast(dict[str, Any], wire)
    wire.pop("source_identity")
    if base is None:
        wire["expected_frames"] = 192
    wire.update(
        schema=_V6,
        media_binding_fingerprint=bindings.fingerprint,
        source_identities=[
            dict(
                asset_id=row.asset_id,
                role=row.role.value,
                kind=row.kind.value,
                receipt_handle=row.source_identity.receipt_handle,
                source_fingerprint=row.source_identity.source_fingerprint,
            )
            for row in bindings.entries
        ],
    )
    return wire


def _bindings(images: int, videos: int) -> SequenceMediaBindingSetV2:
    return SequenceMediaBindingSetV2.from_wire(visual_wire(images, videos))


@pytest.mark.parametrize("decoder", [m.ManagedPreparedGraphObservationV1, PreparedGraphObservation])
@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_visual_observation_v6_is_a_closed_flat_alternative(
    decoder: type[m.ManagedPreparedGraphObservationV1] | type[PreparedGraphObservation],
    images: int,
    videos: int,
) -> None:
    bindings = _bindings(images, videos)
    wire = visual_observation_wire(bindings)
    value = decoder.from_wire(wire)

    assert value.to_wire() == wire
    assert [row.kind.value for row in cast(Any, value.source_identities)] == [
        row.kind.value for row in bindings.entries
    ]
    assert "locator" not in repr(value) and "ImageCropV2" not in repr(value)
    assert len(json.dumps(wire).encode()) <= 8192
    refused: list[dict[str, Any]] = [
        dict(wire, source_identity=None),
        dict(wire, foreign=True),
        dict(wire, media_binding_fingerprint=None),
        dict(wire, source_identities=[], media_binding_fingerprint=bindings.fingerprint),
        dict(wire, source_identities=wire["source_identities"] + wire["source_identities"][:1]),
        dict(wire, schema="h3.context.prepared_graph_observation.v7"),
    ]
    kind_free = deepcopy(wire)
    kind_free["source_identities"][0].pop("kind")
    refused.append(kind_free)
    for private in ("locator", "transform", "video_components"):
        leaked = deepcopy(wire)
        leaked["source_identities"][0][private] = "private-marker"
        refused.append(leaked)
    foreign_kind = deepcopy(wire)
    foreign_kind["source_identities"][0]["kind"] = "audio"
    refused.append(foreign_kind)
    for bad in refused:
        with pytest.raises(ValueError):
            decoder.from_wire(bad)


@pytest.mark.parametrize("decoder", [m.ManagedPreparedGraphObservationV1, PreparedGraphObservation])
def test_the_two_observation_alternatives_never_cross(
    decoder: type[m.ManagedPreparedGraphObservationV1] | type[PreparedGraphObservation],
) -> None:
    bindings = _bindings(1, 1)
    wire = visual_observation_wire(bindings)
    # v5 stays the frame alternative: a kind-bearing row is not a v5 row.
    with pytest.raises(ValueError):
        decoder.from_wire(dict(wire, schema=_V5))
    frame = SequenceMediaBindingSetV1.from_wire(set_wire(count=1))
    frame_wire = deepcopy(wire)
    frame_wire.update(
        schema=_V5,
        media_binding_fingerprint=frame.fingerprint,
        source_identities=[
            dict(
                asset_id=row.asset_id,
                role=row.role.value,
                receipt_handle=row.source_identity.receipt_handle,
                source_fingerprint=row.source_identity.source_fingerprint,
            )
            for row in frame.entries
        ],
    )
    assert decoder.from_wire(frame_wire).to_wire() == frame_wire
    # ...and a frame row is not a v6 row.
    with pytest.raises(ValueError):
        decoder.from_wire(dict(frame_wire, schema=_V6))


def prepared_visual(
    images: int, videos: int
) -> tuple[
    m.ManagedSequenceService,
    m.ManagedSequenceMutationResultV1,
    m.BindManagedSequenceChildRequestV1,
    m.ManagedChildBindingRequestV1,
    SequenceMediaBindingSetV2,
]:
    service, request, qualification, bindings, *_ = visual_start_fixture(images, videos)
    started = service.start(replace(request, media_bindings=bindings), qualification=qualification)
    segment = cast(m._ServiceEntry, service._entry).sequence.authorization.segments[0].segment_id
    prepared = service.prepare_child(
        m.PrepareManagedSequenceChildRequestV1(
            request_id="prepare.visual",
            parent_sequence_id=started.parent_sequence_id,
            expected_revision=started.revision,
            authorization_fingerprint=started.authorization_fingerprint,
            segment_id=segment,
            predecessor_terminal_fingerprint=None,
        )
    )
    observation = m.ManagedPreparedGraphObservationV1.from_wire(
        visual_observation_wire(bindings, segment)
    )
    execution = cast(EligibleSegmentExecutionV1, prepared.execution)
    bind = m.BindManagedSequenceChildRequestV1(
        request_id="bind.visual",
        parent_sequence_id=started.parent_sequence_id,
        expected_revision=prepared.revision,
        authorization_fingerprint=started.authorization_fingerprint,
        segment_id=segment,
        eligible_execution_fingerprint=execution.fingerprint,
        materialization_receipt_fingerprint=execution.materialization_receipt_fingerprint,
        graph_fingerprint=observation.graph_fingerprint,
        compiled_prompt_fingerprint=observation.compiled_prompt_fingerprint,
        owned_projection_fingerprint=observation.owned_projection_fingerprint,
        previous_owned_projection_fingerprint=observation.owned_projection_fingerprint,
        active_workflow_fingerprint="sha256:" + "a" * 64,
        correlation=_child_correlation(),
        observation=observation,
    )
    child = m.ManagedChildBindingRequestV1(
        context_workspace_handle=cast(str, prepared.context_workspace_handle),
        execution=execution,
        graph_fingerprint=observation.graph_fingerprint,
        compiled_prompt_fingerprint=observation.compiled_prompt_fingerprint,
        correlation=_child_correlation(),
        observation=observation,
        sequence_task_mode=TaskMode.REF2VA,
        sequence_media_bindings=bindings,
    )
    return service, started, bind, child, bindings


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_child_binding_request_admits_the_visual_set_with_its_own_schema(
    images: int, videos: int
) -> None:
    _service, _started, _bind, child, bindings = prepared_visual(images, videos)
    assert child.sequence_task_mode is TaskMode.REF2VA
    assert child.sequence_media_bindings == bindings
    assert child.observation.schema == _V6
    assert "locator" not in repr(child)


def _row_changes(bindings: SequenceMediaBindingSetV2) -> list[tuple[str, dict[str, Any]]]:
    wire = visual_observation_wire(bindings)
    rows = wire["source_identities"]
    changes: list[tuple[str, dict[str, Any]]] = []

    def variant(name: str, **changes_: Any) -> None:
        changes.append((name, dict(wire, **changes_)))

    variant("foreign_fingerprint", media_binding_fingerprint="sha256:" + "9" * 64)
    wrong_source = deepcopy(rows)
    wrong_source[0]["source_fingerprint"] = "sha256:" + "9" * 64
    variant("wrong_source", source_identities=wrong_source)
    wrong_kind = deepcopy(rows)
    if wrong_kind[0]["kind"] == "image":
        wrong_kind[0].update(kind="video", receipt_handle="ig_" + "v" * 40)
    else:
        wrong_kind[0].update(kind="image", receipt_handle="ig_" + "r" * 96)
    variant("wrong_kind", source_identities=wrong_kind)
    if len(rows) == 2:
        variant("reordered_rows", source_identities=list(reversed(rows)))
        variant("missing_row", source_identities=rows[:1])
    else:
        other = (
            visual_observation_wire(_bindings(0, 1))
            if rows[0]["kind"] == "image"
            else visual_observation_wire(_bindings(1, 0))
        )["source_identities"]
        variant("extra_row", source_identities=rows + other)
    return changes


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_child_binding_request_refuses_any_set_that_is_not_the_retained_one(
    images: int, videos: int
) -> None:
    _service, _started, _bind, child, bindings = prepared_visual(images, videos)
    changes = _row_changes(bindings)
    assert len(changes) == (5 if images + videos == 2 else 4)
    for name, wire in changes:
        with pytest.raises((m.ManagedSequenceServiceError, SequenceMediaBindingError)) as raised:
            replace(child, observation=m.ManagedPreparedGraphObservationV1.from_wire(wire))
        refusal = cast(Any, raised.value)
        assert (refusal.code, refusal.status) == ("sequence_media_changed", 409), name


def test_child_binding_request_keeps_each_mode_family_on_its_own_schema_and_set() -> None:
    _service, _started, _bind, child, bindings = prepared_visual(1, 1)
    plain = m.ManagedPreparedGraphObservationV1.from_wire(_child_observation("segment1").to_wire())
    frame_set = SequenceMediaBindingSetV1.from_wire(set_wire(count=1))
    frame_row = frame_set.entries[0]
    frame_wire = visual_observation_wire(bindings)
    frame_wire.update(
        schema=_V5,
        media_binding_fingerprint=frame_set.fingerprint,
        source_identities=[
            dict(
                asset_id=frame_row.asset_id,
                role=frame_row.role.value,
                receipt_handle=frame_row.source_identity.receipt_handle,
                source_fingerprint=frame_row.source_identity.source_fingerprint,
            )
        ],
    )
    frame_observation = m.ManagedPreparedGraphObservationV1.from_wire(frame_wire)
    cases: list[tuple[str, dict[str, Any], tuple[str, int]]] = [
        ("visual_with_v4", {"observation": plain}, ("sequence_media_changed", 409)),
        (
            "visual_with_v5",
            {"observation": frame_observation},
            ("sequence_media_changed", 409),
        ),
        (
            "visual_with_frame_set",
            {"sequence_media_bindings": frame_set},
            ("child_binding_sequence_mode", 500),
        ),
        (
            "visual_without_set",
            {"sequence_media_bindings": None},
            ("child_binding_sequence_mode", 500),
        ),
        (
            "frame_mode_with_v6",
            {"sequence_task_mode": TaskMode.FL2VA, "sequence_media_bindings": frame_set},
            ("sequence_media_changed", 409),
        ),
        (
            "frame_mode_with_visual_set",
            {
                "sequence_task_mode": TaskMode.I2VA,
                "observation": frame_observation,
            },
            ("child_binding_sequence_mode", 500),
        ),
        ("no_mode_with_v6", {"sequence_task_mode": None}, ("sequence_media_changed", 409)),
    ]
    for name, change, expected in cases:
        with pytest.raises((m.ManagedSequenceServiceError, SequenceMediaBindingError)) as raised:
            replace(child, **change)
        refusal = cast(Any, raised.value)
        assert (refusal.code, refusal.status) == expected, name


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_bind_hands_the_whole_retained_visual_set_to_the_binder(images: int, videos: int) -> None:
    service, started, bind, _child, bindings = prepared_visual(images, videos)
    calls: list[m.ManagedChildBindingRequestV1] = []
    rollbacks: list[str] = []

    def bound(claim: m.ManagedChildBindingRequestV1) -> m.ManagedChildBindingClaimV1:
        calls.append(claim)
        return m.ManagedChildBindingClaimV1(
            child_run_handle="mc_" + "d" * 40,
            child_state_fingerprint="sha256:" + "c" * 64,
            child_job_id="job.segment.1",
            child_transaction_id="transaction.segment.1",
            rollback=lambda: rollbacks.append("rollback"),
        )

    service._bind_child = bound
    result = service.bind_child(bind)

    assert len(calls) == 1 and not rollbacks
    assert calls[0].sequence_task_mode is TaskMode.REF2VA
    assert calls[0].sequence_media_bindings == bindings
    assert calls[0].observation.schema == _V6
    wire = result.to_wire()
    assert wire["schema"] == "h3.context.managed_sequence_result.v2"
    assert wire["sequence_task_mode"] == "ref2va" and wire["failure_code"] is None
    assert "locator" not in json.dumps(wire) and len(json.dumps(wire).encode()) <= 8192
    assert result.child_authority is not None and result.state.value == "active"
    assert started.state.value == "active"


@pytest.mark.parametrize("code", ["sequence_media_changed", "sequence_media_unavailable"])
def test_visual_media_failure_is_typed_committed_and_replayed(code: str) -> None:
    service, _started, bind, _child, _set = prepared_visual(1, 1)
    calls: list[m.ManagedChildBindingRequestV1] = []

    def refused(claim: m.ManagedChildBindingRequestV1) -> NoReturn:
        calls.append(claim)
        raise m.ManagedSequenceServiceError(code, 409)

    service._bind_child = refused
    result = service.bind_child(bind)
    assert result.state.value == "paused_failure"
    wire = result.to_wire()
    assert wire["schema"] == "h3.context.managed_sequence_result.v2"
    assert wire["sequence_task_mode"] == "ref2va" and wire["failure_code"] == code
    assert service.bind_child(bind).to_wire() == {**wire, "replayed": True}
    assert len(calls) == 1 and not result.child_authority
    assert "locator" not in json.dumps(wire) and len(json.dumps(wire).encode()) <= 8192
    assert (
        m.decode_managed_sequence_result(wire, expected_sequence_mode=TaskMode.REF2VA).to_wire()
        == wire
    )
    for wrong in (TaskMode.T2VA, TaskMode.FL2VA):
        with pytest.raises(ValueError):
            m.decode_managed_sequence_result(wire, expected_sequence_mode=wrong)
    legacy = {k: v for k, v in wire.items() if k not in {"sequence_task_mode", "failure_code"}}
    legacy["schema"] = m.MANAGED_SEQUENCE_RESULT_SCHEMA
    with pytest.raises(ValueError):
        m.decode_managed_sequence_result(legacy, expected_sequence_mode=TaskMode.REF2VA)
    with pytest.raises(ValueError):
        m.decode_managed_sequence_result(
            dict(wire, sequence_task_mode="fl2va"), expected_sequence_mode=TaskMode.REF2VA
        )


def test_every_ref2va_parent_answers_the_typed_v2_result_from_its_first_read() -> None:
    # The result shape must not change between authorization and Start, so the typed V2 answer
    # depends on the parent's task mode alone, never on whether bindings were retained yet. Every
    # Ref2VA parent is a closed visual recipe (plan A3), so the same parent is read twice: before
    # Start, with no retained bindings, and after Start, with them.
    visual, request, qualification, bindings, *_rest = visual_start_fixture(1, 1)
    entry = cast(m._ServiceEntry, visual._entry)
    assert entry.media_binding_fingerprint is None
    before_start = visual._result(entry)
    assert type(before_start) is m.ManagedSequenceMutationResultV2
    assert before_start.sequence_task_mode is TaskMode.REF2VA
    assert before_start.to_wire()["schema"] == "h3.context.managed_sequence_result.v2"
    started = visual.start(replace(request, media_bindings=bindings), qualification=qualification)
    assert type(started) is m.ManagedSequenceMutationResultV2
    assert started.to_wire()["sequence_task_mode"] == "ref2va"
    assert cast(m._ServiceEntry, visual._entry).media_binding_fingerprint is not None


def _coordinator_request(
    tmp_path: Path, images: int, videos: int
) -> tuple[Any, m.ManagedChildBindingRequestV1, SequenceMediaBindingSetV2]:
    coordinator, request, _authority = _original_child(tmp_path, 2)
    bindings = _bindings(images, videos)
    # Keep the original child's graph facts; only the source rows change, as in the frame owners.
    observation = m.ManagedPreparedGraphObservationV1.from_wire(
        visual_observation_wire(bindings, base=request.observation.to_wire())
    )
    return (
        coordinator,
        replace(
            request,
            observation=observation,
            sequence_task_mode=TaskMode.REF2VA,
            sequence_media_bindings=bindings,
        ),
        bindings,
    )


class _Claims:
    """Records one entry per claimed source, in claim order, and can fail one kind."""

    def __init__(self, *, fail: str | None = None, code: str = "input_changed") -> None:
        self.calls: list[tuple[str, str]] = []
        self.fail, self.code = fail, code

    def image(self, value: object, *, locator: str) -> InputGeometryReceipt:
        self.calls.append(("image", locator))
        if self.fail == "image":
            raise GeometryPreflightError(self.code, 409)
        return InputGeometryReceipt.from_wire(value)

    def video(self, value: object, *, locator: str) -> InputVideoIdentityReceipt:
        self.calls.append(("video", locator))
        if self.fail == "video":
            raise GeometryPreflightError(self.code, 409)
        return InputVideoIdentityReceipt.from_wire(value)


def test_coordinator_claims_every_visual_source_by_kind_before_any_child_write(
    tmp_path: Path,
) -> None:
    coordinator, request, bindings = _coordinator_request(tmp_path, 1, 1)
    claims = _Claims()
    coordinator._sequence_media_claimant = claims.image
    coordinator._sequence_video_claimant = claims.video

    assert coordinator._claim_managed_sequence_media(request) is None
    assert not coordinator._runs
    result = coordinator.bind_managed_sequence_child(request)
    assert len(coordinator._runs) == 1
    result.rollback()
    assert (
        claims.calls
        == [
            ("image", bindings.entries[0].locator),
            ("video", bindings.entries[1].locator),
        ]
        * 2
    )


@pytest.mark.parametrize(
    ("fail", "code", "expected"),
    [
        ("image", "input_changed", "sequence_media_changed"),
        ("image", "input_unavailable", "sequence_media_unavailable"),
        ("video", "input_changed", "sequence_media_changed"),
        ("video", "input_unavailable", "sequence_media_unavailable"),
        ("video", "geometry_receipt_stale", "sequence_media_unavailable"),
    ],
)
def test_coordinator_maps_a_visual_claim_failure_and_writes_nothing(
    tmp_path: Path, fail: str, code: str, expected: str
) -> None:
    coordinator, request, bindings = _coordinator_request(tmp_path, 1, 1)
    claims = _Claims(fail=fail, code=code)
    coordinator._sequence_media_claimant = claims.image
    coordinator._sequence_video_claimant = claims.video

    with pytest.raises(m.ManagedSequenceServiceError, match=expected):
        coordinator.bind_managed_sequence_child(request)

    assert not coordinator._runs
    order = [("image", bindings.entries[0].locator), ("video", bindings.entries[1].locator)]
    assert claims.calls == order[: 1 if fail == "image" else 2]


def test_coordinator_refuses_a_visual_observation_on_the_single_job_path() -> None:
    bindings = _bindings(1, 0)
    observation = PreparedGraphObservation.from_wire(visual_observation_wire(bindings))
    with pytest.raises(SequenceCoordinatorError) as raised:
        SequenceCoordinatorRegistry._single_job_state(cast(Any, None), observation)
    assert (raised.value.code, raised.value.status) == ("sequence_media_authority_unavailable", 409)
