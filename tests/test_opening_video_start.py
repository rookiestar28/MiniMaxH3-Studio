"""Start of a sequence whose segment 1 continues a video: the video is claimed and kept."""

from __future__ import annotations

import itertools
from collections.abc import Callable
from contextlib import nullcontext
from dataclasses import replace
from typing import Any

import pytest
from test_continuation_readiness import _v3
from test_m26_04_managed_sequence_service import (
    _authorization,
    _authorize_request,
    _fp,
    _noop_resource_consume,
    _ProductionRegistry,
)

from comfyui_h3_context.adapters.comfyui_input_geometry import (
    GeometryPreflightError,
    InputVideoIdentityReceipt,
)
from comfyui_h3_context.adapters.managed_sequence_service import (
    ManagedSegmentMaterializationClaimV1,
    ManagedSequenceService,
    ManagedSequenceServiceError,
    ManagedSequenceStartResourceClaimV1,
    ManagedSequenceStartResourceRequestV1,
    OpeningTailReader,
    OpeningVideoSourceV1,
    StartManagedSequenceRequestV1,
)
from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
)
from comfyui_h3_context.core.managed_sequence import (
    CanvasParametersV1,
    ManagedSequenceAuthorizationV1,
)
from comfyui_h3_context.core.sequence_continuation import (
    JOIN_CONTINUATION_V1,
    PIN_FRAMES,
    ContinuationReadiness,
)

OPENING = "sha256:" + "7" * 64
LOCATOR = "uploads/opening.mp4"


def _identity(fingerprint: str = OPENING) -> InputVideoIdentityReceipt:
    return InputVideoIdentityReceipt(
        receipt_handle="ig_" + "r" * 40, source_fingerprint=fingerprint
    )


def _opening(sequence_id: str) -> ManagedSequenceAuthorizationV1:
    base = _authorization(sequence_id, count=1)
    first = replace(
        base.segments[0],
        join_policy=JOIN_CONTINUATION_V1,
        pin_frames=PIN_FRAMES,
        head_trim_frames=PIN_FRAMES,
    )
    return replace(base, segments=(first,), opening_source_fingerprint=OPENING)


def _plain(sequence_id: str) -> ManagedSequenceAuthorizationV1:
    return _authorization(sequence_id, count=1)


class _Claimant:
    """The geometry registry's claim: records its calls and answers or refuses."""

    def __init__(self, refusal: str | None = None) -> None:
        self.refusal = refusal
        self.calls: list[tuple[object, str]] = []

    def __call__(self, value: object, *, locator: str) -> InputVideoIdentityReceipt:
        self.calls.append((value, locator))
        if self.refusal is not None:
            raise GeometryPreflightError(self.refusal, 409)
        return InputVideoIdentityReceipt.from_wire(value)


def _service(
    authorization: Any,
    claimant: _Claimant,
    *,
    registry: SequenceContinuationRegistry | None = None,
    materialize: Callable[[object, str], ManagedSegmentMaterializationClaimV1] | None = None,
    read_opening_tail: OpeningTailReader | None = None,
    canvas: CanvasParametersV1 | None = None,
) -> tuple[ManagedSequenceService, Any]:
    tokens = itertools.count(1)

    def builder(_source: object, **values: object) -> ManagedSequenceAuthorizationV1:
        built: ManagedSequenceAuthorizationV1 = authorization(str(values["sequence_id"]))
        return built if canvas is None else replace(built, canvas_parameters=canvas)

    def reserve(
        request: ManagedSequenceStartResourceRequestV1,
    ) -> ManagedSequenceStartResourceClaimV1:
        return ManagedSequenceStartResourceClaimV1(
            request_fingerprint=request.fingerprint,
            coordinator_reservation_fingerprint=_fp("coordinator.reservation"),
            child_slot_reservation_fingerprint=_fp("child.slot.reservation"),
            artifact_reservation_fingerprint=_fp("artifact.reservation"),
            consume=_noop_resource_consume,
            release=lambda: None,
        )

    service = ManagedSequenceService(
        production_registry=_ProductionRegistry(),
        authorization_builder=builder,
        reserve_start_resources=reserve,
        qualification_guard=lambda _qualification: nullcontext(),
        token_factory=lambda: f"{next(tokens):040x}",
        clock=lambda: 100.0,
        epoch_clock_ms=lambda: 1_000_000,
        materialize_segment=materialize,
        # IMPORTANT: a plan with a join is refused at authorize without a handle registry.
        continuation=SequenceContinuationRegistry() if registry is None else registry,
        read_opening_tail=read_opening_tail,
    )
    service._video_source_claimant = claimant
    # The builder's answer has to carry what the request named, so both get the canvas.
    return service, service.authorize(replace(_authorize_request(), canvas_parameters=canvas))


