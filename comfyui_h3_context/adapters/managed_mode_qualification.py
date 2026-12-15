"""Explicit, bounded qualification of the retained canonical Production plan."""

from __future__ import annotations

import hashlib
import logging
import math
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from ..core.canonical import canonical_fingerprint
from ..core.constraints import HardConstraintSet
from ..core.contracts import MediaKind, TaskMode
from ..core.generation_profile import FamilyDisposition, materialization_bases
from ..core.guide_conformance import evaluate_guide_conformance
from ..core.managed_sequence import (
    ManagedModeQualificationV1,
    ManagedModeQualificationV2,
    ManagedModeQualificationV3,
    ManagedProducerQualification,
)
from ..core.native_composition import NativeCompositionDisposition
from ..core.native_guide import NativeGuideCapability
from ..core.native_keyframe_structure import is_production_admission as is_keyframe_admission
from ..core.native_mode_matrix import build_default_native_mode_matrix
from ..core.native_reference_structure import is_production_admission as is_reference_admission
from ..core.native_source_compatibility import NativeSourceObservation
from ..core.production_import import ProductionAutomaticPlanAuthorityV2
from ..core.reference_segment_execution import executed_segment
from ..core.sequence_continuation import ContinuationReadiness
from . import comfyui_generation_profile as profile_adapter
from .comfyui_continuation_probe import ContinuationProbe
from .comfyui_generation_profile import build_generation_profile
from .comfyui_production_workspace import ProductionWorkbenchError, ProductionWorkspaceRegistry
from .managed_asset_resolution import (
    build_managed_asset_resolution,
    build_managed_native_composition,
)
from .production_context_materializer import (
    MAX_PRODUCTION_CANONICAL_LOWERING_PROMPT_LENGTH,
    CanonicalProductionMaterializationSnapshot,
    ProductionCanonicalLoweringV2,
    claim_canonical_production_materialization,
)

QUALIFICATION_TTL_SECONDS = 60
#: Issued qualifications whose loaded-source observation is retained for later currentness checks.
_MAX_ISSUED_SOURCES = 8
_LOGGER = logging.getLogger(__name__)
_NOT_ISSUED = object()
#: The native input each visual reference kind feeds; audio never appears here.
_VISUAL_NATIVE_INPUTS = {MediaKind.IMAGE: "ref_images", MediaKind.VIDEO: "ref_videos"}
#: The composition reasons that say the loaded native source was read and no audited lineage admits
#: it. They are the only holds that get the distinct public reason below.
_UNRECOGNIZED_SOURCE_COMPOSITION_REASONS = frozenset(
    {
        "native_t2va_structure_changed",
        "native_keyframe_structure_changed",
        "native_reference_structure_changed",
    }
)
_COMPILER_SOURCES = (
    "core/audit_override.py",
    "core/canonical.py",
    "core/canonical_context_pipeline.py",
    "core/constraints.py",
    "core/context_reporting.py",
    "core/contracts.py",
    "core/guide_conformance.py",
    "core/intent_graph.py",
    "core/linting.py",
    "core/managed_sequence.py",
    "core/native_composition.py",
    "core/native_asset_resolution.py",
    "core/native_source_compatibility.py",
    "core/native_t2va_structure.py",
    "core/native_t2va_baseline.py",
    "core/native_keyframe_structure.py",
    "core/native_keyframe_baseline.py",
    "core/native_reference_structure.py",
    "core/native_reference_baseline.py",
    "core/native_baseline_v0_44.py",
    "core/native_guide.py",
    "core/native_h3.py",
    "core/native_mode_matrix.py",
    "core/normalization.py",
    "core/generation_profile.py",
    "core/production_duration.py",
    "core/production_import.py",
    "core/production_semantics.py",
    "core/production_storyboard.py",
    "core/profiles.py",
    "core/prompt_fidelity.py",
    "core/reference_segment_execution.py",
    "core/registry.py",
    "core/rendering.py",
    "core/sequence_continuation.py",
    "core/sequence_execution.py",
    "core/validation_lifecycle.py",
    "adapters/comfyui_generation_profile.py",
    "adapters/comfyui_continuation_probe.py",
    "adapters/production_context_materializer.py",
    "adapters/managed_mode_qualification.py",
    "adapters/managed_asset_resolution.py",
)


