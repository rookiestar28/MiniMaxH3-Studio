"""Concrete Start gate for visual Ref2VA parents, before any run reservation.

A visual parent retains one closed binding set V2 for its complete ordered public reference set.
Start claims every concrete source, one file kind at a time, before any resource is reserved, so
a refusal stays retryable and leaves nothing retained.
"""

import json
from collections.abc import Callable
from dataclasses import replace
from typing import Any, NoReturn, cast

import pytest
from test_frame_mode_sequence_start import frame_start_fixture
from test_m26_03_context_materializer import _proposal
from test_m26_04_managed_sequence_service import (
    _authorization,
    _authorize_request,
    _ProductionRegistry,
    _qualification,
)
from test_sequence_media_bindings import binding_wire
from test_visual_reference_lowering import _public_registry, _publish_source

from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.adapters.comfyui_input_geometry import (
    GeometryPreflightError,
    InputGeometryReceipt,
    InputVideoIdentityReceipt,
)
from comfyui_h3_context.adapters.comfyui_sidebar_workspace import SidebarWorkspaceRegistry
from comfyui_h3_context.adapters.production_context_materializer import (
    CanonicalProductionMaterializer,
    claim_canonical_production_materialization,
)
from comfyui_h3_context.adapters.sequence_media_bindings import (
    SequenceMediaBindingError,
    SequenceMediaBindingSetV2,
)
from comfyui_h3_context.core.managed_sequence import (
    GenerationAccelerationV1,
    GroupAccelerationV1,
    ManagedModeQualificationV1,
    ManagedSequenceAuthorizationV1,
)
from comfyui_h3_context.core.production_import import derive_segment_context_materialization_receipt

_SCHEMA_V2 = "h3.context.sequence_media_binding_set.v2"


def _image_row() -> dict[str, Any]:
    row = binding_wire(0)
    row["asset_id"], row["role"] = "image_1", "reference"
    row["registry_endpoint"]["input_name"] = "images.image0"
    return row


def _video_row() -> dict[str, Any]:
    return {
        "asset_id": "video_1",
        "role": "reference",
        "kind": "video",
        "loader_class": "LoadVideo",
        "loader_node_id": "videoLoader",
        "locator": "synthetic/private-video.native",
        "source_identity": {
            "schema": "h3.context.input_geometry.receipt.v3",
            "kind": "video",
            "receipt_handle": "ig_" + "v" * 40,
            "source_fingerprint": "sha256:" + "b" * 64,
        },
        "video_components": {
            "node_id": "videoComponents",
            "class_type": "GetVideoComponents",
            "source_node_id": "videoLoader",
            "source_slot": 0,
        },
        "registry_endpoint": {
            "node_id": "registry",
            "input_name": "videos.video0",
            "source_node_id": "videoLoader",
            "source_slot": 0,
        },
        "transform": None,
    }


def visual_wire(images: int, videos: int) -> dict[str, Any]:
    entries = [_image_row() for _ in range(images)] + [_video_row() for _ in range(videos)]
    return {"schema": _SCHEMA_V2, "entries": entries}


class _Claims:
    """Records which claimant ran for which locator, one list per file kind."""

    def __init__(self) -> None:
        self.images: list[str] = []
        self.videos: list[str] = []


