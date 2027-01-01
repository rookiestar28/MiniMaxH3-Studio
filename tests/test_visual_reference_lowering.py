"""Exact public Registry recipes for managed visual Ref2VA children.

The Ref2VA lowering is a closed branch of the frame lowering V2 contract: ordered asset rows for
one image, one video or one image plus one video, each an ordinary reference the public Registry
node reproduces. It never carries audio, a frame role, metadata or any host source content.
"""

from collections.abc import Callable
from dataclasses import replace
from typing import Any, cast

import pytest
from test_production_context_materializer import _proposal

from comfyui_h3_context.adapters.comfyui_sidebar_workspace import SidebarWorkspaceRegistry
from comfyui_h3_context.adapters.production_context_materializer import (
    CanonicalProductionMaterializer,
    ProductionCanonicalLoweringV2,
    claim_canonical_production_materialization,
)
from comfyui_h3_context.adapters.production_planning_source import ProductionPlanningSourceSnapshot
from comfyui_h3_context.context_pipeline_nodes import (
    H3ContextCompilerNode,
    H3ContextPlanNode,
    H3ContextValidatorNode,
)
from comfyui_h3_context.context_request_nodes import H3ContextRequestNode, H3ReferenceRegistryNode
from comfyui_h3_context.core.canonical import fingerprint_context_report
from comfyui_h3_context.core.contracts import AssetRole, MediaKind, TaskMode
from comfyui_h3_context.core.native_h3 import build_native_h3_wiring
from comfyui_h3_context.core.production_import import ProductionImportError
from comfyui_h3_context.core.registry import (
    MediaMetadata,
    ReferenceRegistry,
    build_reference_registry,
)
from comfyui_h3_context.core.ui_projection import ExecutionCorrelation

_SCHEMA = "h3.context.production_canonical_lowering.v2"
_FINGERPRINT = "sha256:" + "a" * 64


def _publish_source(
    sidebar: SidebarWorkspaceRegistry, registry: ReferenceRegistry
) -> ProductionPlanningSourceSnapshot:
    request = H3ContextRequestNode().build_request(TaskMode.REF2VA, "A synthetic sphere turns.", 8)[
        0
    ]
    plan = H3ContextPlanNode().build_plan(request, registry)[0]
    document = H3ContextCompilerNode().compile(plan)[2]
    report = H3ContextValidatorNode().validate(plan, document)[1]
    projection = sidebar.publish(
        report,
        build_native_h3_wiring(report),
        ExecutionCorrelation("source.synthetic", "source.shell"),
    )
    return sidebar.snapshot_production_planning_source(
        projection.workspace_id,
        expected_report_revision=projection.report_revision,
        expected_report_fingerprint=projection.report_fingerprint,
    )


def _public_registry(*, images: int = 0, videos: int = 0, audios: int = 0) -> ReferenceRegistry:
    return H3ReferenceRegistryNode().build_registry(
        images=[object() for _ in range(images)] or None,
        videos=[object() for _ in range(videos)] or None,
        audios=[object() for _ in range(audios)] or None,
    )[0]


def _lowering_of(registry: ReferenceRegistry) -> ProductionCanonicalLoweringV2 | None:
    sidebar = SidebarWorkspaceRegistry(max_entries=4, ttl_seconds=60)
    source = _publish_source(sidebar, registry)
    context, proposal = _proposal(source, parts=(8,))
    claim = CanonicalProductionMaterializer(source, workspace_registry=sidebar)(
        context, proposal, proposal.segments[0]
    )
    try:
        lowering = claim_canonical_production_materialization(claim).canonical_lowering
        assert lowering is None or type(lowering) is ProductionCanonicalLoweringV2
        return lowering
    finally:
        claim.release()


@pytest.mark.parametrize(("images", "videos"), [(1, 0), (0, 1), (1, 1)])
def test_visual_lowering_rebuilds_public_registry_and_whole_plan(images: int, videos: int) -> None:
    registry = _public_registry(images=images, videos=videos)
    sidebar = SidebarWorkspaceRegistry(max_entries=4, ttl_seconds=60)
    source = _publish_source(sidebar, registry)
    context, proposal = _proposal(source, parts=(8,))
    segment = proposal.segments[0]
    claim = CanonicalProductionMaterializer(source, workspace_registry=sidebar)(
        context, proposal, segment
    )
    try:
        lowering = claim_canonical_production_materialization(claim).canonical_lowering
        assert lowering is not None
        rows = [
            {"asset_id": row.asset_id, "role": row.role.value, "kind": row.kind.value}
            for row in claim.report.request.reference_registry.assets
        ]
        assert [row["asset_id"] for row in rows] == [
            *(f"image_{n}" for n in range(1, images + 1)),
            *(f"video_{n}" for n in range(1, videos + 1)),
        ]
        assert lowering.to_wire() == {
            "schema": _SCHEMA,
            "task_mode": "ref2va",
            "binding_roles": ["reference"] * len(rows),
            "binding_assets": rows,
            "base_report_fingerprint": lowering.base_report_fingerprint,
            "base_report_revision": 0,
            "override_revision": 1,
            "reason": "Materialize approved Production segment prompt",
        }
        # The browser rebuilds exactly this plan from the public Request, Registry and Plan nodes.
        request = H3ContextRequestNode().build_request(TaskMode.REF2VA, segment.local_prompt, 8)[0]
        rebuilt = H3ContextPlanNode().build_plan(
            request, _public_registry(images=images, videos=videos)
        )[0]
        assert rebuilt == claim.report.plan
        assert (
            fingerprint_context_report(H3ContextCompilerNode().compile(rebuilt)[1])
            == lowering.base_report_fingerprint
        )
    finally:
        claim.release()


