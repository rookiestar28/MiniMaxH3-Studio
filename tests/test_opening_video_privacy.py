"""The name of the user's video stays in the request that selects it and is repeated nowhere."""

from __future__ import annotations

import json
import logging
from typing import Any

import pytest
from test_continuous_join_planning import _admitted, _propose
from test_m26_03_planning_service import action
from test_m26_04_managed_sequence_service import _fp
from test_opening_video_planning import ONE_SHOT, _continuing, _with_inspector
from test_opening_video_prepare import _now, _Reader
from test_opening_video_start import _Claimant, _identity, _opening, _service, _start

from comfyui_h3_context.adapters import production_planning_service as planning_service
from comfyui_h3_context.adapters.comfyui_input_geometry import GeometryPreflightError
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.adapters.managed_sequence_service import (
    ManagedSegmentMaterializationClaimV1,
    ManagedSequenceServiceError,
    OpeningVideoSourceV1,
    PrepareManagedSequenceChildRequestV1,
)
from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
)

#: A part of the file name that no code, fingerprint or fixture text can contain by chance.
NAME = "zq7private"
LOCATOR = f"clips/{NAME}-holiday.mp4"


def _materialize(_authority: object, segment_id: str) -> ManagedSegmentMaterializationClaimV1:
    return ManagedSegmentMaterializationClaimV1(
        context_workspace_handle="ws_" + "c" * 40,
        segment_id=segment_id,
        materialization_receipt_fingerprint=_fp("materialization.1"),
        release=lambda: None,
    )


def _sequence(claimant: _Claimant, reader: _Reader) -> tuple[Any, Any]:
    return _service(
        _opening,
        claimant,
        registry=SequenceContinuationRegistry(clock=_now),
        materialize=_materialize,
        read_opening_tail=reader,
    )


def _prepare_request(authorized: Any, started: Any) -> PrepareManagedSequenceChildRequestV1:
    return PrepareManagedSequenceChildRequestV1(
        request_id="prepare.segment.1",
        parent_sequence_id=authorized.parent_sequence_id,
        expected_revision=started.revision,
        authorization_fingerprint=authorized.authorization_fingerprint,
        segment_id="segment.1",
        predecessor_terminal_fingerprint=None,
    )


def test_the_planning_answers_never_name_the_video(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    service, prepare, inspector = _with_inspector()
    payload = _continuing(prepare, LOCATOR)

    admitted = _admitted(service, payload, ONE_SHOT)
    proposed = _propose(service, admitted, "propose")
    prepared = service.dispatch(action("prepare_context", payload, "prepare")).to_wire()

    assert [locator for _receipt, locator in inspector.calls] == [LOCATOR]
    for answer in (prepared, admitted, proposed):
        assert NAME not in json.dumps(answer)
    assert NAME not in caplog.text


def test_a_refused_planning_never_names_the_video(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    service, prepare, inspector = _with_inspector("opening_source_too_short")

    with pytest.raises(ProductionWorkbenchError) as refused:
        service.dispatch(action("prepare_context", _continuing(prepare, LOCATOR), "prepare"))

    assert [locator for _receipt, locator in inspector.calls] == [LOCATOR]
    answered = planning_service._refuse(refused.value)
    assert NAME not in f"{refused.value} {refused.value!r} {json.dumps(answered.wire)}"
    assert NAME not in caplog.text


def test_the_sequence_answers_never_name_the_video(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    reader = _Reader()
    service, authorized = _sequence(_Claimant(), reader)

    started = _start(service, authorized, OpeningVideoSourceV1(LOCATOR, _identity()))
    prepared = service.prepare_child(_prepare_request(authorized, started))
    read = service.read_projection(
        authorized.parent_sequence_id, authorized.read_authority_fingerprint
    )

    assert [source.locator for source, _canvas in reader.calls] == [LOCATOR]
    for answer in (authorized.to_wire(), started.to_wire(), prepared.to_wire(), read.projection):
        assert NAME not in repr(answer)
    assert NAME not in caplog.text


@pytest.mark.parametrize("refused_at", ["start", "prepare"])
def test_a_refused_sequence_step_never_names_the_video(
    refused_at: str, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    claimant = _Claimant("input_changed" if refused_at == "start" else None)
    reader = _Reader()
    reader.refusal = GeometryPreflightError("input_changed", 409)
    service, authorized = _sequence(claimant, reader)
    source = OpeningVideoSourceV1(LOCATOR, _identity())

    with pytest.raises(ManagedSequenceServiceError) as caught:
        started = _start(service, authorized, source)
        service.prepare_child(_prepare_request(authorized, started))

    assert caught.value.code == "sequence_media_changed"
    assert [locator for _value, locator in claimant.calls] == [LOCATOR]
    assert NAME not in f"{caught.value} {caught.value!r} {source!r}"
    assert NAME not in caplog.text