def visual_start_fixture(
    images: int, videos: int, audios: int = 0
) -> tuple[
    service_module.ManagedSequenceService,
    service_module.StartManagedSequenceRequestV1,
    ManagedModeQualificationV1,
    SequenceMediaBindingSetV2,
    list[service_module.ManagedSequenceStartResourceRequestV1],
    _Claims,
]:
    sidebar = SidebarWorkspaceRegistry(max_entries=4, ttl_seconds=60)
    source = _publish_source(sidebar, _public_registry(images=images, videos=videos, audios=audios))
    context, proposal = _proposal(source, parts=(8,))
    materializer = CanonicalProductionMaterializer(source, workspace_registry=sidebar)
    raw = materializer(context, proposal, proposal.segments[0])
    receipt = derive_segment_context_materialization_receipt(
        context, proposal, proposal.segments[0], raw
    )
    raw.release()
    source_authority = object()
    resources: list[service_module.ManagedSequenceStartResourceRequestV1] = []
    claims = _Claims()
    # A Ref2VA segment runs on the reference group, so the parent and its request name that group.
    acceleration = GenerationAccelerationV1(reference_to_video=GroupAccelerationV1("lightning", 6))

    def builder(_source: object, **values: Any) -> ManagedSequenceAuthorizationV1:
        authority = _authorization(values["sequence_id"], count=1)
        row = replace(
            authority.segments[0],
            segment_id=receipt.segment_id,
            task_mode=receipt.task_mode,
            duration_milliseconds=receipt.duration_milliseconds,
            frame_count=receipt.frame_count,
            materialization_receipt_fingerprint=receipt.fingerprint,
            local_prompt_fingerprint=receipt.local_prompt_fingerprint,
            intent_graph_fingerprint=receipt.intent_graph_fingerprint,
            profile_fingerprint=receipt.profile_fingerprint,
            capability_fingerprint=receipt.capability_fingerprint,
        )
        return replace(
            authority,
            host_capability_fingerprint=receipt.capability_fingerprint,
            segments=(row,),
            generation_acceleration=acceleration,
        )

    def materialize(
        _authority: object, segment_id: str
    ) -> service_module.ManagedSegmentMaterializationClaimV2:
        assert _authority is source_authority and segment_id == receipt.segment_id
        raw = materializer(context, proposal, proposal.segments[0])
        current = derive_segment_context_materialization_receipt(
            context, proposal, proposal.segments[0], raw
        )
        return service_module.ManagedSegmentMaterializationClaimV2(
            context_workspace_handle=raw.context_workspace_handle,
            segment_id=segment_id,
            materialization_receipt_fingerprint=current.fingerprint,
            receipt=current,
            materialization=claim_canonical_production_materialization(raw),
            release=raw.release,
        )

    def reserve(
        request: service_module.ManagedSequenceStartResourceRequestV1,
    ) -> service_module.ManagedSequenceStartResourceClaimV1:
        resources.append(request)
        return service_module.ManagedSequenceStartResourceClaimV1(
            request_fingerprint=request.fingerprint,
            coordinator_reservation_fingerprint="sha256:" + "1" * 64,
            child_slot_reservation_fingerprint="sha256:" + "2" * 64,
            artifact_reservation_fingerprint="sha256:" + "3" * 64,
            consume=lambda *_: None,
            release=lambda: None,
        )

    service = service_module.ManagedSequenceService(
        production_registry=_ProductionRegistry(source_authority),
        authorization_builder=builder,
        materialize_segment=materialize,
        reserve_start_resources=reserve,
        token_factory=lambda: "a" * 40,
        clock=lambda: 100.0,
        epoch_clock_ms=lambda: 1000000,
    )

    def claim_image(value: object, *, locator: str) -> InputGeometryReceipt:
        claims.images.append(locator)
        return InputGeometryReceipt.from_wire(value)

    def claim_video(value: object, *, locator: str) -> InputVideoIdentityReceipt:
        claims.videos.append(locator)
        return InputVideoIdentityReceipt.from_wire(value)

    service._media_source_claimant = claim_image
    service._video_source_claimant = claim_video
    authorized = service.authorize(
        replace(
            _authorize_request(),
            host_capability_fingerprint=receipt.capability_fingerprint,
            generation_acceleration=acceleration,
        )
    )
    authority = builder(source_authority, sequence_id=authorized.parent_sequence_id)
    request = service_module.StartManagedSequenceRequestV1(
        request_id="start.visual",
        parent_sequence_id=authorized.parent_sequence_id,
        expected_revision=authorized.revision,
        authorization_fingerprint=authorized.authorization_fingerprint,
    )
    bindings = SequenceMediaBindingSetV2.from_wire(visual_wire(images, videos))
    return service, request, _qualification(authority), bindings, resources, claims


