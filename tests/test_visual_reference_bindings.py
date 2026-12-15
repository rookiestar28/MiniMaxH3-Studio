"""Closed visual alternatives preserve exact source lineage and whole-set claims."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest
from test_sequence_media_bindings import binding_wire, set_wire

from comfyui_h3_context.adapters import sequence_media_bindings as bindings
from comfyui_h3_context.adapters import sequence_media_observation as observation
from comfyui_h3_context.adapters.comfyui_input_geometry import GeometryPreflightError
from comfyui_h3_context.core.contracts import AssetRole, MediaKind
from comfyui_h3_context.core.registry import ReferenceAsset, build_reference_registry


def visual_wire() -> dict[str, Any]:
    image = binding_wire()
    image["role"] = "reference"
    image["registry_endpoint"]["input_name"] = "images.image0"
    video = {
        "asset_id": "video1",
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
    return {"schema": "h3.context.sequence_media_binding_set.v2", "entries": [image, video]}


def _identities(expected: Any) -> tuple[Any, ...]:
    return tuple(
        observation.SequenceMediaSourceIdentityV2.from_wire(
            {
                "asset_id": row.asset_id,
                "role": row.role.value,
                "kind": row.kind.value,
                "receipt_handle": row.source_identity.receipt_handle,
                "source_fingerprint": row.source_identity.source_fingerprint,
            }
        )
        for row in expected.entries
    )


def test_visual_codec_roundtrips_both_kinds_without_widening_the_old_image_codec() -> None:
    wire = visual_wire()
    value = bindings.SequenceMediaBindingSetV2.from_wire(wire)

    assert value.to_wire() == wire
    assert [row.kind for row in value.entries] == [MediaKind.IMAGE, MediaKind.VIDEO]
    assert [row.role for row in value.entries] == [AssetRole.REFERENCE] * 2
    assert "private-video" not in repr(value)
    assert bindings.SequenceMediaBindingSetV1.from_wire(set_wire()).to_wire() == set_wire()
    with pytest.raises(bindings.SequenceMediaBindingError):
        bindings.SequenceMediaBindingSetV1.from_wire(wire)


@pytest.mark.parametrize(
    "change",
    (
        "extra",
        "audio",
        "loader",
        "image-receipt",
        "receipt-kind",
        "components-class",
        "components-loader",
        "components-slot",
        "components-extra",
        "endpoint-components",
        "registry-loader-alias",
        "registry-components-alias",
        "endpoint-slot",
        "crop",
        "first-frame-video",
        "duplicate-asset",
        "missing-locator",
    ),
)
def test_video_alternative_refuses_cross_kind_and_unproven_component_lineage(change: str) -> None:
    wire = visual_wire()
    video = wire["entries"][1]
    if change == "extra":
        video["duration"] = 10
    elif change == "audio":
        video["kind"] = "audio"
    elif change == "loader":
        video["loader_class"] = "LoadImage"
    elif change == "image-receipt":
        video["source_identity"] = wire["entries"][0]["source_identity"]
    elif change == "receipt-kind":
        video["source_identity"]["kind"] = "image"
    elif change == "components-class":
        video["video_components"]["class_type"] = "UnprovenVideoSplitter"
    elif change == "components-loader":
        video["video_components"]["source_node_id"] = "foreignLoader"
    elif change == "components-slot":
        video["video_components"]["source_slot"] = 1
    elif change == "components-extra":
        video["video_components"]["soundtrack"] = True
    elif change == "endpoint-components":
        video["registry_endpoint"]["source_node_id"] = "videoComponents"
    elif change == "registry-loader-alias":
        video["registry_endpoint"]["node_id"] = "videoLoader"
    elif change == "registry-components-alias":
        video["registry_endpoint"]["node_id"] = "videoComponents"
    elif change == "endpoint-slot":
        video["registry_endpoint"]["source_slot"] = 1
    elif change == "crop":
        video["transform"] = wire["entries"][0]["transform"]
    elif change == "first-frame-video":
        video["role"] = "first_frame"
    elif change == "duplicate-asset":
        video["asset_id"] = wire["entries"][0]["asset_id"]
    else:
        del video["locator"]

    with pytest.raises(bindings.SequenceMediaBindingError):
        bindings.SequenceMediaBindingSetV2.from_wire(wire)


def test_visual_fingerprint_preserves_order_and_lineage_but_ignores_renewed_handles() -> None:
    wire = visual_wire()
    original = bindings.SequenceMediaBindingSetV2.from_wire(wire)
    renewed = deepcopy(wire)
    for row in renewed["entries"]:
        row["source_identity"]["receipt_handle"] = "ig_" + "n" * 40
    assert bindings.SequenceMediaBindingSetV2.from_wire(renewed).fingerprint == original.fingerprint
    changed = deepcopy(wire)
    changed["entries"].reverse()
    assert bindings.SequenceMediaBindingSetV2.from_wire(changed).fingerprint != original.fingerprint
    changed = deepcopy(wire)
    video = changed["entries"][1]
    video["video_components"]["node_id"] = "otherComponents"
    assert bindings.SequenceMediaBindingSetV2.from_wire(changed).fingerprint != original.fingerprint


def test_registry_join_requires_complete_ordered_asset_kind_and_role_coverage() -> None:
    expected = bindings.SequenceMediaBindingSetV2.from_wire(visual_wire())
    registry = build_reference_registry(
        (
            ReferenceAsset("asset0", MediaKind.IMAGE, AssetRole.REFERENCE, 1),
            ReferenceAsset("video1", MediaKind.VIDEO, AssetRole.REFERENCE, 2),
        )
    )
    expected.validate_registry(registry, ("asset0", "video1"))
    for wrong in (("asset0",), ("video1", "asset0"), ("asset0", "missing")):
        with pytest.raises(bindings.SequenceMediaBindingError):
            expected.validate_registry(registry, wrong)


def test_visual_retention_shares_the_old_sixteen_parent_pool_and_release() -> None:
    pool = bindings.RetainedSequenceMediaBindings(clock=lambda: 100.0)
    old = bindings.SequenceMediaBindingSetV1.from_wire(set_wire())
    visual = bindings.SequenceMediaBindingSetV2.from_wire(visual_wire())
    for index in range(16):
        pool.retain(f"parent{index}", visual if index % 2 else old, expires_at=200.0)
    assert pool.parent_count == 16
    with pytest.raises(bindings.SequenceMediaBindingError, match="^coordinator_run_capacity$"):
        pool.retain("extra", visual, expires_at=200.0)
    pool.release("parent0")
    pool.retain("replacement", visual, expires_at=200.0)
    assert pool.get_visual("replacement") is visual
    with pytest.raises(
        bindings.SequenceMediaBindingError, match="^sequence_media_binding_invalid$"
    ):
        pool.get("replacement")
    assert pool.parent_count == 16


def test_flat_visual_identity_is_closed_and_includes_kind_without_private_source_facts() -> None:
    expected = bindings.SequenceMediaBindingSetV2.from_wire(visual_wire())
    rows = _identities(expected)
    wires = [row.to_wire() for row in rows]

    assert observation.decode_sequence_visual_identities(wires) == rows
    assert all(
        set(row) == {"asset_id", "role", "kind", "receipt_handle", "source_fingerprint"}
        for row in wires
    )
    assert "private-video" not in repr(rows)
    with pytest.raises(bindings.SequenceMediaBindingError):
        observation.decode_sequence_visual_identities(wires + [wires[0]])
    with pytest.raises(bindings.SequenceMediaBindingError):
        observation.decode_sequence_visual_identities([dict(wires[0], locator="private-marker")])


def test_whole_visual_set_is_validated_before_either_one_shot_claimant_runs() -> None:
    expected = bindings.SequenceMediaBindingSetV2.from_wire(visual_wire())
    rows = _identities(expected)
    calls: list[str] = []

    def image(value: object, *, locator: str) -> Any:
        calls.append(locator)
        return expected.entries[0].source_identity

    def video(value: object, *, locator: str) -> Any:
        calls.append(locator)
        return expected.entries[1].source_identity

    changed = list(row.to_wire() for row in rows)
    changed[1]["source_fingerprint"] = "sha256:" + "c" * 64
    with pytest.raises(bindings.SequenceMediaBindingError, match="^sequence_media_changed$"):
        observation.claim_sequence_visual_sources(
            expected,
            observation.decode_sequence_visual_identities(changed),
            expected.fingerprint,
            image_claimant=image,
            video_claimant=video,
        )
    assert calls == []
    assert observation.claim_sequence_visual_sources(
        expected,
        rows,
        expected.fingerprint,
        image_claimant=image,
        video_claimant=video,
    ) == tuple(row.source_identity for row in expected.entries)
    assert calls == [row.locator for row in expected.entries]


@pytest.mark.parametrize("code", ("input_unavailable", "input_changed"))
def test_video_claim_failure_preserves_missing_changed_categories(code: str) -> None:
    expected = bindings.SequenceMediaBindingSetV2.from_wire(visual_wire())
    calls: list[str] = []

    def image(value: object, *, locator: str) -> Any:
        calls.append("image")
        return expected.entries[0].source_identity

    def video(value: object, *, locator: str) -> Any:
        calls.append("video")
        raise GeometryPreflightError(code, 404 if code == "input_unavailable" else 409)

    category = (
        "sequence_media_unavailable" if code == "input_unavailable" else "sequence_media_changed"
    )
    with pytest.raises(bindings.SequenceMediaBindingError, match="^" + category + "$"):
        observation.claim_sequence_visual_sources(
            expected,
            _identities(expected),
            expected.fingerprint,
            image_claimant=image,
            video_claimant=video,
        )
    assert calls == ["image", "video"]
