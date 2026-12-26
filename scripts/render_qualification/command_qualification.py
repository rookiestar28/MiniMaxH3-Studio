"""Private actual command-to-artifact development corpus; no capability publication."""

from __future__ import annotations

import copy
import json
import os
import time
from collections.abc import Callable
from typing import Any

from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest
from comfyui_h3_context.adapters.authoring_render_executor import (
    prepare_render_assets,
    run_prepared_render,
)
from comfyui_h3_context.adapters.authoring_render_leases import acquire_render_job_sources
from comfyui_h3_context.adapters.authoring_render_probe import (
    _METADATA_QUERY,
    measure_render_output,
)
from comfyui_h3_context.adapters.authoring_render_process import PinnedRenderExecutable
from comfyui_h3_context.adapters.authoring_render_source import (
    AuthoringRenderSourceClaim,
    PreparedAuthoringHistory,
    prepare_bound_render_plan,
)
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.adapters.authoring_source_binding import AuthoringSourceBindingReceipt
from comfyui_h3_context.core.authoring_render_jobs import (
    RenderJobLimits,
    request_for_render_plan,
    semantic_render_fingerprint,
)
from comfyui_h3_context.core.authoring_render_receipts import (
    make_render_receipt,
    verify_render_receipt,
)
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.composition_contract import (
    NLE_OPERATION_IDS,
    PublicAsset,
    PublicCompositionSnapshot,
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from comfyui_h3_context.core.render_planner import RENDER_PRIMITIVE_IDS
from comfyui_h3_context.core.timeline_history import (
    TIMELINE_TRANSACTION_SCHEMA,
    TimelineHistoryState,
    TimelineReceipt,
    apply_timeline_transaction,
    decode_timeline_transaction,
)
from scripts.render_qualification.cases import COMMAND_REPORT
from scripts.render_qualification.common import require
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import Control, corpus_snapshot
from scripts.render_qualification.settings import Settings

Row = tuple[str, PublicCompositionSnapshot, PublicCompositionSnapshot, TimelineReceipt]
ClipFactory = Callable[..., dict[str, Any]]


def snapshot(wire: Any) -> PublicCompositionSnapshot:
    wire = copy.deepcopy(wire)
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    return decode_public_snapshot(wire)


def transact(
    state: TimelineHistoryState, kind: str, payload: dict[str, Any], identifier: str
) -> tuple[TimelineHistoryState, TimelineReceipt]:
    current = state.snapshot
    command = {"kind": kind, "payload": payload}
    transaction = decode_timeline_transaction(
        {
            "schema": TIMELINE_TRANSACTION_SCHEMA,
            "request_id": identifier,
            "transaction_id": "tx-" + identifier,
            "workspace_handle": current.workspace_handle,
            "expected_workspace_revision": current.workspace_revision,
            "expected_timeline_revision": current.timeline_revision,
            "expected_timeline_fingerprint": current.timeline_fingerprint,
            "commands": [command],
        }
    )
    result, receipt = apply_timeline_transaction(state, transaction)
    require(receipt.snapshot == result.snapshot, f"receipt_snapshot_differs:{kind}")
    require(receipt.commands == (command,), f"receipt_commands_differ:{kind}")
    require(result.snapshot.assets == state.snapshot.assets, f"assets_changed:{kind}")
    return result, receipt


def _by_id(wire: Any, name: str) -> Any:
    return next(c for c in wire["clips"] if c["clip_id"] == name)


def _track(wire: Any, name: str) -> Any:
    return next(t for t in wire["tracks"] if t["track_id"] == name)


def command_rows(base: Any, clip: ClipFactory) -> list[Row]:
    """Use actual history transactions, with explicit command-specific postconditions."""
    rows: list[Row] = []

    def add(
        kind: str,
        payload: dict[str, Any],
        check: Callable[[Any, TimelineHistoryState], object],
        wire: Any = None,
        prepared: TimelineHistoryState | None = None,
    ) -> None:
        state = prepared or TimelineHistoryState.initialize(snapshot(wire or base))
        after, receipt = transact(state, kind, payload, "qual-" + kind)
        require(check(after.snapshot.to_wire(), after), f"postcondition_failed:{kind}")
        rows.append((kind, state.snapshot, after.snapshot, receipt))

    add(
        "create_track",
        {"track_id": "extra", "kind": "image_overlay", "order": 4},
        lambda w, s: _track(w, "extra")["order"] == 4,
    )
    empty = copy.deepcopy(base)
    empty["tracks"].append(
        {
            "track_id": "extra",
            "kind": "image_overlay",
            "order": 4,
            "enabled": True,
            "locked": False,
        }
    )
    add(
        "remove_track",
        {"track_id": "extra"},
        lambda w, s: not any(t["track_id"] == "extra" for t in w["tracks"]),
        empty,
    )
    add(
        "reorder_track",
        {"track_id": "image", "order": 3},
        lambda w, s: _track(w, "image")["order"] == 3,
    )
    add(
        "set_track_enabled",
        {"track_id": "image", "enabled": False},
        lambda w, s: not _track(w, "image")["enabled"],
    )
    add(
        "set_track_locked",
        {"track_id": "image", "locked": True},
        lambda w, s: _track(w, "image")["locked"],
    )
    insert = clip("added", "video_2", "overlay", start=16, duration=8)
    add("insert_asset_clip", {"clip": insert}, lambda w, s: _by_id(w, "added") == insert)
    title = copy.deepcopy(_by_id(base, "title"))
    title.update(clip_id="new-title", start_frame=16, duration_frames=8)
    add("insert_title_clip", {"clip": title}, lambda w, s: _by_id(w, "new-title") == title)
    add(
        "replace_clip_asset",
        {"clip_id": "main", "asset_id": "video_2", "source_start_frame": 0},
        lambda w, s: _by_id(w, "main")["asset_id"] == "video_2",
    )
    add(
        "remove_clip",
        {"clip_id": "image"},
        lambda w, s: not any(c["clip_id"] == "image" for c in w["clips"]),
    )
    add(
        "move_clip",
        {"clip_id": "main", "delta_frames": 0, "target_track_id": "overlay"},
        lambda w, s: _by_id(w, "main")["track_id"] == "overlay",
    )
    add(
        "move_group",
        {
            "clip_ids": ["image", "title"],
            "delta_frames": 2,
            "target_track_ids": ["image", "text"],
        },
        lambda w, s: (
            _by_id(w, "image")["start_frame"] == 6 and _by_id(w, "title")["start_frame"] == 6
        ),
    )
    add(
        "trim_clip",
        {"clip_id": "main", "edge": "end", "delta_frames": -2},
        lambda w, s: _by_id(w, "main")["duration_frames"] == 14,
    )
    split = {"clip_id": "main", "at_offset_frames": 8, "right_clip_id": "right"}
    add(
        "split_clip",
        dict(split),
        lambda w, s: (
            _by_id(w, "main")["duration_frames"] == 8
            and _by_id(w, "right")["source_start_frame"] == 4
        ),
    )
    split_state, _ = transact(
        TimelineHistoryState.initialize(snapshot(base)), "split_clip", dict(split), "setup-split"
    )
    add(
        "merge_clips",
        {"left_clip_id": "main", "right_clip_id": "right"},
        lambda w, s: (
            _by_id(w, "main")["duration_frames"] == 16
            and not any(c["clip_id"] == "right" for c in w["clips"])
        ),
        prepared=split_state,
    )
    new_image = clip("inserted", "image_1", "image", start=0, duration=2)
    add(
        "insert_range",
        {"clip": new_image, "scope_track_ids": ["image"]},
        lambda w, s: (
            _by_id(w, "image")["start_frame"] == 6 and _by_id(w, "inserted")["duration_frames"] == 2
        ),
    )
    replacement = clip("replacement", "image_1", "image", start=6, duration=2)
    add(
        "overwrite_range",
        {
            "clip": replacement,
            "start_frame": 6,
            "duration_frames": 2,
            "scope_track_ids": ["image"],
            "remainder_ids": {"image": "image-tail"},
        },
        lambda w, s: (
            _by_id(w, "image")["duration_frames"] == 2
            and _by_id(w, "image-tail")["start_frame"] == 8
        ),
    )
    add(
        "ripple_delete",
        {
            "start_frame": 6,
            "duration_frames": 2,
            "scope_track_ids": ["image"],
            "remainder_ids": {"image": "image-tail"},
        },
        lambda w, s: (
            _by_id(w, "image")["duration_frames"] == 2
            and _by_id(w, "image-tail")["start_frame"] == 6
        ),
    )
    add(
        "ripple_trim",
        {"clip_id": "image", "edge": "end", "delta_frames": -2, "scope_track_ids": ["image"]},
        lambda w, s: _by_id(w, "image")["duration_frames"] == 6,
    )
    add(
        "roll_edit",
        {"left_clip_id": "main", "right_clip_id": "right", "delta_frames": 2},
        lambda w, s: (
            _by_id(w, "main")["duration_frames"] == 10
            and _by_id(w, "right")["source_start_frame"] == 5
        ),
        prepared=split_state,
    )
    add(
        "slip_clip",
        {"clip_id": "main", "delta_frames": 2},
        lambda w, s: _by_id(w, "main")["source_start_frame"] == 1,
    )
    slide = copy.deepcopy(base)
    slide["clips"] = [c for c in slide["clips"] if c["clip_id"] != "image"]
    slide["clips"] += [
        clip("left", "image_1", "image", start=0, duration=4),
        clip("middle", "image_1", "image", start=4, duration=4),
        clip("right", "image_1", "image", start=8, duration=4),
    ]
    add(
        "slide_clip",
        {"clip_id": "middle", "left_clip_id": "left", "right_clip_id": "right", "delta_frames": 2},
        lambda w, s: (
            _by_id(w, "left")["duration_frames"] == 6
            and _by_id(w, "middle")["start_frame"] == 6
            and _by_id(w, "right")["duration_frames"] == 2
        ),
        slide,
    )
    add(
        "set_clip_enabled",
        {"clip_id": "image", "enabled": False},
        lambda w, s: not _by_id(w, "image")["enabled"],
    )
    transform = copy.deepcopy(_by_id(base, "image")["transform"])
    transform["position_x_bp"] = 2500
    add(
        "set_visual_transform",
        {"clip_id": "image", "transform": transform},
        lambda w, s: _by_id(w, "image")["transform"] == transform,
    )
    crop = {"left_bp": 2500, "top_bp": 0, "right_bp": 0, "bottom_bp": 0}
    add(
        "set_crop",
        {"clip_id": "image", "crop": crop},
        lambda w, s: _by_id(w, "image")["crop"] == crop,
    )
    add(
        "set_opacity_blend",
        {"clip_id": "image", "opacity_bp": 5000, "blend": "screen"},
        lambda w, s: (
            _by_id(w, "image")["opacity_bp"] == 5000 and _by_id(w, "image")["blend"] == "screen"
        ),
    )
    add(
        "set_text_content",
        {"clip_id": "title", "content": "B"},
        lambda w, s: _by_id(w, "title")["text"]["content"] == "B",
    )
    style = copy.deepcopy(_by_id(base, "title")["text"])
    del style["content"]
    style.update(
        weight=700,
        stroke={"rgba": [0, 255, 0, 128], "width_px": 2},
        shadow={"rgba": [0, 0, 255, 128], "offset_x_px": 0, "offset_y_px": 0},
        background_rgba=[255, 0, 0, 128],
        background_padding_px=3,
    )
    add(
        "set_text_style",
        {"clip_id": "title", "style": style},
        lambda w, s: (
            _by_id(w, "title")["text"]
            == {"content": _by_id(base, "title")["text"]["content"], **style}
        ),
    )
    add(
        "set_transition",
        {"clip_id": "image", "transition": {"kind": "cross_dissolve_v1", "duration_frames": 4}},
        lambda w, s: _by_id(w, "image")["transition"]["duration_frames"] == 4,
    )
    effect = {
        "kind": "color_adjust_v1",
        "brightness_permille": 250,
        "contrast_permille": 1000,
        "saturation_permille": 1000,
    }
    add(
        "set_effect",
        {"clip_id": "image", "effect": effect},
        lambda w, s: _by_id(w, "image")["effect"] == effect,
    )
    # The audible clip's own audio; the before state carries no member.
    audio = _clip_audio()
    add(
        "set_clip_audio",
        {"clip_id": "main", **audio},
        lambda w, s: "audio" not in _by_id(base, "main") and _by_id(w, "main")["audio"] == audio,
    )
    add("select_clips", {"clip_ids": ["image"]}, lambda w, s: s.selection == ("image",))
    moved, moved_receipt = transact(
        TimelineHistoryState.initialize(snapshot(base)),
        "move_clip",
        {"clip_id": "main", "delta_frames": 0, "target_track_id": "overlay"},
        "setup-move",
    )
    add(
        "undo",
        {"history_cursor": moved_receipt.history_cursor},
        lambda w, s: _by_id(w, "main")["track_id"] == "primary",
        prepared=moved,
    )
    undone, undo_receipt = transact(
        moved, "undo", {"history_cursor": moved_receipt.history_cursor}, "setup-undo"
    )
    add(
        "redo",
        {"history_cursor": undo_receipt.history_cursor},
        lambda w, s: _by_id(w, "main")["track_id"] == "overlay",
        prepared=undone,
    )
    selected, _ = transact(
        TimelineHistoryState.initialize(snapshot(base)),
        "select_clips",
        {"clip_ids": ["image"]},
        "setup-select",
    )
    add(
        "rebase_transaction",
        {
            "base_timeline_fingerprint": snapshot(base).timeline_fingerprint,
            "commands": [
                {
                    "kind": "set_opacity_blend",
                    "payload": {"clip_id": "image", "opacity_bp": 6000, "blend": "normal"},
                }
            ],
        },
        lambda w, s: _by_id(w, "image")["opacity_bp"] == 6000,
        prepared=selected,
    )
    require(tuple(row[0] for row in rows) == NLE_OPERATION_IDS, "operation_order_differs")
    return rows


def _clip_audio() -> dict[str, Any]:
    return {"gain_mb": -600, "muted": False, "fade_in_frames": 6, "fade_out_frames": 4}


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
) -> None:
    fonts = load_packaged_font_manifest()
    base = corpus_snapshot(settings)
    title = copy.deepcopy(base["clips"][3])
    title.update(clip_id="title", track_id="text", start_frame=4, duration_frames=8)
    title["text"].update(
        content="A",
        font_asset_id=fonts.fallback_order[0],
        size_px=16,
        weight=400,
        background_rgba=[0, 0, 0, 0],
    )
    base["assets"] = [source.asset.to_wire() for source in claims] + [
        PublicAsset(font_id, "font", None, None, None, "absent", "not_applicable", ()).to_wire()
        for font_id in fonts.fallback_order
    ]
    base["output"].update(width=64, height=64, duration_frames=24)
    base["tracks"] = [
        {"track_id": name, "kind": kind, "order": index, "enabled": True, "locked": False}
        for index, (name, kind) in enumerate(
            (
                ("primary", "primary_video"),
                ("overlay", "video_overlay"),
                ("image", "image_overlay"),
                ("text", "text_overlay"),
            )
        )
    ]
    base["clips"] = [
        clip("main", "video_1", "primary", duration=16),
        clip("image", "image_1", "image", start=4, duration=8),
        title,
    ]
    base["clips"][1]["transform"].update(scale_x_bp=20000, scale_y_bp=20000)
    rows = command_rows(base, clip)
    corpus_fp = canonical_fingerprint(
        {
            "schema": "development_command_corpus.v1",
            "rows": [
                canonical_fingerprint(
                    {
                        "kind": kind,
                        "before": before.public_fingerprint,
                        "after": after.public_fingerprint,
                        "receipt": receipt.to_wire(),
                    }
                )
                for kind, before, after, receipt in rows
            ],
        }
    )
    semantic_artifacts: dict[str, str] = {}
    extracted_shapes: dict[str, Any] = {}
    primitives: set[str] = set()
    report: list[dict[str, Any]] = []
    # One process may not outlive the image-source lifetime, so H3_QUAL_COMMANDS selects the
    # rows this process renders and H3_QUAL_PART names its partial report; the merge phase
    # reassembles them.
    selected = [name for name in os.environ.get("H3_QUAL_COMMANDS", "").split(",") if name]
    part = os.environ.get("H3_QUAL_PART")
    require(not selected or part, "partial_run_without_part")
    timeout_ms = RenderJobLimits().deadline_ms
    for index, (kind, before, after, history_receipt) in enumerate(rows):
        if selected and kind not in selected:
            continue
        outputs: list[dict[str, Any]] = []
        for phase, current in (("before", before), ("after", after)):
            # Each render keeps the product's own bound; the whole suite is not one job.
            control.deadline = time.monotonic() + timeout_ms / 1000
            history = PreparedAuthoringHistory(current, binding.generation, claims, fonts)
            bound = prepare_bound_render_plan(history, current, lambda: True)
            plan = bound.plan
            if kind == "set_clip_audio":
                # The plan carries the table only after the command.
                table = [row.to_wire() for row in plan.clip_audio]
                expected_table: list[dict[str, Any]] = (
                    []
                    if phase == "before"
                    else [
                        {
                            "clip_id": "main",
                            "start_frame": 0,
                            "duration_frames": 16,
                            "audio": _clip_audio(),
                        }
                    ]
                )
                require(table == expected_table, f"clip_audio_table_differs:{phase}")
            primitives.update(
                operation
                for chunk in plan.resolved_operations
                for frame in chunk.frames
                for layer in frame.layers
                for operation in layer.operation_ids
            )
            if plan.emits_audio_stream:
                primitives.add("PrimaryEmbeddedFollowVideoV1")
            semantic = semantic_render_fingerprint(plan)
            request = request_for_render_plan(
                plan,
                idempotency_key=f"qualification-{index:02d}-{phase}",
                timeout_ms=timeout_ms,
            )
            sources = acquire_render_job_sources(bound, deadline=control.deadline)
            stage = store.begin(
                "render-" + f"{index * 2 + (phase == 'after'):032x}", request.fingerprint
            )
            print(json.dumps({"command": kind, "phase": phase, "status": "encoding"}), flush=True)
            try:
                prepared = prepare_render_assets(
                    plan=plan, sources=sources, stage=stage, control=control
                )
                with render_process_session() as session:
                    run_prepared_render(
                        plan=plan,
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
                    # This digest identifies this executed development corpus, not a
                    # published capability.
                    currentness = sources.confirm_currentness()
                    render_receipt = make_render_receipt(
                        request=request,
                        plan=plan,
                        observed=observed,
                        renderer_artifact_fingerprint=encoder.fingerprint,
                        probe_artifact_fingerprint=probe.fingerprint,
                        qualification_fingerprint=corpus_fp,
                        publication_currentness=currentness,
                    )
                    independently_observed = measure_render_output(
                        path=stage.output_path,
                        probe=probe,
                        session=session,
                        control=control,
                        check_staging=stage.check_budget,
                    )
                    verify_render_receipt(
                        render_receipt,
                        request=request,
                        plan=plan,
                        observed=independently_observed,
                        renderer_artifact_fingerprint=encoder.fingerprint,
                        probe_artifact_fingerprint=probe.fingerprint,
                        qualification_fingerprint=corpus_fp,
                        publication_currentness=currentness,
                    )
                    shape_id = "audio" if observed.audio_streams else "silent"
                    if shape_id not in extracted_shapes:
                        raw = session.run(
                            probe,
                            ("-v", "error", *_METADATA_QUERY, "output.mp4"),
                            cwd=stage.output_path.parent,
                            control=control,
                        )
                        require(
                            raw.exit_code == 0
                            and raw.diagnostic_bytes == 0
                            and raw.active_processes == 0,
                            "metadata_probe_failed",
                        )
                        metadata = json.loads(raw.stdout)
                        require(
                            metadata["programs"] == [] and metadata["stream_groups"] == [],
                            "metadata_envelope_not_empty",
                        )
                        streams = metadata["streams"]
                        require(streams[0]["avg_frame_rate"] == "24/1", "video_rate_differs")
                        if shape_id == "audio":
                            require(
                                streams[1]["avg_frame_rate"] == streams[1]["r_frame_rate"] == "0/0",
                                "audio_rate_sentinel_differs",
                            )
                        extracted_shapes[shape_id] = {
                            "root_types": {
                                key: type(value).__name__ for key, value in metadata.items()
                            },
                            "stream_types": [
                                {key: type(value).__name__ for key, value in stream.items()}
                                for stream in streams
                            ],
                            "sentinels": [
                                {
                                    key: stream[key]
                                    for key in (
                                        "codec_type",
                                        "r_frame_rate",
                                        "avg_frame_rate",
                                        "time_base",
                                    )
                                }
                                for stream in streams
                            ],
                            "empty_envelopes": ["programs", "stream_groups"],
                            "output": observed.output_fingerprint,
                            "metadata_fingerprint": canonical_fingerprint(metadata),
                        }
                    require(session.active_processes == 0, "process_left_running")
                    if semantic in semantic_artifacts:
                        require(
                            semantic_artifacts[semantic] == observed.output_fingerprint,
                            f"semantic_drift:{kind}:{phase}",
                        )
                    semantic_artifacts[semantic] = observed.output_fingerprint
                    outputs.append(
                        {
                            "phase": phase,
                            "snapshot": current.public_fingerprint,
                            "semantic": semantic,
                            "artifact": observed.output_fingerprint,
                            "receipt": render_receipt.fingerprint,
                            "audio_streams": observed.audio_streams,
                        }
                    )
            finally:
                sources.release()
                store.discard(stage)
        if kind in {"create_track", "remove_track", "set_track_locked", "select_clips"}:
            require(outputs[0]["semantic"] == outputs[1]["semantic"], f"semantic_changed:{kind}")
            require(outputs[0]["artifact"] == outputs[1]["artifact"], f"artifact_changed:{kind}")
        report.append(
            {
                "command": kind,
                "history_receipt": canonical_fingerprint(history_receipt.to_wire()),
                "outputs": outputs,
                "status": "PASS",
            }
        )
        print(json.dumps(report[-1]), flush=True)
    require(
        len(report) == (len(selected) if selected else len(NLE_OPERATION_IDS)),
        "command_count_differs",
    )
    if not selected:
        require(primitives == set(RENDER_PRIMITIVE_IDS), "primitive_coverage_differs")
        require(set(extracted_shapes) == {"audio", "silent"}, "output_shapes_differ")
    name = f"command-qualification-report-part-{part}.json" if selected else COMMAND_REPORT
    (settings.evidence / name).write_text(
        json.dumps(
            {
                "corpus": corpus_fp,
                "rows": report,
                "primitives": sorted(primitives),
                "runtime_boundary": {
                    "schema": "h3.authoring.real_runtime_qualification.v1",
                    "record_type": "RealRuntimeQualificationV1",
                    "extractor": "independent_complete_artifact_metadata",
                    "shapes": extracted_shapes,
                },
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(
        json.dumps(
            {
                "commands": len(report),
                "part": part,
                "status": "PASS",
                "qualification": "development_only",
            }
        ),
        flush=True,
    )