_SETS = [(1, 0), (0, 1), (1, 1)]


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_visual_start_claims_the_whole_ordered_set_before_reserving(
    images: int, videos: int
) -> None:
    service, request, qualification, bindings, resources, claims = visual_start_fixture(
        images, videos
    )
    before = cast(service_module._ServiceEntry, service._entry).sequence
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="sequence_media_binding_missing"
    ):
        service.start(request, qualification=qualification)
    assert (
        cast(service_module._ServiceEntry, service._entry).sequence is before
        and not resources
        and not claims.images
        and not claims.videos
    )
    corrected = replace(request, media_bindings=bindings)
    result = service.start(corrected, qualification=qualification)
    assert result.state.value == "active" and len(resources) == 1
    # Each file kind is claimed through its own claimant, exactly once, in the retained order.
    assert len(claims.images) == images and len(claims.videos) == videos
    assert service._sequence_media.get_visual(result.parent_sequence_id) is bindings
    public = json.dumps(result.to_wire())
    assert "synthetic/" not in public and "private-video" not in public
    assert service.start(corrected, qualification=qualification).replayed
    assert len(resources) == 1 and len(claims.images) == images and len(claims.videos) == videos


def test_legacy_frame_reader_never_sees_a_visual_retained_set() -> None:
    service, request, qualification, bindings, *_ = visual_start_fixture(1, 1)
    started = service.start(replace(request, media_bindings=bindings), qualification=qualification)
    with pytest.raises(SequenceMediaBindingError, match="sequence_media_binding_invalid"):
        service._sequence_media.get(started.parent_sequence_id)


def _mutate(change: str, wire: dict[str, Any]) -> dict[str, Any]:
    entries = wire["entries"]
    if change == "frame_role":
        entries[0]["role"] = "first_frame"
    elif change == "foreign_asset":
        entries[-1]["asset_id"] = "image_2" if entries[-1]["kind"] == "image" else "video_2"
    elif change == "wrong_endpoint":
        entries[-1]["registry_endpoint"]["input_name"] = "first_frame"
    elif change == "swapped_endpoint":
        entries[0]["registry_endpoint"]["input_name"] = "videos.video0"
    elif change == "ordinal_endpoint":
        entries[-1]["registry_endpoint"]["input_name"] = (
            "images.image1" if entries[-1]["kind"] == "image" else "videos.video1"
        )
    elif change == "reordered":
        entries.reverse()
    elif change == "extra":
        entries.append({**_video_row(), "asset_id": "video_2"})
    elif change == "short":
        entries.pop()
    return wire


@pytest.mark.parametrize(
    ("change", "images", "videos"),
    [
        ("frame_role", 1, 1),
        ("foreign_asset", 1, 0),
        ("foreign_asset", 0, 1),
        ("wrong_endpoint", 1, 0),
        ("wrong_endpoint", 0, 1),
        ("swapped_endpoint", 1, 1),
        ("ordinal_endpoint", 1, 0),
        ("ordinal_endpoint", 0, 1),
        ("reordered", 1, 1),
        ("extra", 1, 1),
        ("short", 1, 1),
    ],
)
def test_visual_start_refuses_any_set_that_is_not_exactly_the_recipe_before_claiming(
    change: str, images: int, videos: int
) -> None:
    service, request, qualification, _bindings, resources, claims = visual_start_fixture(
        images, videos
    )
    before = cast(service_module._ServiceEntry, service._entry).sequence
    try:
        changed = SequenceMediaBindingSetV2.from_wire(_mutate(change, visual_wire(images, videos)))
    except SequenceMediaBindingError:
        # A V2 codec refusal is a refusal at the wire; the service never sees such a set.
        return
    with pytest.raises(service_module.ManagedSequenceServiceError):
        service.start(replace(request, media_bindings=changed), qualification=qualification)
    assert cast(service_module._ServiceEntry, service._entry).sequence is before
    assert not resources and not claims.images and not claims.videos
    assert service._sequence_media.parent_count == 0


