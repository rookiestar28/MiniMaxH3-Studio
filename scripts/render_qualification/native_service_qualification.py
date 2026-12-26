"""Explicit private native-service observations; bootstrap is not packaged admission proof."""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest
from comfyui_h3_context.adapters.authoring_native_renderer import NativeAuthoringRenderer
from comfyui_h3_context.adapters.authoring_render_probe import measure_render_output
from comfyui_h3_context.adapters.authoring_render_process import PinnedRenderExecutable
from comfyui_h3_context.adapters.authoring_render_service import (
    AuthoringRenderService,
    RenderExecutionIdentity,
    RenderServiceError,
)
from comfyui_h3_context.adapters.authoring_render_source import (
    AuthoringRenderSourceClaim,
    PreparedAuthoringHistory,
    prepare_bound_render_plan,
)
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.adapters.authoring_source_binding import AuthoringSourceBindingReceipt
from comfyui_h3_context.core.authoring_render_jobs import (
    RenderJobLimits,
    RenderJobPhase,
    request_for_render_plan,
)
from comfyui_h3_context.core.authoring_render_receipts import verify_render_receipt
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.composition_contract import (
    NLE_OPERATION_IDS,
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from comfyui_h3_context.core.render_planner import (
    RenderPlanV1,
    required_unqualified_renderer_profile,
)
from scripts.render_qualification.cases import COMMAND_REPORT, MAX_FRAMES
from scripts.render_qualification.common import read_json, require
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import Control, corpus_snapshot
from scripts.render_qualification.settings import Settings

ClipFactory = Callable[..., dict[str, Any]]
_PLAIN_CASES = ("audio", "silent", "overlay", "dual", "vfr")


def run(
    *,
    settings: Settings,
    claims: tuple[AuthoringRenderSourceClaim, ...],
    binding: AuthoringSourceBindingReceipt,
    encoder: PinnedRenderExecutable,
    probe: PinnedRenderExecutable,
    control: Control,
    store: RenderOutputStore,
    clip: ClipFactory,
    bootstrap: bool,
) -> None:
    corpus = read_json(settings.evidence / COMMAND_REPORT)
    require(
        len(corpus["rows"]) == len(NLE_OPERATION_IDS)
        and all(row["status"] == "PASS" for row in corpus["rows"]),
        "command_corpus_not_passed",
    )
    identity = RenderExecutionIdentity(
        renderer_fingerprint=encoder.fingerprint,
        probe_fingerprint=probe.fingerprint,
        qualification_fingerprint=canonical_fingerprint(
            {"executed_development_corpus": corpus["corpus"]}
        ),
        profile_fingerprint=required_unqualified_renderer_profile().profile_fingerprint,
    )

    class BootstrapRenderer(NativeAuthoringRenderer):
        def require_qualified(
            self, plan: RenderPlanV1, limits: RenderJobLimits
        ) -> RenderExecutionIdentity:
            require(
                plan.renderer_capability_profile_fingerprint == identity.profile_fingerprint,
                "bootstrap_profile_differs",
            )
            return identity

    # Bootstrap substitutes only local capability admission with the actually executed corpus
    # identity. Native staging, process pins, encoder, both probes, receipt/store/service are
    # real. The final run uses NativeAuthoringRenderer unchanged and must prove packaged
    # admission too.
    backend = (BootstrapRenderer if bootstrap else NativeAuthoringRenderer)(
        renderer_path=settings.ffmpeg, probe_path=settings.ffprobe
    )
    service = AuthoringRenderService(store, backend=backend)
    report: list[dict[str, Any]] = []
    timeout_ms = RenderJobLimits().deadline_ms

    def wait_for(state: Any, predicate: Callable[[Any], object], seconds: float = 120) -> Any:
        cutoff = time.monotonic() + seconds
        while time.monotonic() < cutoff:
            current = service.status(state.job_id, state.request_fingerprint)
            if predicate(current):
                return current
            time.sleep(0.01)
        raise RuntimeError("native_lifecycle_observation_timed_out")

    def quiet(state: Any) -> bool:
        return (
            not service._entries[state.job_id].busy
            and not backend._runtimes
            and store.staging_count == 0
        )

    def finished(row: Any) -> bool:
        return bool(row.terminal) and quiet(row)

    def child_live(row: Any) -> bool:
        require(not row.terminal, f"job_finished_before_observation:{row.phase}:{row.failure}")
        return any(
            runtime.session.active_processes > 0 for runtime in tuple(backend._runtimes.values())
        )

    def make_bound(case: str, *, large: bool = False, live: list[bool] | None = None) -> Any:
        wire = corpus_snapshot(settings)
        selected = (
            tuple(row for row in claims if row.asset.asset_id == "image_1")
            if large or case == "full_extent"
            else claims
        )
        wire["assets"] = [row.asset.to_wire() for row in selected]
        wire["output"].update(
            width=1920 if large else 64,
            height=1080 if large else 64,
            duration_frames=120 if large else 24,
        )
        wire["tracks"] = [
            {"track_id": name, "kind": kind, "order": i, "enabled": True, "locked": False}
            for i, (name, kind) in enumerate(
                (
                    ("primary", "primary_video"),
                    ("overlay", "video_overlay"),
                    ("image", "image_overlay"),
                )
            )
        ]
        wire["clips"] = [clip("main", "video_1", "primary")]
        if large:
            wire["clips"] = [clip("image", "image_1", "image", duration=120)]
        elif case == "full_extent":
            wire["output"]["duration_frames"] = MAX_FRAMES
            wire["clips"] = [clip("image", "image_1", "image", duration=MAX_FRAMES)]
        elif case == "silent":
            wire["clips"] = [clip("silent", "video_2", "primary")]
        elif case == "overlay":
            wire["clips"] = [clip("overlay", "video_1", "overlay")]
        elif case == "dual":
            wire["clips"].append(clip("overlay", "video_1", "overlay"))
        elif case == "vfr":
            wire["clips"] = [clip("main", "video_3", "primary", duration=20)]
        wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
        snapshot = decode_public_snapshot(wire)
        history = PreparedAuthoringHistory(
            snapshot, binding.generation, selected, load_packaged_font_manifest()
        )
        return prepare_bound_render_plan(
            history, snapshot, lambda: True if live is None else live[0]
        )

    def require_refused(request: Any, bound: Any, code: str) -> None:
        try:
            service.submit(request, bound)
        except RenderServiceError as error:
            require(error.code == code, f"refusal_code_differs:{error.code}")
        else:
            raise RuntimeError("admitted_a_job_that_had_to_be_refused")

    try:
        for case in _PLAIN_CASES:
            bound = make_bound(case)
            request = request_for_render_plan(
                bound.plan, idempotency_key="native-service-" + case, timeout_ms=timeout_ms
            )
            submitted = service.submit(request, bound)
            terminal = wait_for(submitted, finished)
            require(
                terminal.phase is RenderJobPhase.SUCCEEDED,
                f"service_render_failed:{case}:{terminal.failure}",
            )
            artifact = service.artifact(terminal.job_id, terminal.request_fingerprint)
            with render_process_session() as session:
                observed = measure_render_output(
                    path=artifact._path, probe=probe, session=session, control=control
                )
                receipt = artifact.receipt
                verify_render_receipt(
                    receipt,
                    request=request,
                    plan=bound.plan,
                    observed=observed,
                    renderer_artifact_fingerprint=encoder.fingerprint,
                    probe_artifact_fingerprint=probe.fingerprint,
                    qualification_fingerprint=receipt.qualification_fingerprint,
                    publication_currentness=bound.confirm_currentness(deadline=control.deadline),
                )
                require(session.active_processes == 0, f"process_left_running:{case}")
            require(
                service.submit(request, bound).job_id == submitted.job_id,
                f"resubmission_made_a_new_job:{case}",
            )
            report.append(
                {
                    "case": case,
                    "status": "PASS",
                    "artifact": observed.output_fingerprint,
                    "receipt": receipt.fingerprint,
                    "streams": observed.audio_streams,
                    "stages": 0,
                    "active": 0,
                }
            )
            print(json.dumps(report[-1]), flush=True)
        retained = store.retained_count
        bound = make_bound("cancel", large=True)
        request = request_for_render_plan(
            bound.plan, idempotency_key="native-service-cancel", timeout_ms=timeout_ms
        )
        submitted = service.submit(request, bound)
        wait_for(submitted, child_live)
        started = time.monotonic()
        cancelled = service.cancel(submitted.job_id, submitted.request_fingerprint)
        require(cancelled.phase is RenderJobPhase.CANCELLED, "cancel_not_immediate")
        wait_for(submitted, quiet, seconds=5)
        require(store.retained_count == retained, "cancelled_output_retained")
        try:
            service.artifact(submitted.job_id, submitted.request_fingerprint)
        except RenderServiceError as error:
            require(error.code == "output_unavailable", f"refusal_code_differs:{error.code}")
        else:
            raise RuntimeError("cancelled_artifact_became_addressable")
        report.append(
            {
                "case": "active_child_cancel",
                "status": "PASS",
                "cleanup_ms": round((time.monotonic() - started) * 1000),
                "active": 0,
                "stages": 0,
                "retained_unchanged": True,
            }
        )
        print(json.dumps(report[-1]), flush=True)
        request = replace(request, idempotency_key="native-service-deadline", timeout_ms=500)
        try:
            submitted = service.submit(request, bound)
        except RenderServiceError as error:
            require(error.code == "deadline", f"refusal_code_differs:{error.code}")
            phase = "admission"
        else:
            terminal = wait_for(submitted, finished)
            require(
                terminal.phase is RenderJobPhase.FAILED and terminal.failure.value == "deadline",
                "deadline_not_enforced",
            )
            phase = "job"
        require(store.retained_count == retained, "expired_output_retained")
        report.append(
            {
                "case": "deadline",
                "phase": phase,
                "status": "PASS",
                "active": 0,
                "stages": 0,
                "retained_unchanged": True,
            }
        )
        print(json.dumps(report[-1]), flush=True)
        workspace_live = [True]
        bound = make_bound("full_extent", live=workspace_live)
        request = request_for_render_plan(
            bound.plan, idempotency_key="native-service-full-extent", timeout_ms=timeout_ms
        )
        submitted = service.submit(request, bound)
        wait_for(submitted, child_live)
        queued = service.submit(
            replace(request, idempotency_key="native-service-queued-release"), bound
        )
        workspace_live[0] = False
        binding.release()
        queued_terminal = wait_for(queued, lambda row: row.terminal)
        require(
            queued_terminal.phase is RenderJobPhase.FAILED
            and queued_terminal.failure.value == "workspace_released",
            "queued_job_survived_release",
        )
        require_refused(
            replace(request, idempotency_key="native-service-after-release"),
            bound,
            "workspace_released",
        )
        terminal = wait_for(submitted, finished)
        require(
            terminal.phase is RenderJobPhase.SUCCEEDED,
            f"running_job_failed:{terminal.phase}:{terminal.failure}",
        )
        artifact = service.artifact(terminal.job_id, terminal.request_fingerprint)
        with render_process_session() as session:
            observed = measure_render_output(
                path=artifact._path, probe=probe, session=session, control=control
            )
            require(
                observed.frame_count == MAX_FRAMES
                and observed.audio_streams == 0
                and session.active_processes == 0,
                "full_extent_output_differs",
            )
            receipt = artifact.receipt
            verify_render_receipt(
                receipt,
                request=request,
                plan=bound.plan,
                observed=observed,
                renderer_artifact_fingerprint=encoder.fingerprint,
                probe_artifact_fingerprint=probe.fingerprint,
                qualification_fingerprint=receipt.qualification_fingerprint,
                publication_currentness=bound.plan.source_currentness_claim,
            )
        report.append(
            {
                "case": "full_extent_workspace_release",
                "status": "PASS",
                "frames": MAX_FRAMES,
                "artifact": observed.output_fingerprint,
                "receipt": receipt.fingerprint,
                "queued": "workspace_released",
                "new_admission": "workspace_released",
                "running": "succeeded",
                "active": 0,
                "stages": 0,
            }
        )
        print(json.dumps(report[-1]), flush=True)
        mode = "bootstrap" if bootstrap else "qualified"
        (settings.evidence / f"native-service-{mode}-report-integration-01.json").write_text(
            json.dumps({"mode": mode, "rows": report}, indent=2), encoding="utf-8"
        )
    finally:
        service.close()
        require(
            not backend._runtimes and not store._stages and not store._artifacts,
            "service_left_state",
        )
    print(
        json.dumps(
            {
                "native_service": "PASS",
                "bootstrap_only": bootstrap,
                "rows": len(report),
                "retained_after_close": 0,
            }
        ),
        flush=True,
    )
