"""U5d: the prepared context a visual Ref2VA child reads before it binds.

A visual child carries its whole ordered public reference set, the full-reference profile, the
retained visual binding set V2 and the canonical lowering V2 recipe that names the same rows.
Frame children and the binding-free Ref2VA read keep their exact earlier contracts.
"""

import json
from dataclasses import replace
from typing import Any, cast

import pytest
from test_canvas_model_patches import maximum_budget_patches
from test_frame_mode_sequence_start import frame_start_fixture
from test_sequence_media_bindings import binding_wire
from test_visual_reference_start import (
    _image_row,
    _video_row,
    visual_start_fixture,
    visual_wire,
)

from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.adapters.production_context_materializer import (
    ProductionCanonicalLoweringV2,
)
from comfyui_h3_context.adapters.sequence_media_bindings import (
    SequenceMediaBindingSetV1,
    SequenceMediaBindingSetV2,
)
from comfyui_h3_context.core.av_reconstruction import AVOperation, native_av_target_profile
from comfyui_h3_context.core.canonical import canonical_bytes, canonical_fingerprint
from comfyui_h3_context.core.canvas_model_patches import (
    CANVAS_MODEL_PATCHES_BUDGET_BYTES,
    MAX_CANVAS_MODEL_PATCHES,
)
from comfyui_h3_context.core.contracts import (
    CURRENT_PROFILE_VERSION,
    AssetRole,
    MediaKind,
    ProfileIdentity,
    PromptProfile,
    TaskMode,
)
from comfyui_h3_context.core.managed_sequence import (
    MAX_PREPARED_CONTEXT_RESPONSE_BYTES,
    CanvasParametersV1,
    EligibleSegmentExecutionV1,
    GenerationAccelerationV1,
    GroupAccelerationV1,
    ManagedModeQualificationV1,
)
from comfyui_h3_context.core.registry import build_reference_registry

_SETS = [(1, 0), (0, 1), (1, 1)]
_IDS = {(1, 0): ("image_1",), (0, 1): ("video_1",), (1, 1): ("image_1", "video_1")}


def visual_prepared(
    images: int, videos: int
) -> tuple[
    service_module.ManagedSequenceService,
    service_module.ManagedPreparedContextV2,
    SequenceMediaBindingSetV2,
]:
    service, request, qualification, bindings, *_ = visual_start_fixture(images, videos)
    return service, read_prepared(service, request, bindings, qualification), bindings


def read_prepared(
    service: service_module.ManagedSequenceService,
    request: service_module.StartManagedSequenceRequestV1,
    bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2,
    qualification: ManagedModeQualificationV1,
) -> service_module.ManagedPreparedContextV2:
    started = service.start(replace(request, media_bindings=bindings), qualification=qualification)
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
    value = service.read_prepared_child_context(
        service_module.ReadManagedPreparedContextRequestV1(
            request_id="read.visual",
            parent_sequence_id=prepared.parent_sequence_id,
            expected_revision=prepared.revision,
            authorization_fingerprint=prepared.authorization_fingerprint,
            segment_id=segment_id,
            eligible_execution_fingerprint=execution.fingerprint,
            materialization_receipt_fingerprint=execution.materialization_receipt_fingerprint,
            context_workspace_handle=cast(str, prepared.context_workspace_handle),
        )
    )
    assert type(value) is service_module.ManagedPreparedContextV2
    return value