def test_bindings_are_refused_for_a_ref2va_parent_outside_the_closed_recipes() -> None:
    # An audio-bearing public set is never a visual recipe: no retained binding is accepted for it,
    # and no source is claimed on its behalf.
    service, request, qualification, bindings, resources, claims = visual_start_fixture(
        1, 0, audios=1
    )
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="sequence_media_binding_invalid"
    ):
        service.start(replace(request, media_bindings=bindings), qualification=qualification)
    assert not resources and not claims.images and not claims.videos
    assert service._sequence_media.parent_count == 0


def test_a_binding_free_start_is_refused_for_a_ref2va_parent_outside_the_closed_recipes() -> None:
    # Start owes every Ref2VA parent the verification of its references. A parent whose set is no
    # visual recipe never proceeds without retained bindings, so nothing is reserved or claimed
    # and the refusal stays retryable.
    service, request, qualification, _bindings, resources, claims = visual_start_fixture(
        1, 0, audios=1
    )
    before = cast(service_module._ServiceEntry, service._entry).sequence
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="sequence_media_binding_invalid"
    ):
        service.start(request, qualification=qualification)
    assert cast(service_module._ServiceEntry, service._entry).sequence is before
    assert not resources and not claims.images and not claims.videos
    assert service._sequence_media.parent_count == 0


def test_a_visual_start_fails_closed_without_its_materializer() -> None:
    # The recipe is read from the child's materialization. Without that read a visual parent has
    # no verifiable shape, so Start refuses instead of falling back to a binding-free Start.
    service, request, qualification, bindings, resources, claims = visual_start_fixture(1, 1)
    service._materialize_segment = None
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="materializer_unavailable"
    ):
        service.start(replace(request, media_bindings=bindings), qualification=qualification)
    with pytest.raises(
        service_module.ManagedSequenceServiceError, match="materializer_unavailable"
    ):
        service.start(request, qualification=qualification)
    assert not resources and not claims.images and not claims.videos
    assert service._sequence_media.parent_count == 0


def test_binding_set_versions_never_cross_between_visual_and_frame_parents() -> None:
    from comfyui_h3_context.adapters.sequence_media_bindings import SequenceMediaBindingSetV1

    service, request, qualification, _bindings, resources, claims = visual_start_fixture(1, 0)
    frame_row = binding_wire(0)
    frame_row["asset_id"] = "image_1"
    frame_set = SequenceMediaBindingSetV1.from_wire(
        {"schema": "h3.context.sequence_media_binding_set.v1", "entries": [frame_row]}
    )
    with pytest.raises(service_module.ManagedSequenceServiceError, match="invalid"):
        service.start(replace(request, media_bindings=frame_set), qualification=qualification)
    assert not resources and not claims.images and service._sequence_media.parent_count == 0

    frame_service, frame_request, frame_qualification, _set, frame_resources, frame_claims = (
        frame_start_fixture()
    )
    visual = SequenceMediaBindingSetV2.from_wire(visual_wire(1, 0))
    with pytest.raises(service_module.ManagedSequenceServiceError, match="invalid"):
        frame_service.start(
            replace(frame_request, media_bindings=visual), qualification=frame_qualification
        )
    assert not frame_resources and not frame_claims
    assert frame_service._sequence_media.parent_count == 0


@pytest.mark.parametrize(
    ("kind", "code", "expected"),
    [
        ("image", "input_changed", "sequence_media_changed"),
        ("video", "input_changed", "sequence_media_changed"),
        ("image", "input_unavailable", "sequence_media_unavailable"),
        ("video", "input_unavailable", "sequence_media_unavailable"),
        ("video", "geometry_receipt_stale", "sequence_media_unavailable"),
    ],
)
def test_visual_start_maps_a_source_claim_failure_to_the_closed_media_codes(
    kind: str, code: str, expected: str
) -> None:
    service, request, qualification, bindings, resources, _claims = visual_start_fixture(1, 1)
    before = cast(service_module._ServiceEntry, service._entry).sequence

    def failing(*args: object, **kwargs: object) -> NoReturn:
        raise GeometryPreflightError(code, 409)

    if kind == "image":
        service._media_source_claimant = failing
    else:
        service._video_source_claimant = failing
    with pytest.raises(service_module.ManagedSequenceServiceError, match=expected):
        service.start(replace(request, media_bindings=bindings), qualification=qualification)
    assert cast(service_module._ServiceEntry, service._entry).sequence is before and not resources
    assert service._sequence_media.parent_count == 0