def _metadata_registry() -> ReferenceRegistry:
    registry = _public_registry(images=1, videos=1)
    return build_reference_registry(
        tuple(replace(row, metadata=MediaMetadata(width=640)) for row in registry.assets)
    )


@pytest.mark.parametrize(
    "name",
    [
        "metadata",
        "two_images",
        "two_videos",
        "image_and_two_videos",
        "audio_bearing",
        "image_and_audio",
    ],
)
def test_visual_lowering_refuses_every_set_the_public_registry_cannot_reproduce_in_capacity(
    name: str,
) -> None:
    factories: dict[str, Callable[[], ReferenceRegistry]] = {
        "metadata": _metadata_registry,
        "two_images": lambda: _public_registry(images=2),
        "two_videos": lambda: _public_registry(videos=2),
        "image_and_two_videos": lambda: _public_registry(images=1, videos=2),
        "audio_bearing": lambda: _public_registry(images=1, videos=1, audios=1),
        "image_and_audio": lambda: _public_registry(images=1, audios=1),
    }
    # CRITICAL pairing with the audio hold and the one-image-one-video sequence capacity: a
    # lowering recipe is never a way around either, so every such set simply has no recipe.
    assert _lowering_of(factories[name]()) is None


_Rows = tuple[tuple[str, AssetRole, MediaKind], ...]
_IMAGE = ("image_1", AssetRole.REFERENCE, MediaKind.IMAGE)
_VIDEO = ("video_1", AssetRole.REFERENCE, MediaKind.VIDEO)


def _v2(
    *,
    task_mode: TaskMode = TaskMode.REF2VA,
    roles: tuple[AssetRole, ...] | None = None,
    assets: _Rows = (_IMAGE,),
) -> ProductionCanonicalLoweringV2:
    return ProductionCanonicalLoweringV2(
        base_report_fingerprint=_FINGERPRINT,
        base_report_revision=0,
        override_revision=1,
        task_mode=task_mode,
        binding_roles=tuple(row[1] for row in assets) if roles is None else roles,
        binding_assets=assets,
    )


@pytest.mark.parametrize("assets", [(_IMAGE,), (_VIDEO,), (_IMAGE, _VIDEO)])
def test_visual_lowering_record_accepts_exactly_the_three_canonical_sets(assets: _Rows) -> None:
    record = _v2(assets=assets)
    assert record.task_mode is TaskMode.REF2VA and record.binding_assets == assets
    assert record.binding_roles == (AssetRole.REFERENCE,) * len(assets)


@pytest.mark.parametrize(
    "assets",
    [
        (),
        (("image_1", AssetRole.FIRST_FRAME, MediaKind.IMAGE),),
        (("audio_1", AssetRole.AUDIO_SOURCE, MediaKind.AUDIO),),
        (_VIDEO, _IMAGE),
        (_IMAGE, ("image_2", AssetRole.REFERENCE, MediaKind.IMAGE)),
        (("image_2", AssetRole.REFERENCE, MediaKind.IMAGE),),
        (_IMAGE, _VIDEO, ("video_2", AssetRole.REFERENCE, MediaKind.VIDEO)),
    ],
)
def test_visual_lowering_record_refuses_every_other_set(assets: _Rows) -> None:
    with pytest.raises(ProductionImportError, match="canonical_lowering_visual_assets"):
        _v2(assets=assets)


def test_visual_lowering_record_refuses_disagreeing_or_untyped_rows() -> None:
    with pytest.raises(ProductionImportError, match="canonical_lowering_visual_assets"):
        _v2(roles=(AssetRole.FIRST_FRAME,))
    with pytest.raises(ProductionImportError, match="canonical_lowering_visual_assets"):
        _v2(roles=cast(Any, [AssetRole.REFERENCE]))
    with pytest.raises(ProductionImportError, match="canonical_lowering_visual_assets"):
        _v2(assets=cast(Any, [_IMAGE]))


def test_frame_and_text_modes_stay_closed_to_visual_rows() -> None:
    # The frame branch keeps its own closed roles and error, and carries no visual rows.
    with pytest.raises(ProductionImportError, match="canonical_lowering_frame_roles"):
        _v2(task_mode=TaskMode.I2VA, roles=(AssetRole.FIRST_FRAME,), assets=(_IMAGE,))
    with pytest.raises(ProductionImportError, match="canonical_lowering_frame_roles"):
        _v2(task_mode=TaskMode.T2VA, roles=(), assets=())
    frame = ProductionCanonicalLoweringV2(
        base_report_fingerprint=_FINGERPRINT,
        base_report_revision=0,
        override_revision=1,
        task_mode=TaskMode.FL2VA,
        binding_roles=(AssetRole.FIRST_FRAME, AssetRole.LAST_FRAME),
    )
    assert frame.binding_assets == () and "binding_assets" not in frame.to_wire()