def compiler_identity() -> str:
    """Fingerprint bounded installed implementation bytes, never browser-supplied claims."""
    root = Path(__file__).resolve().parent.parent
    digests = []
    try:
        for relative in _COMPILER_SOURCES:
            with (root / relative).open("rb") as stream:
                content = stream.read(262_145)
            if len(content) > 262_144:
                raise ValueError("compiler source capacity")
            digests.append([relative, hashlib.sha256(content).hexdigest()])
    except (OSError, ValueError):
        raise ProductionWorkbenchError("qualification_compiler_unavailable", 409) from None
    return canonical_fingerprint(digests)


def _visual_recipe_available(
    snapshot: CanonicalProductionMaterializationSnapshot, source: object
) -> bool:
    """Whether one visual Ref2VA child has its closed canonical recipe and an admitted source.

    CRITICAL: the recipe record is the only authority. It exists only for the ordered one-image,
    one-video or image-plus-video sets of public Registry slots, never for an audio-bearing set,
    so deriving this from the wiring alone, or accepting a missing record, would let an audio or
    hand-built reference set past the audio hold. The native-input names here mirror the
    visual compatibility scope; the audited reference verdict, not the blob, admits the source.
    """
    lowering = snapshot.canonical_lowering
    bindings = snapshot.wiring.bindings
    return (
        type(lowering) is ProductionCanonicalLoweringV2
        and lowering.task_mode is TaskMode.REF2VA
        and len(bindings) == len(lowering.binding_assets)
        and all(
            (row.asset_id, row.kind) == (asset_id, kind)
            and row.native_input == _VISUAL_NATIVE_INPUTS.get(kind)
            and row.native_slot != row.native_input
            for row, (asset_id, _role, kind) in zip(bindings, lowering.binding_assets, strict=True)
        )
        and type(source) is NativeSourceObservation
        and is_reference_admission(source.reference)
    )