def test_generated_output_audio_assembles_and_is_never_reference_input_audio() -> None:
    # The audio hold counts reference-input audio only: audio rows of the ordered Registry, of the
    # retained bindings and of the recipe. The model's own generated audio is a property of each
    # child's output artifact. Both hold for one visual parent: it keeps zero reference audio and
    # takes no audio-hold refusal, while children whose outputs carry a generated audio stream
    # assemble through the native profile.
    from test_native_assembly_profile import _native_plan

    _service, value, bindings = visual_prepared(1, 1)
    lowering = cast(ProductionCanonicalLoweringV2, value.canonical_lowering)
    reference_audio = [
        *(row for row in value.ordered_references if row.kind is MediaKind.AUDIO),
        *(row for row in bindings.entries if row.kind is MediaKind.AUDIO),
        *(row for row in lowering.binding_assets if row[2] is MediaKind.AUDIO),
    ]
    assert reference_audio == []
    assert {row.kind for row in value.ordered_references} == {MediaKind.IMAGE, MediaKind.VIDEO}

    plan, _approval = _native_plan(native_av_target_profile(864, 480))
    assert plan.segments
    assert all(
        item.descriptor.audio is not None and item.descriptor.stream_count == 2
        for item in plan.segments
    )
    assert all(item.operations == (AVOperation.PASSTHROUGH,) for item in plan.segments)


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_visual_child_reads_its_whole_ordered_set_and_the_full_reference_profile(
    images: int, videos: int
) -> None:
    _service, value, bindings = visual_prepared(images, videos)
    ids = _IDS[(images, videos)]

    assert value.task_mode is TaskMode.REF2VA and value.sequence_task_mode is TaskMode.REF2VA
    assert value.profile.name is PromptProfile.FULL_REFERENCE
    assert tuple(row.asset_id for row in value.ordered_references) == ids
    assert all(row.role is AssetRole.REFERENCE for row in value.ordered_references)
    assert value.geometry_donor_asset_id is None
    assert value.media_bindings == bindings
    assert tuple(row.asset_id for row in cast(Any, value.media_bindings).entries) == ids
    lowering = cast(ProductionCanonicalLoweringV2, value.canonical_lowering)
    assert type(lowering) is ProductionCanonicalLoweringV2
    assert lowering.binding_assets == tuple(
        (row.asset_id, row.role, row.kind) for row in value.ordered_references
    )

    wire = json.loads(canonical_bytes(value.to_wire()))
    assert wire["schema"] == "h3.context.managed_prepared_context.v2"
    assert wire["task_mode"] == wire["sequence_task_mode"] == "ref2va"
    assert wire["profile"] == {"name": "h3_full_reference", "version": "1.0"}
    assert wire["geometry_donor_asset_id"] is None
    assert wire["media_bindings"] == bindings.to_wire()
    # The visual child reads the parent's authorized acceleration from its own prepared context.
    assert value.generation_acceleration == GenerationAccelerationV1(
        reference_to_video=GroupAccelerationV1("lightning", 6)
    )
    assert wire["generation_acceleration"] == {
        "reference_to_video": {"mode": "lightning", "steps": 6}
    }
    assert wire["canonical_lowering"]["binding_assets"] == [
        {"asset_id": row.asset_id, "role": "reference", "kind": row.kind.value}
        for row in value.ordered_references
    ]
    assert wire["canonical_lowering"]["binding_roles"] == ["reference"] * len(ids)


def _profile(name: PromptProfile) -> dict[str, Any]:
    identity = ProfileIdentity(name, CURRENT_PROFILE_VERSION)
    return {"profile": identity, "profile_fingerprint": canonical_fingerprint(identity.to_wire())}


# Each refusal is pinned to its own closed internal code, so a refusal can never pass because some
# other check happened to fire first.
_REFUSAL_CODES = {
    "no_bindings": "prepared_context_media_bindings",
    "frame_codec_set": "prepared_context_media_bindings",
    "frame_sequence_mode": "prepared_context_media_bindings",
    "base_profile": "prepared_context_media_bindings",
    "geometry_donor": "prepared_context_geometry_donor",
    "no_lowering": "prepared_context_canonical_lowering",
    "lowering_names_another_set": "prepared_context_canonical_lowering",
    "frame_lowering": "prepared_context_canonical_lowering",
    "short_set": "prepared_context_media_bindings",
    "reordered_set": "prepared_context_media_bindings",
    "extra_entry": "prepared_context_media_bindings",
    "acceleration_not_closed": "prepared_context_generation_acceleration",
}


def _refusals(value: service_module.ManagedPreparedContextV2) -> list[tuple[str, dict[str, Any]]]:
    lowering = cast(ProductionCanonicalLoweringV2, value.canonical_lowering)
    entries = cast(SequenceMediaBindingSetV2, value.media_bindings).entries
    other_assets = (
        (("video_1", AssetRole.REFERENCE, MediaKind.VIDEO),)
        if value.ordered_references[0].kind is MediaKind.IMAGE
        else (("image_1", AssetRole.REFERENCE, MediaKind.IMAGE),)
    )
    frame_set = SequenceMediaBindingSetV1.from_wire(
        {"schema": "h3.context.sequence_media_binding_set.v1", "entries": [binding_wire(0)]}
    )
    rows: list[tuple[str, dict[str, Any]]] = [
        ("no_bindings", {"media_bindings": None}),
        (
            "acceleration_not_closed",
            {"generation_acceleration": {"mode": "lightning", "steps": 6}},
        ),
        ("frame_codec_set", {"media_bindings": frame_set}),
        ("frame_sequence_mode", {"sequence_task_mode": TaskMode.FL2VA}),
        ("base_profile", _profile(PromptProfile.BASE)),
        ("geometry_donor", {"geometry_donor_asset_id": value.ordered_references[0].asset_id}),
        ("no_lowering", {"canonical_lowering": None}),
        (
            "lowering_names_another_set",
            {
                "canonical_lowering": replace(
                    lowering, binding_assets=other_assets, binding_roles=(AssetRole.REFERENCE,)
                )
            },
        ),
        (
            "frame_lowering",
            {
                "canonical_lowering": ProductionCanonicalLoweringV2(
                    base_report_fingerprint=lowering.base_report_fingerprint,
                    base_report_revision=lowering.base_report_revision,
                    override_revision=lowering.override_revision,
                    task_mode=TaskMode.FL2VA,
                    binding_roles=(AssetRole.FIRST_FRAME, AssetRole.LAST_FRAME),
                )
            },
        ),
    ]
    if len(entries) == 2:
        rows.append(("short_set", {"media_bindings": SequenceMediaBindingSetV2((entries[0],))}))
        rows.append(
            (
                "reordered_set",
                {"media_bindings": SequenceMediaBindingSetV2((entries[1], entries[0]))},
            )
        )
    else:
        rows.append(
            (
                "extra_entry",
                {
                    "media_bindings": SequenceMediaBindingSetV2.from_wire(
                        {
                            "schema": "h3.context.sequence_media_binding_set.v2",
                            "entries": [_image_row(), _video_row()],
                        }
                    )
                },
            )
        )
    return rows


