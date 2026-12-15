"""Visual reference sequences: the scoped native reference admission and its qualification.

The structural_visual_reference scope admits only a binding set of images and/or videos, from
a reference verdict classified out of the same buffer as the blob. It never borrows a T2VA or
keyframe verdict, never admits audio-bearing sets, and never outlives its original observation.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from typing import cast

import pytest
from native_source_doubles import EQUIVALENT_BLOB, observed_source
from test_native_h3_adapter import (
    _audio_only_reference_report,
    _keyframe_report,
    _paired_reference_report,
    _registry_report,
    _report,
    _request,
    _single_keyframe_report,
)
from test_native_source_compatibility import _blob, _install_native_module, _qualify

from comfyui_h3_context.adapters import comfyui_generation_profile as adapter
from comfyui_h3_context.core import (
    NATIVE_H3_SOURCE_BLOB,
    AssetRole,
    ContextReport,
    ExecutionCorrelation,
    MediaKind,
    MediaMetadata,
    NativeH3AdapterError,
    PromptRenderStatus,
    ReferenceAsset,
    build_product_shell_projection,
    build_reference_registry,
)
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.native_composition import qualify_native_composition
from comfyui_h3_context.core.native_guide import GUIDE_REQUIRED_INPUTS, NativeGuideCapability
from comfyui_h3_context.core.native_h3 import (
    NATIVE_H3_DURATION_UNVERIFIED,
    NativeH3Wiring,
    build_native_h3_wiring,
)
from comfyui_h3_context.core.native_keyframe_structure import (
    PRODUCTION_MANIFEST as KEYFRAME_MANIFEST,
)
from comfyui_h3_context.core.native_keyframe_structure import (
    KeyframeStructureReason,
    NativeKeyframeStructureVerdict,
)
from comfyui_h3_context.core.native_reference_structure import (
    PRODUCTION_MANIFEST as REFERENCE_MANIFEST,
)
from comfyui_h3_context.core.native_reference_structure import (
    NativeReferenceStructureVerdict,
    ReferenceStructureReason,
    classify_native_reference_source,
)
from comfyui_h3_context.core.native_source_compatibility import (
    NativeSourceCompatibilityV2,
    NativeSourceObservation,
    qualify_native_source_compatibility,
)
from comfyui_h3_context.nodes import (
    H3ContextCompilerNode,
    H3ContextPlanNode,
    H3ContextValidatorNode,
    H3ReferenceRegistryNode,
)

_CHANGED = "definition:MiniMaxH3ReferenceToVideo.execute"
_SCOPE = "structural_visual_reference"


def _verdict(check: str = "admitted") -> NativeReferenceStructureVerdict:
    reason = (
        ReferenceStructureReason.ADMITTED
        if check == "admitted"
        else ReferenceStructureReason.CHANGED
    )
    return NativeReferenceStructureVerdict(reason, check, REFERENCE_MANIFEST.fingerprint)


def _visual_report(*kinds: MediaKind) -> ContextReport:
    # A video without a declared duration leaves the wiring not queue-ready, which the
    # composition would hold for a different reason; every fixture video declares five seconds.
    assets = tuple(
        ReferenceAsset(
            f"{kind.value}_{ordinal}",
            kind,
            AssetRole.REFERENCE,
            ordinal,
            metadata=(
                MediaMetadata(duration_seconds=Decimal("5")) if kind is MediaKind.VIDEO else None
            ),
        )
        for ordinal, kind in enumerate(kinds, start=1)
    )
    return _registry_report(build_reference_registry(assets))


def _visual_wiring(*kinds: MediaKind) -> NativeH3Wiring:
    return build_native_h3_wiring(_visual_report(*kinds))


def _with_reference(
    source: NativeSourceObservation, verdict: NativeReferenceStructureVerdict | None
) -> NativeSourceObservation:
    return replace(source, reference=verdict)


def _admitted_source() -> NativeSourceObservation:
    return _with_reference(
        cast(NativeSourceObservation, observed_source(EQUIVALENT_BLOB)), _verdict()
    )


@pytest.mark.parametrize(
    "kinds",
    [
        (MediaKind.IMAGE,),
        (MediaKind.VIDEO,),
        (MediaKind.IMAGE, MediaKind.VIDEO),
        (MediaKind.IMAGE, MediaKind.IMAGE, MediaKind.VIDEO),
    ],
)
def test_reference_receipt_has_its_own_scope_and_original_source_currentness(
    kinds: tuple[MediaKind, ...],
) -> None:
    wiring = _visual_wiring(*kinds)
    assert wiring.task_mode is TaskMode.REF2VA and wiring.bindings
    base = cast(NativeSourceObservation, observed_source(EQUIVALENT_BLOB))
    # A source without a reference verdict is never promoted, whatever its T2VA structure says.
    assert qualify_native_source_compatibility(base, wiring) is None
    source = _admitted_source()
    receipt = qualify_native_source_compatibility(source, wiring)
    assert type(receipt) is NativeSourceCompatibilityV2 and receipt.scope == _SCOPE
    assert receipt.admits(source, wiring)
    # Every byte, origin or verdict change invalidates the ORIGINAL receipt.
    assert not receipt.admits(replace(source, source_blob="2" * 40), wiring)
    assert not receipt.admits(replace(source, _origin=("replaced",)), wiring)
    changed = _with_reference(source, _verdict(_CHANGED))
    assert not receipt.admits(changed, wiring)
    assert not receipt.admits(_with_reference(source, None), wiring)
    assert qualify_native_source_compatibility(changed, wiring) is None


def test_reference_receipt_cannot_admit_another_mode_or_borrow_another_scope() -> None:
    wiring = _visual_wiring(MediaKind.IMAGE, MediaKind.VIDEO)
    source = _admitted_source()
    receipt = qualify_native_source_compatibility(source, wiring)
    assert receipt is not None
    for other in (
        build_native_h3_wiring(_report()),
        build_native_h3_wiring(_keyframe_report()),
        build_native_h3_wiring(_single_keyframe_report(TaskMode.I2VA)),
        build_native_h3_wiring(_single_keyframe_report(TaskMode.L2VA)),
    ):
        assert not receipt.admits(source, other)
    # A T2VA or keyframe verdict, even fully admitted, never grants reference execution.
    keyframe_only = replace(
        cast(NativeSourceObservation, observed_source(EQUIVALENT_BLOB)),
        keyframes=NativeKeyframeStructureVerdict(
            KeyframeStructureReason.ADMITTED, "admitted", KEYFRAME_MANIFEST.fingerprint
        ),
        guide=NativeGuideCapability(True, GUIDE_REQUIRED_INPUTS),
    )
    assert qualify_native_source_compatibility(keyframe_only, wiring) is None
    # And the reference verdict grants no keyframe execution: this source carries no keyframe
    # verdict, so every keyframe wiring stays unqualified.
    for report in (_keyframe_report(), _single_keyframe_report(TaskMode.I2VA)):
        assert qualify_native_source_compatibility(source, build_native_h3_wiring(report)) is None
    # The same source still earns the T2VA receipt from its own T2VA verdict, in the T2VA scope,
    # never in the reference scope.
    t2va_receipt = qualify_native_source_compatibility(source, build_native_h3_wiring(_report()))
    assert t2va_receipt is not None and t2va_receipt.scope == "structural_t2va_without_bindings"


def _image_video_audio_report() -> ContextReport:
    return _report(TaskMode.REF2VA, with_references=True)


@pytest.mark.parametrize("report_name", ["paired_video", "audio_only", "image_video_audio"])
def test_reference_receipt_keeps_every_audio_bearing_set_held(report_name: str) -> None:
    factories: dict[str, Callable[[], ContextReport]] = {
        "paired_video": _paired_reference_report,
        "audio_only": _audio_only_reference_report,
        "image_video_audio": _image_video_audio_report,
    }
    report = factories[report_name]()
    wiring = build_native_h3_wiring(report)
    assert any(binding.kind is MediaKind.AUDIO for binding in wiring.bindings)
    # CRITICAL pairing with the audio hold: an audited reference definition, audio branches
    # included, does not authorize audio execution for any binding set.
    assert qualify_native_source_compatibility(_admitted_source(), wiring) is None


def test_reference_receipt_fingerprint_binds_scope_classifier_manifest_and_raw_identity() -> None:
    wiring = _visual_wiring(MediaKind.IMAGE, MediaKind.VIDEO)
    source = _admitted_source()
    receipt = qualify_native_source_compatibility(source, wiring)
    again = qualify_native_source_compatibility(source, wiring)
    assert receipt is not None and again is not None and receipt.fingerprint == again.fingerprint
    other_blob = replace(source, source_blob="2" * 40)
    other = qualify_native_source_compatibility(other_blob, wiring)
    assert other is not None and other.fingerprint != receipt.fingerprint
    t2va = qualify_native_source_compatibility(
        cast(NativeSourceObservation, observed_source(EQUIVALENT_BLOB)),
        build_native_h3_wiring(_report()),
    )
    assert t2va is not None and t2va.fingerprint != receipt.fingerprint
    # A reference verdict from a foreign manifest or classifier schema is not production admission.
    foreign = _with_reference(
        source,
        NativeReferenceStructureVerdict(
            ReferenceStructureReason.ADMITTED, "admitted", "sha256:" + "0" * 64
        ),
    )
    assert qualify_native_source_compatibility(foreign, wiring) is None
    foreign_schema = _with_reference(
        source,
        NativeReferenceStructureVerdict(
            ReferenceStructureReason.ADMITTED,
            "admitted",
            REFERENCE_MANIFEST.fingerprint,
            classifier_schema="h3.native_reference_structure.v0",
        ),
    )
    assert qualify_native_source_compatibility(foreign_schema, wiring) is None


def test_composition_names_a_changed_reference_structure_and_admits_the_receipt() -> None:
    report = _visual_report(MediaKind.IMAGE, MediaKind.VIDEO)
    wiring = build_native_h3_wiring(report)
    assert wiring.queue_ready
    base = cast(NativeSourceObservation, observed_source(EQUIVALENT_BLOB))
    held_unclassified = _qualify([base], report=report, wiring=wiring)
    assert (held_unclassified.reason, held_unclassified.detail) == (
        "native_source_identity_mismatch",
        "receipt_absent",
    )
    changed = _with_reference(base, _verdict(_CHANGED))
    held = _qualify([changed], report=report, wiring=wiring)
    # The closed manifest identifier is the only detail; no source text or path is carried.
    assert (held.reason, held.detail) == ("native_reference_structure_changed", _CHANGED)
    source = _admitted_source()
    receipt = qualify_native_source_compatibility(source, wiring)
    assert receipt is not None
    result = _qualify([source], report=report, wiring=wiring, receipt=receipt)
    assert result.qualified and result.detail == "structural_receipt"
    result.assert_current(report, wiring)
    assert result.to_wire()["source_compatibility_fingerprint"] == receipt.fingerprint


def test_composition_does_not_misreport_an_audio_hold_as_a_structure_change() -> None:
    # An audio-bearing set is held whatever the source says, so a changed reference definition
    # must not be named as its reason: it keeps the generic absent-receipt hold.
    mixed = _registry_report(
        build_reference_registry(
            (
                ReferenceAsset("image_1", MediaKind.IMAGE, AssetRole.REFERENCE, 1),
                ReferenceAsset(
                    "video_1",
                    MediaKind.VIDEO,
                    AssetRole.REFERENCE,
                    2,
                    metadata=MediaMetadata(duration_seconds=Decimal("5")),
                ),
                ReferenceAsset(
                    "audio_1",
                    MediaKind.AUDIO,
                    AssetRole.AUDIO_SOURCE,
                    3,
                    metadata=MediaMetadata(duration_seconds=Decimal("5")),
                ),
            )
        )
    )
    changed = _with_reference(
        cast(NativeSourceObservation, observed_source(EQUIVALENT_BLOB)), _verdict(_CHANGED)
    )
    for report in (_audio_only_reference_report(), mixed):
        wiring = build_native_h3_wiring(report)
        assert wiring.queue_ready and any(row.kind is MediaKind.AUDIO for row in wiring.bindings)
        held = _qualify([changed], report=report, wiring=wiring)
        assert (held.reason, held.detail) == ("native_source_identity_mismatch", "receipt_absent")


def test_observer_classifies_the_reference_verdict_from_the_one_registered_buffer(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    content = b"# model-free source observer fixture\n"
    source, _module, _mappings = _install_native_module(monkeypatch, tmp_path, content)
    observed = adapter._observe_native_composition().source
    assert observed is not None and observed.source_blob == _blob(content)
    verdict = observed.reference
    assert verdict == classify_native_reference_source(content)
    assert verdict is not None and verdict.reason is ReferenceStructureReason.CHANGED
    # A write racing the classification cannot mix bytes: every verdict shares one buffer.
    received: list[bytes] = []

    def racing(buffer: bytes) -> NativeReferenceStructureVerdict:
        received.append(buffer)
        source.write_bytes(b"# rewritten while classifying\n")
        return classify_native_reference_source(buffer)

    monkeypatch.setattr(adapter, "classify_native_reference_source", racing)
    raced = adapter._observe_native_source()
    assert raced is not None and received == [content]
    assert raced.source_blob == _blob(received[0])
    assert raced.reference == classify_native_reference_source(content)


def _canonical_visual_report(*, images: int, videos: int) -> ContextReport:
    # The shape every managed visual segment has: the real Registry node issues metadata-free
    # assets, so a video never declares a duration and its wiring is not queue-ready.
    registry = H3ReferenceRegistryNode().build_registry(
        images=[object() for _ in range(images)],
        videos=[object() for _ in range(videos)],
        audios=[],
    )[0]
    plan = H3ContextPlanNode().build_plan(_request(TaskMode.REF2VA), registry)[0]
    _, _, document = H3ContextCompilerNode().compile(plan)
    assert document.status is PromptRenderStatus.RENDERED
    return H3ContextValidatorNode().validate(plan, document)[1]


def _baseline_source() -> NativeSourceObservation:
    return cast(NativeSourceObservation, observed_source(NATIVE_H3_SOURCE_BLOB))


@pytest.mark.parametrize("images", [0, 1, 2])
def test_composition_qualifies_a_canonical_visual_set_with_a_video(images: int) -> None:
    report = _canonical_visual_report(images=images, videos=1)
    assert all(asset.metadata is None for asset in report.request.reference_registry.assets)
    wiring = build_native_h3_wiring(report)
    # The Sidebar contract is untouched: the wiring still reports the unverified duration.
    assert wiring.limitations == (NATIVE_H3_DURATION_UNVERIFIED,) and not wiring.queue_ready
    on_baseline = _qualify([_baseline_source()], report=report, wiring=wiring)
    assert (on_baseline.reason, on_baseline.detail) == (
        "qualified_structural_composition",
        "baseline_blob",
    )
    source = _admitted_source()
    receipt = qualify_native_source_compatibility(source, wiring)
    assert receipt is not None and receipt.scope == _SCOPE
    result = _qualify([source], report=report, wiring=wiring, receipt=receipt)
    assert result.qualified
    assert (result.reason, result.detail) == (
        "qualified_structural_composition",
        "structural_receipt",
    )
    result.assert_current(report, wiring)
    assert not wiring.queue_ready


def test_clause_leaves_the_rest_of_the_reason_chain_in_force() -> None:
    report = _canonical_visual_report(images=1, videos=1)
    wiring = build_native_h3_wiring(report)
    assert not wiring.queue_ready
    # A missing host, an unclassified source and a changed definition each keep their own named
    # hold; none of them is reported as a duration hold.
    assert qualify_native_composition(report, wiring).reason == "native_host_unqualified"
    base = cast(NativeSourceObservation, observed_source(EQUIVALENT_BLOB))
    absent = _qualify([base], report=report, wiring=wiring)
    assert (absent.reason, absent.detail) == ("native_source_identity_mismatch", "receipt_absent")
    changed = _qualify([_with_reference(base, _verdict(_CHANGED))], report=report, wiring=wiring)
    assert (changed.reason, changed.detail) == ("native_reference_structure_changed", _CHANGED)


@pytest.mark.parametrize("name", ["audio_only", "paired_video", "image_video_audio"])
def test_clause_keeps_every_audio_bearing_set_on_the_duration_hold(name: str) -> None:
    factories: dict[str, Callable[[], ContextReport]] = {
        "audio_only": lambda: _audio_only_reference_report(with_duration=False),
        "paired_video": _paired_reference_report,
        "image_video_audio": _image_video_audio_report,
    }
    report = factories[name]()
    wiring = build_native_h3_wiring(report)
    assert any(row.kind is MediaKind.AUDIO for row in wiring.bindings)
    assert wiring.limitations == (NATIVE_H3_DURATION_UNVERIFIED,) and not wiring.queue_ready
    for source in (_baseline_source(), _admitted_source()):
        held = _qualify([source], report=report, wiring=wiring)
        assert not held.qualified and held.reason == "native_duration_unqualified"


def test_clause_keeps_the_declared_reference_duration_limits_in_the_wiring() -> None:
    def build(*durations: str | None) -> NativeH3Wiring:
        assets = [ReferenceAsset("image_1", MediaKind.IMAGE, AssetRole.REFERENCE, 1)]
        for ordinal, value in enumerate(durations, start=1):
            metadata = None if value is None else MediaMetadata(duration_seconds=Decimal(value))
            assets.append(
                ReferenceAsset(
                    f"video_{ordinal}", MediaKind.VIDEO, AssetRole.REFERENCE, ordinal + 1, metadata
                )
            )
        return build_native_h3_wiring(_registry_report(build_reference_registry(tuple(assets))))

    # Only the ABSENCE of a declared duration stops being a composition hold; a declared value
    # outside the native limits still raises while the wiring is built.
    with pytest.raises(NativeH3AdapterError, match="h3_base_reference_duration_limit"):
        build(None, "1")
    with pytest.raises(NativeH3AdapterError, match="h3_base_video_duration_total"):
        build(None, "10", "10")


def test_clause_is_closed_to_other_modes_and_to_any_extra_limitation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = "comfyui_h3_context.core.native_h3._h3_base_preflight"

    def flagged(*extra: str) -> Callable[[ContextReport], tuple[str, ...]]:
        def preflight(_report: ContextReport) -> tuple[str, ...]:
            return (NATIVE_H3_DURATION_UNVERIFIED, *extra)

        return preflight

    # No other mode can carry the limitation today, so force it to prove that the exemption
    # belongs to Ref2VA alone and a future producer of the limitation does not inherit it.
    monkeypatch.setattr(target, flagged())
    for other in (
        _report(),
        _single_keyframe_report(TaskMode.I2VA),
        _single_keyframe_report(TaskMode.L2VA),
        _keyframe_report(),
    ):
        wiring = build_native_h3_wiring(other)
        assert wiring.limitations == (NATIVE_H3_DURATION_UNVERIFIED,)
        held = _qualify([_baseline_source()], report=other, wiring=wiring)
        assert not held.qualified and held.reason == "native_duration_unqualified"
    # An additional limitation on a visual Ref2VA set keeps the hold.
    monkeypatch.setattr(target, flagged("h3_base_future_limitation"))
    report = _canonical_visual_report(images=1, videos=1)
    wiring = build_native_h3_wiring(report)
    assert wiring.limitations == (NATIVE_H3_DURATION_UNVERIFIED, "h3_base_future_limitation")
    held = _qualify([_baseline_source()], report=report, wiring=wiring)
    assert not held.qualified and held.reason == "native_duration_unqualified"


def test_sidebar_projection_stays_not_ready_for_a_qualified_video_set() -> None:
    report = _canonical_visual_report(images=1, videos=1)
    wiring = build_native_h3_wiring(report)
    source = _admitted_source()
    receipt = qualify_native_source_compatibility(source, wiring)
    assert receipt is not None
    composition = _qualify([source], report=report, wiring=wiring, receipt=receipt)
    assert composition.qualified
    projection = build_product_shell_projection(
        report, wiring, ExecutionCorrelation("prompt-1", "17"), composition=composition
    )
    # A6.2: the managed composition may qualify, but the Sidebar's own readiness keeps reading
    # the wiring, so its output for this set is exactly what it was before the managed clause.
    assert projection.native_queue_ready is False
    assert projection.readiness_reason == "native_input_unqualified"
    assert NATIVE_H3_DURATION_UNVERIFIED in projection.limitations
    assert "native_duration_unqualified" not in projection.limitations