@pytest.mark.parametrize("kind", ["image", "video", "video_answered_with_image_receipt"])
def test_visual_start_refuses_a_claim_that_is_not_the_exact_retained_receipt(kind: str) -> None:
    service, request, qualification, bindings, resources, _claims = visual_start_fixture(1, 1)

    def other_image(value: object, *, locator: str) -> InputGeometryReceipt:
        wire = dict(cast(dict[str, Any], value))
        wire["source_fingerprint"] = "sha256:" + "c" * 64
        return InputGeometryReceipt.from_wire(wire)

    def other_video(value: object, *, locator: str) -> InputVideoIdentityReceipt:
        wire = dict(cast(dict[str, Any], value))
        wire["source_fingerprint"] = "sha256:" + "c" * 64
        return InputVideoIdentityReceipt.from_wire(wire)

    def crossed(value: object, *, locator: str) -> InputGeometryReceipt:
        # A video claimant answering with an image receipt is another kind, never an exact match.
        return InputGeometryReceipt.from_wire(
            {
                "schema": "h3.context.input_geometry.receipt.v2",
                "receipt_handle": "ig_" + "r" * 96,
                "source_fingerprint": "sha256:" + "b" * 64,
            }
        )

    is_video = kind == "video"
    if kind == "image":
        service._media_source_claimant = other_image
    elif is_video:
        service._video_source_claimant = cast(Callable[..., Any], other_video)
    else:
        service._video_source_claimant = cast(Callable[..., Any], crossed)
    with pytest.raises(service_module.ManagedSequenceServiceError, match="sequence_media_binding"):
        service.start(replace(request, media_bindings=bindings), qualification=qualification)
    assert not resources and service._sequence_media.parent_count == 0


def test_visual_start_replay_identity_pins_the_exact_locator_spelling() -> None:
    service, request, qualification, bindings, *_ = visual_start_fixture(0, 1)
    wire = cast(dict[str, Any], bindings.to_wire())
    wire["entries"][0]["locator"] = "synthetic/é.native"
    first = replace(request, media_bindings=SequenceMediaBindingSetV2.from_wire(wire))
    service.start(first, qualification=qualification)
    wire["entries"][0]["locator"] = "synthetic/é.native"
    changed = replace(request, media_bindings=SequenceMediaBindingSetV2.from_wire(wire))
    with pytest.raises(service_module.ManagedSequenceServiceError, match="request_id_conflict"):
        service.start(changed, qualification=qualification)


def test_start_wire_decodes_a_visual_set_by_schema_and_stays_closed() -> None:
    _service, request, qualification, bindings, *_ = visual_start_fixture(1, 1)
    payload = cast(dict[str, Any], request.to_wire())
    payload.pop("schema")
    payload.pop("request_id")
    payload.update(
        media_bindings=bindings.to_wire(), qualification_fingerprint=qualification.fingerprint
    )
    envelope = {
        "schema": service_module.MANAGED_SEQUENCE_ACTION_SCHEMA,
        "request_id": request.request_id,
        "action": "start_sequence",
        "payload": payload,
    }
    decoded = service_module.decode_managed_sequence_action_json(json.dumps(envelope).encode())
    decoded_request = cast(service_module.StartManagedSequenceRequestV1, decoded.request)
    assert type(decoded_request.media_bindings) is SequenceMediaBindingSetV2
    assert decoded_request.media_bindings.to_wire() == bindings.to_wire()
    payload["media_bindings"]["foreign"] = True
    with pytest.raises(service_module.ManagedSequenceServiceError):
        service_module.decode_managed_sequence_action_json(json.dumps(envelope).encode())
    payload["media_bindings"].pop("foreign")
    payload["media_bindings"]["entries"][1]["duration"] = 10
    with pytest.raises(service_module.ManagedSequenceServiceError):
        service_module.decode_managed_sequence_action_json(json.dumps(envelope).encode())
