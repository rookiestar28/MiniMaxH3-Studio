"""Real generated artifact import, render, borrower lifetime and production revocation."""

from __future__ import annotations

import json
import subprocess
import sys
import time
from collections.abc import Sequence
from typing import Any

from comfyui_h3_context.adapters.authoring_render_executor import (
    prepare_render_assets,
    run_prepared_render,
)
from comfyui_h3_context.adapters.authoring_render_leases import (
    RenderSourceLeaseError,
    acquire_render_job_sources,
)
from comfyui_h3_context.adapters.authoring_render_probe import measure_render_output
from comfyui_h3_context.adapters.authoring_render_source import prepare_bound_render_plan
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.adapters.av_reconstruction_media import QualifiedAVMediaAdapter
from comfyui_h3_context.core.authoring_render_jobs import RenderJobLimits
from comfyui_h3_context.core.composition_contract import (
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from scripts.render_qualification.cases import GENERATED_FPS, GENERATED_SECONDS
from scripts.render_qualification.common import require, work_directory
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import (
    Control,
    corpus_snapshot,
    load_helper,
    pinned_tools,
)
from scripts.render_qualification.settings import Settings


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    settings = Settings.from_environment()
    helpers = load_helper(settings.import_helpers)
    qualified = "--service-qualified" in arguments
    target = work_directory(settings.evidence, "generated-qualified" if qualified else "generated")
    require(not target.exists(), "work_directory_exists")
    target.mkdir(parents=True)
    ffmpeg, ffprobe = settings.ffmpeg, settings.ffprobe
    encoded = target / "synthetic.mp4"
    source_frames = GENERATED_SECONDS * GENERATED_FPS
    # fmt: off
    encode = [
        str(ffmpeg), "-v", "error", "-nostdin", "-f", "lavfi", "-i",
        f"color=c=red:size=512x512:rate={GENERATED_FPS}:duration={GENERATED_SECONDS}",
        "-c:v", "libx264", "-bf", "0",
        "-vf", "scale=out_color_matrix=bt709:in_range=tv:out_range=tv,setsar=1,"
        "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
        "-pix_fmt", "yuv420p", "-color_range", "tv", "-colorspace", "bt709",
        "-color_primaries", "bt709", "-color_trc", "bt709", str(encoded),
    ]
    # fmt: on
    subprocess.run(
        encode, check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=30
    )
    body = encoded.read_bytes()
    production, projection, authoring, before, history, _ = helpers._registries_with_ready_output(
        target, artifact_bodies=(body,), frame_count=source_frames, width=512, height=512
    )
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=target / "import-scratch",
        clock_ms=lambda: 1,
    )
    control = Control()
    request = helpers._import_request(projection, before, history)
    response = authoring.import_production_outputs(
        request,
        production_registry=production,
        media_adapter=adapter,
        deadline=control.deadline,
    )
    asset_id = response.receipt.rows[0].asset_id
    source = next(
        iter(authoring._entries[request.authoring_workspace_handle].imported_outputs.values())
    ).source
    # An empty history has no render snapshot until its first real placement. Drive the same
    # public transaction the production-import regression uses before requesting the render
    # plan; a bin-only state must not be given a synthetic extent.
    authoring_state = response.history_projection["authoring"]
    primary = next(row for row in authoring_state["tracks"] if row["kind"] == "primary_video")
    inserted = authoring.dispatch(
        {
            "schema": helpers.AUTHORING_ACTION_SCHEMA,
            "request_id": "qualification.first.generated.insert",
            "action": "apply_timeline_transaction",
            "payload": helpers._insert_asset_transaction(
                authoring_state=authoring_state,
                asset_id=asset_id,
                track_id=primary["track_id"],
                request_id="qualification.first.generated.insert",
                duration_frames=24,
            ),
        }
    )
    require(inserted.status == 200 and inserted.body is not None, "placement_refused")
    require(
        inserted.body["render_snapshot"]["output"]["duration_frames"] == 24,
        "placement_extent_differs",
    )
    original = authoring.prepare_render_plan(request.authoring_workspace_handle)
    wire: Any = original._history.snapshot.to_wire()
    wire["output"].update(width=64, height=64, duration_frames=24)
    wire["tracks"] = [
        {
            "track_id": "primary",
            "kind": "primary_video",
            "order": 0,
            "enabled": True,
            "locked": False,
        }
    ]
    template = corpus_snapshot(settings)["clips"][0]
    template.update(
        clip_id="generated",
        asset_id=asset_id,
        track_id="primary",
        start_frame=0,
        duration_frames=24,
        source_start_frame=0,
    )
    wire["clips"] = [template]
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    snapshot = decode_public_snapshot(wire)
    bound = prepare_bound_render_plan(original._history, snapshot, source.current)
    require(
        any(row.origin == "generated" for row in bound.plan.source_bindings),
        "generated_binding_absent",
    )
    sources = acquire_render_job_sources(bound, deadline=control.deadline)
    (target / "renders").mkdir()
    store = RenderOutputStore(target / "renders")
    if qualified:
        _render_through_service(settings, store, bound)
        store = RenderOutputStore(target / "renders")
    stage = store.begin("render-" + "e" * 32, "sha256:" + "d" * 64)
    try:
        authoring.dispatch(
            helpers._authoring_action(
                "authoring.release.generated",
                "release_workspace",
                workspace_handle=request.authoring_workspace_handle,
            )
        )
        require(not source.current() and not source.lease.released, "borrowed_source_released")
        require(sources.read_source(asset_id) == body, "borrowed_source_changed")
        with pinned_tools(settings, control) as (encoder, probe):
            prepared = prepare_render_assets(
                plan=bound.plan, sources=sources, stage=stage, control=control
            )
            with render_process_session() as session:
                run_prepared_render(
                    plan=bound.plan,
                    prepared=prepared,
                    renderer=encoder,
                    session=session,
                    control=control,
                )
                observed = measure_render_output(
                    path=stage.output_path,
                    probe=probe,
                    session=session,
                    control=control,
                    check_staging=stage.check_budget,
                )
                # fmt: off
                average = (
                    "-v", "error", "-i", "output.mp4", "-frames:v", "1", "-vf", "scale=1:1",
                    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
                )
                # fmt: on
                pixels = session.run(
                    encoder, average, cwd=stage.output_path.parent, control=control
                )
                require(
                    pixels.exit_code == 0
                    and pixels.diagnostic_bytes == 0
                    and len(pixels.stdout) == 3,
                    "pixel_readback_failed",
                )
                r, g, b = pixels.stdout
                require(r > 230 and g < 20 and b < 20, f"pixel_differs:{r}:{g}:{b}")
                require(session.active_processes == 0, "process_left_running")
        production.dispatch(
            {
                "schema": helpers.PRODUCTION_ACTION_SCHEMA,
                "request_id": "production.revoke.generated",
                "action": "release_workspace",
                "payload": {
                    "workspace_handle": projection.workspace_handle,
                    "expected_workspace_revision": projection.workspace_revision,
                    "expected_workspace_fingerprint": projection.workspace_fingerprint,
                },
            }
        )
        try:
            sources.read_source(asset_id)
        except RenderSourceLeaseError as error:
            require(error.code == "source_replaced", "revocation_code_differs")
        else:
            raise RuntimeError("revoked_source_still_readable")
        print(
            json.dumps(
                {
                    "status": "PASS",
                    "artifact": observed.output_fingerprint,
                    "pixel": [r, g, b],
                    "source_frames": source_frames,
                    "owner_release_borrower_render": "PASS",
                    "production_revocation": "source_replaced",
                    "active": 0,
                }
            ),
            flush=True,
        )
    finally:
        sources.release()
        store.discard(stage)
        store.close()
        require(source.lease.released, "source_lease_not_released")
    return 0