def _start(
    service: ManagedSequenceService,
    authorized: Any,
    source: OpeningVideoSourceV1 | None,
) -> Any:
    entry = service._entry
    assert entry is not None
    return service.start(
        StartManagedSequenceRequestV1(
            request_id="start.sequence.1",
            parent_sequence_id=authorized.parent_sequence_id,
            expected_revision=authorized.revision,
            authorization_fingerprint=authorized.authorization_fingerprint,
            opening_source=source,
        ),
        qualification=_v3(entry.sequence.authorization, ContinuationReadiness(True)),
    )


def _refusal(call: Any) -> str:
    with pytest.raises(ManagedSequenceServiceError) as caught:
        call()
    return caught.value.code


def test_start_claims_the_opening_video_and_keeps_it() -> None:
    claimant = _Claimant()
    service, authorized = _service(_opening, claimant)
    source = OpeningVideoSourceV1(LOCATOR, _identity())

    _start(service, authorized, source)

    assert claimant.calls == [(_identity().to_wire(), LOCATOR)]
    assert service._entry is not None and service._entry.opening_source == source


@pytest.mark.parametrize(
    ("authorization", "source", "code"),
    [
        (_opening, None, "sequence_media_binding_missing"),
        (
            _opening,
            OpeningVideoSourceV1(LOCATOR, _identity("sha256:" + "8" * 64)),
            "sequence_media_changed",
        ),
        (_plain, OpeningVideoSourceV1(LOCATOR, _identity()), "sequence_media_binding_invalid"),
    ],
)
def test_start_refuses_a_video_that_is_not_the_plans_without_spending_its_receipt(
    authorization: Any, source: OpeningVideoSourceV1 | None, code: str
) -> None:
    claimant = _Claimant()
    service, authorized = _service(authorization, claimant)

    assert _refusal(lambda: _start(service, authorized, source)) == code
    assert claimant.calls == []


@pytest.mark.parametrize(
    ("refusal", "code"),
    [
        ("geometry_receipt_stale", "sequence_media_unavailable"),
        ("input_unavailable", "sequence_media_unavailable"),
        # A retry cures these, so none may name the file as changed.
        ("geometry_capacity", "sequence_media_unavailable"),
        ("geometry_identity_unavailable", "sequence_media_unavailable"),
        ("host_input_unavailable", "sequence_media_unavailable"),
        ("input_changed", "sequence_media_changed"),
        ("geometry_receipt_mismatch", "sequence_media_changed"),
    ],
)
def test_start_answers_a_refused_claim_as_it_does_for_a_reference_source(
    refusal: str, code: str
) -> None:
    service, authorized = _service(_opening, _Claimant(refusal))
    source = OpeningVideoSourceV1(LOCATOR, _identity())

    assert _refusal(lambda: _start(service, authorized, source)) == code
    assert service._entry is not None and service._entry.opening_source is None


def test_the_start_wire_carries_the_video_only_when_there_is_one() -> None:
    bare = StartManagedSequenceRequestV1(
        request_id="start.sequence.1",
        parent_sequence_id="sequence.1",
        expected_revision=0,
        authorization_fingerprint=_fp("authorization"),
    )
    assert "opening_source" not in bare.to_wire()

    source = OpeningVideoSourceV1(LOCATOR, _identity())
    carried = replace(bare, opening_source=source)
    assert carried.to_wire()["opening_source"] == source.to_wire()
    assert OpeningVideoSourceV1.from_wire(source.to_wire()) == source
    assert LOCATOR not in repr(carried)


@pytest.mark.parametrize(
    "value",
    [
        None,
        {"locator": LOCATOR},
        {"locator": "", "source_identity": _identity().to_wire()},
        {"locator": LOCATOR, "source_identity": {}, "extra": 1},
    ],
)
def test_a_malformed_opening_source_is_refused_whole(value: object) -> None:
    assert _refusal(lambda: OpeningVideoSourceV1.from_wire(value)) == (
        "sequence_media_binding_invalid"
    )