class ManagedQualificationProducer:
    """One preparation at a time; each ephemeral Context is released before its successor."""

    def __init__(
        self,
        production_registry: ProductionWorkspaceRegistry,
        *,
        clock: Callable[[], float] = time.monotonic,
        continuation_probe: Callable[[], ContinuationReadiness] | None = None,
    ) -> None:
        self._production = production_registry
        self._clock = clock
        # The semantic host probe, repeated no more often than the qualification TTL. Injected so a
        # test can present each missing capability without a host.
        self._continuation_probe = (
            ContinuationProbe(clock=clock).observe
            if continuation_probe is None
            else continuation_probe
        )
        self._lock = threading.Lock()
        self._issued_lock = threading.Lock()
        # Fingerprint -> (expiry, loaded-source observation at issuance). In-process only.
        self._issued: dict[str, tuple[float, NativeSourceObservation | None]] = {}

    def _now(self) -> float:
        value = self._clock()
        if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise ProductionWorkbenchError("qualification_clock", 503)
        return float(value)

    def _remember(
        self, qualification: ManagedProducerQualification, source: NativeSourceObservation | None
    ) -> None:
        now = self._now()
        with self._issued_lock:
            live = {
                key: value
                for key, value in self._issued.items()
                if value[0] > now and key != qualification.fingerprint
            }
            # Oldest entries go first; an evicted qualification simply fails closed later.
            while len(live) >= _MAX_ISSUED_SOURCES:
                live.pop(next(iter(live)))
            live[qualification.fingerprint] = (qualification.expires_at, source)
            self._issued = live

    def _issued_source(self, qualification: ManagedProducerQualification) -> object:
        """The source observed at issuance, or a sentinel equal to no observation."""
        with self._issued_lock:
            issued = self._issued.get(qualification.fingerprint)
        return _NOT_ISSUED if issued is None else issued[1]

    @contextmanager
    def guard_current(
        self,
        qualification: ManagedProducerQualification,
        *,
        workspace_handle: str,
        expected_workspace_revision: int,
        expected_workspace_fingerprint: str,
        expected_plan_fingerprint: str,
    ) -> Iterator[None]:
        if (
            build_generation_profile().fingerprint() != qualification.host_profile_fingerprint
            or compiler_identity() != qualification.baseline.compiler_fingerprint
            or build_managed_asset_resolution().inventory_fingerprint
            != qualification.asset_resolution_fingerprint
            # CRITICAL: a FRESH observation must equal the one recorded at issuance. Never
            # refresh authority from newer bytes; a benign file edit still invalidates it.
            or self._issued_source(qualification)
            != profile_adapter._observe_native_composition().source
            or self._now() >= qualification.expires_at
        ):
            raise ProductionWorkbenchError("qualification_changed", 409)
        with self._production.guard_automatic_plan_authority(
            workspace_handle,
            expected_workspace_revision=expected_workspace_revision,
            expected_workspace_fingerprint=expected_workspace_fingerprint,
            expected_plan_fingerprint=expected_plan_fingerprint,
        ):
            yield

    def observe(
        self,
        *,
        workspace_handle: str,
        expected_workspace_revision: int,
        expected_workspace_fingerprint: str,
        expected_plan_fingerprint: str,
        previous: ManagedProducerQualification | None = None,
    ) -> ManagedModeQualificationV3:
        if not self._lock.acquire(blocking=False):
            raise ProductionWorkbenchError("qualification_busy", 423)
        try:
            now = self._now()
            if previous is not None and now >= previous.expires_at:
                raise ProductionWorkbenchError("qualification_expired", 409)
            authority = self._production.claim_automatic_plan_authority(
                workspace_handle,
                expected_workspace_revision=expected_workspace_revision,
                expected_workspace_fingerprint=expected_workspace_fingerprint,
                expected_plan_fingerprint=expected_plan_fingerprint,
            )
            if type(authority) is not ProductionAutomaticPlanAuthorityV2:
                raise ProductionWorkbenchError("qualification_plan_unqualified", 409)
            profile = build_generation_profile()
            assets = build_managed_asset_resolution()
            # IMPORTANT: the loaded native source is observed once as the original fact; every
            # segment's fresh observation and the final recheck must equal it.
            source = profile_adapter._observe_native_composition().source
            if previous is not None and self._issued_source(previous) != source:
                raise ProductionWorkbenchError("qualification_changed", 409)
            admission: str | None = None
            modes = []
            for template, _family, names in materialization_bases():
                basis = profile.basis(template)
                if basis.disposition not in (
                    FamilyDisposition.AVAILABLE,
                    FamilyDisposition.ASSET_RELOCATED,
                    FamilyDisposition.MISSING_ASSET,
                ):
                    raise ProductionWorkbenchError("qualification_host_unqualified", 409)
                for name in names:
                    if profile.for_task_mode(name) is not basis:
                        raise ProductionWorkbenchError("qualification_modes_incomplete", 409)
                    modes.append(TaskMode(name))
            compiler = compiler_identity()
            matrix = build_default_native_mode_matrix()
            if set(modes) != {row.task_mode for row in matrix.modes}:
                raise ProductionWorkbenchError("qualification_modes_incomplete", 409)
            compositions = []
            guide_readiness = []
            receipts = []
            for segment in authority.proposal.segments:
                claim, receipt = self._production.materialize_automatic_plan_segment(
                    authority, segment.segment_id
                )
                try:
                    if receipt.capability_fingerprint != matrix.fingerprint:
                        raise ProductionWorkbenchError("qualification_capability_changed", 409)
                    snapshot = claim_canonical_production_materialization(claim)
                    composition = build_managed_native_composition(
                        snapshot.report, snapshot.wiring, assets
                    )
                    composition.assert_current(snapshot.report, snapshot.wiring)
                    if composition.disposition is not NativeCompositionDisposition.QUALIFIED:
                        # Closed identifiers only: no source text, path or exception detail.
                        _LOGGER.info(
                            "H3 Context managed qualification held: composition=%s detail=%s",
                            composition.reason,
                            composition.detail,
                        )
                        # CRITICAL: only a source that was read and matched no audited lineage gets
                        # native_source_structure_unrecognized, whose advice is to update ComfyUI
                        # first and this extension second. A missing native workflow, an
                        # unreadable source or a held audio set keeps the generic reason, because
                        # that advice would send those users to the wrong fix.
                        raise ProductionWorkbenchError(
                            (
                                "native_source_structure_unrecognized"
                                if composition.reason in _UNRECOGNIZED_SOURCE_COMPOSITION_REASONS
                                else "qualification_composition_unqualified"
                            ),
                            409,
                        )
                    if composition.observed_source() != source:
                        raise ProductionWorkbenchError("qualification_changed", 409)
                    # CRITICAL: a segment that keeps hard constraints never has a canonical
                    # lowering (_derive_canonical_lowering refuses any non-empty set), so the
                    # binding check below would hold it as a frame or host problem and tell the
                    # user to update ComfyUI, which cannot help. Key this reason on the constraint
                    # set itself, never on `lowering is None`: a missing lowering has other causes
                    # that must keep their reason. Keep it after the composition and source checks,
                    # so a host that needs an update is still told so first. It only names a hold
                    # that already happens; retire it with any change that certifies constraints.
                    if snapshot.report.request.hard_constraints != HardConstraintSet.empty():
                        raise ProductionWorkbenchError(
                            "qualification_segment_hard_constrained", 409
                        )
                    # CRITICAL: a source plan whose intent graph declares subjects (the "H3 Intent
                    # Graph Producer" node) never has a canonical lowering either: the segment is
                    # rebuilt around that explicit graph and no longer equals the plan the
                    # canonical rebuild certifies. Without this reason the binding check below
                    # holds it as a frame or host problem and tells the user to update ComfyUI,
                    # which cannot help. Key it on the declared subjects, never on
                    # `lowering is None`; keep it after the composition, source and constraint
                    # checks, so a host that needs an update, or a constraint, is still named
                    # first, and before the length check, because the remedy for subjects (describe
                    # them in the shot rows) adds text. It only names a hold that already happens;
                    # retire it with any change that certifies such a plan.
                    if snapshot.report.plan.intent_graph.subjects:
                        raise ProductionWorkbenchError(
                            "qualification_segment_intent_graph_subjects", 409
                        )
                    # CRITICAL: the bound is the lowering's own, imported and never copied: a
                    # copy that drifted would name a hold that no longer happens or miss one that
                    # does. The text measured is the segment's rendered prompt as it runs, the
                    # exact `local_prompt` the lowering measures, never a single shot row: the
                    # render adds a heading and a label to every shot, so several short rows can
                    # each pass the per-row limit and still exceed this one. A film with an adopted
                    # still runs a longer string than its text segment. It only names a hold that
                    # already happens; retire it with any change that lifts the bound.
                    running = executed_segment(authority.proposal, segment).local_prompt
                    if len(running) > MAX_PRODUCTION_CANONICAL_LOWERING_PROMPT_LENGTH:
                        raise ProductionWorkbenchError("qualification_segment_prompt_too_long", 409)
                    admission = composition.detail
                    roles = {
                        TaskMode.T2VA: (),
                        TaskMode.I2VA: ("first_frame",),
                        TaskMode.L2VA: ("last_frame",),
                        TaskMode.FL2VA: ("first_frame", "last_frame"),
                    }.get(snapshot.report.request.task_mode)
                    lowering = snapshot.canonical_lowering
                    # CRITICAL: readiness qualifies only the canonical frame or visual recipe and
                    # loaded native/guide support. Exact locator/receipt claims remain a Start gate.
                    if snapshot.report.request.task_mode is TaskMode.REF2VA:
                        bindings_unavailable = not _visual_recipe_available(snapshot, source)
                    else:
                        bindings_unavailable = (
                            roles is None
                            or lowering is None
                            or tuple(row.native_input for row in snapshot.wiring.bindings) != roles
                            or any(
                                row.kind is not MediaKind.IMAGE
                                or row.native_slot != row.native_input
                                for row in snapshot.wiring.bindings
                            )
                            or (
                                bool(roles)
                                and (
                                    type(lowering) is not ProductionCanonicalLoweringV2
                                    or lowering.task_mode is not snapshot.report.request.task_mode
                                    or tuple(role.value for role in lowering.binding_roles) != roles
                                    or type(source) is not NativeSourceObservation
                                    or not is_keyframe_admission(source.keyframes)
                                    or type(source.guide) is not NativeGuideCapability
                                    or not source.guide.admitted
                                )
                            )
                        )
                    if bindings_unavailable:
                        raise ProductionWorkbenchError(
                            "qualification_host_bindings_unavailable", 409
                        )
                    guide = evaluate_guide_conformance(
                        snapshot.report.plan, snapshot.report.prompt_document
                    )
                    # IMPORTANT: native execution admission does not grant official-guide READY.
                    # Preserve the independent verdict explicitly instead of upgrading a draft.
                    guide_readiness.append(guide.readiness)
                    snapshot.assert_current()
                    compositions.append(
                        canonical_fingerprint(
                            {"composition": composition.to_wire(), "guide": guide.to_wire()}
                        )
                    )
                    receipts.append(receipt.fingerprint)
                finally:
                    # CRITICAL: the accepted materializer owns one scratch lease. Holding it
                    # across segments prevents the next segment and can exhaust Sidebar capacity.
                    claim.release()
            current = self._production.claim_automatic_plan_authority(
                workspace_handle,
                expected_workspace_revision=expected_workspace_revision,
                expected_workspace_fingerprint=expected_workspace_fingerprint,
                expected_plan_fingerprint=expected_plan_fingerprint,
            )
            if (
                current is not authority
                or build_generation_profile() != profile
                or compiler_identity() != compiler
                or profile_adapter._observe_native_composition().source != source
            ):
                raise ProductionWorkbenchError("qualification_changed", 409)
            assets.assert_current()
            base = ManagedModeQualificationV2(
                ManagedModeQualificationV1(
                    matrix.fingerprint,
                    compiler,
                    tuple(modes),
                    tuple(receipts),
                    now if previous is None else previous.observed_at,
                    now + QUALIFICATION_TTL_SECONDS if previous is None else previous.expires_at,
                ),
                authority.fingerprint,
                tuple(compositions),
                tuple(guide_readiness),
                profile.fingerprint(),
                assets.inventory_fingerprint,
            )
            # IMPORTANT: readiness is one observation bounded by the qualification TTL. A
            # re-observation of an issued qualification reuses its recorded fact, so a claim inside
            # the TTL compares equal instead of re-running the probe and possibly flapping.
            continuation = (
                previous.continuation
                if type(previous) is ManagedModeQualificationV3
                else self._continuation_probe()
            )
            result = ManagedModeQualificationV3(base, continuation)
            if self._now() >= result.expires_at:
                raise ProductionWorkbenchError("qualification_expired", 409)
            if previous is not None and (
                result.base
                != (previous.base if type(previous) is ManagedModeQualificationV3 else previous)
            ):
                raise ProductionWorkbenchError("qualification_changed", 409)
            if previous is None:
                self._remember(result, source)
                _LOGGER.info(
                    "H3 Context managed qualification issued: segments=%d source=%s detail=%s",
                    len(compositions),
                    "none" if source is None else source.source_blob,
                    admission,
                )
            return result
        except ProductionWorkbenchError:
            raise
        except Exception:
            raise ProductionWorkbenchError("qualification_observation_failed", 409) from None
        finally:
            self._lock.release()