def _render_through_service(settings: Settings, store: RenderOutputStore, bound: Any) -> None:
    """The packaged admission path: the product renderer and service, unchanged."""
    from comfyui_h3_context.adapters.authoring_native_renderer import NativeAuthoringRenderer
    from comfyui_h3_context.adapters.authoring_render_service import AuthoringRenderService
    from comfyui_h3_context.adapters.authoring_renderer_qualification import (
        load_renderer_qualification,
    )
    from comfyui_h3_context.core.authoring_render_jobs import (
        RenderJobPhase,
        request_for_render_plan,
    )

    identity = load_renderer_qualification()
    backend = NativeAuthoringRenderer(renderer_path=settings.ffmpeg, probe_path=settings.ffprobe)
    service = AuthoringRenderService(store, backend=backend)
    try:
        render_request = request_for_render_plan(
            bound.plan,
            idempotency_key="generated-qualified",
            timeout_ms=RenderJobLimits().deadline_ms,
        )
        state = service.submit(render_request, bound)
        end = time.monotonic() + 180
        while not state.terminal and time.monotonic() < end:
            time.sleep(0.01)
            state = service.status(state.job_id, state.request_fingerprint)
        require(state.phase is RenderJobPhase.SUCCEEDED, f"service_render_failed:{state.failure}")
        artifact = service.artifact(state.job_id, state.request_fingerprint)
        require(
            artifact.receipt.qualification_fingerprint == identity.qualification_fingerprint,
            "qualification_identity_differs",
        )
        print(
            json.dumps(
                {
                    "generated_native_service": "PASS",
                    "qualification": identity.qualification_fingerprint,
                    "artifact": artifact.receipt.fingerprint,
                }
            ),
            flush=True,
        )
    finally:
        service.close()
    require(
        not backend._runtimes and not store._stages and not store._artifacts,
        "service_left_state",
    )


if __name__ == "__main__":
    raise SystemExit(main())