@pytest.mark.parametrize(("images", "videos"), _SETS)
def test_visual_prepared_context_refuses_anything_but_the_exact_recipe(
    images: int, videos: int
) -> None:
    _service, value, _bindings = visual_prepared(images, videos)
    rows = _refusals(value)
    assert len(rows) >= 9 and {name for name, _change in rows} <= set(_REFUSAL_CODES)
    for name, change in rows:
        with pytest.raises(service_module.ManagedSequenceServiceError) as raised:
            replace(value, **change)
        assert (raised.value.code, raised.value.status) == (_REFUSAL_CODES[name], 500), name


def test_a_frame_prepared_context_never_accepts_a_visual_binding_set() -> None:
    service, request, qualification, bindings, *_ = frame_start_fixture()
    frame = read_prepared(service, request, bindings, qualification)
    assert frame.sequence_task_mode is not TaskMode.REF2VA
    visual = SequenceMediaBindingSetV2.from_wire(visual_wire(1, 1))
    # The closed binding-set union is per mode family: frame children keep the V1 codec only.
    with pytest.raises(service_module.ManagedSequenceServiceError) as raised:
        replace(frame, media_bindings=visual)
    assert (raised.value.code, raised.value.status) == ("prepared_context_media_bindings", 500)


def test_visual_prepared_context_wire_stays_inside_the_unchanged_response_cap() -> None:
    _service, value, _bindings = visual_prepared(1, 1)
    image, video = _image_row(), _video_row()

    def widen(prefix: str) -> str:
        return prefix + "n" * (128 - len(prefix))

    for row in (image, video):
        row["loader_node_id"] = widen(row["loader_node_id"])
        row["locator"] = "\U0001f31f" * 512
        row["registry_endpoint"]["node_id"] = widen("registry")
    image["transform"]["node_id"] = image["registry_endpoint"]["source_node_id"] = widen("crop")
    video["registry_endpoint"]["source_node_id"] = video["loader_node_id"]
    video["video_components"]["node_id"] = widen("components")
    video["video_components"]["source_node_id"] = video["loader_node_id"]
    maximum_bindings = SequenceMediaBindingSetV2.from_wire(
        {"schema": "h3.context.sequence_media_binding_set.v2", "entries": [image, video]}
    )
    prompt = "\U0001f31f" * 4096
    maximum = replace(
        value,
        parent_sequence_id="p" * 128,
        segment_id="s" * 128,
        context_report_id="r" * 128,
        context_workspace_handle="ws_" + "w" * 96,
        canonical_prompt=prompt,
        canonical_prompt_fingerprint=canonical_fingerprint(prompt),
        media_bindings=maximum_bindings,
        # The reference-set mode carries the canvas record as well: every value at its longest, and
        # the longest list of model patches the budget allows.
        canvas_parameters=CanvasParametersV1(
            sampler_name="\U0001f31f" * 80,
            scheduler="\U0001f31f" * 80,
            upscale_method="\U0001f31f" * 80,
            weight_dtype="\U0001f31f" * 80,
            clip_device="\U0001f31f" * 80,
            ref_image_size="\U0001f31f" * 80,
            noise_seed=2**53 - 1,
            multiple=512,
            denoise=1.0,
            megapixels=16.0,
            model_patches=maximum_budget_patches(),
            scheduler_patches=MAX_CANVAS_MODEL_PATCHES,
        ),
    )
    entry_sizes = [len(canonical_bytes(entry.to_wire())) for entry in maximum_bindings.entries]
    response_size = len(canonical_bytes(maximum.to_wire()))
    assert all(size <= 4096 for size in entry_sizes)
    assert response_size <= MAX_PREPARED_CONTEXT_RESPONSE_BYTES == 32768
    canvas_wire = cast(dict[str, Any], maximum.to_wire()["canvas_parameters"])
    assert canvas_wire["scheduler_patches"] == MAX_CANVAS_MODEL_PATCHES
    assert len(canonical_bytes(canvas_wire["model_patches"])) == CANVAS_MODEL_PATCHES_BUDGET_BYTES
    assert len(prompt) == 4096 and prompt not in repr(maximum) and "locator" not in repr(maximum)
    # Content-free measurements only; no private execution envelope is printed or persisted.
    print("maximum_visual_entry_bytes", entry_sizes, "maximum_visual_prepared_bytes", response_size)
    # The unchanged registry rows join the fingerprint the context still carries.
    assert (
        canonical_fingerprint(build_reference_registry(maximum.ordered_references).to_wire())
        == maximum.reference_registry_fingerprint
    )
