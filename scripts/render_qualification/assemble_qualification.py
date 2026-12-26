"""Assemble only executed, privacy-safe observations; never synthesize a missing PASS row."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict
from pathlib import Path
from typing import Any, Final

from comfyui_h3_context.adapters import authoring_renderer_qualification as qualification
from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest
from comfyui_h3_context.adapters.authoring_render_process import pin_render_executable
from comfyui_h3_context.core.authoring_render_jobs import RenderJobLimits
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.composition_contract import NLE_OPERATION_IDS, WIPE_KINDS
from comfyui_h3_context.core.render_planner import (
    RENDER_PRIMITIVE_IDS,
    RENDERER_QUALIFICATION_ROW_IDS,
    required_unqualified_renderer_profile,
)
from scripts.render_qualification.cases import (
    BUDGET_CASES,
    CANDIDATE_REPORT,
    COMMAND_REPORT,
    GENERATED_FPS,
    GENERATED_SECONDS,
    MAX_FRAMES,
    RASTER_CASES,
    RUNTIME_RECORD,
    SERVICE_ROW_CASES,
    SOURCE_CASES,
    SOURCE_FRAMES,
    TITLE_CASES,
    TITLE_SAMPLE_FRAMES,
)
from scripts.render_qualification.common import read_json, require
from scripts.render_qualification.platform_session import (
    implementation_fingerprints,
    render_process_session,
)
from scripts.render_qualification.render_support import Control
from scripts.render_qualification.settings import Settings

# One subject's share of the packaged loader's read bound, which holds eight.
_SUBJECT_SHARE_BYTES: Final = 65_536
_TABBED_LAYOUT: Final = "literal_lines_native_left_raster_aligned_surfaces_four_space_stops_v1"

_PRIMITIVE_CASES: Final = {
    "SelectSourceRangeV1": ("source", "vfr"),
    "CropV1": ("raster", "crop"),
    "Transform2DV1": ("raster", "rotation"),
    "ColorAdjustV1": ("raster", "brightness"),
    "OpacityV1": ("raster", "opacity"),
    "BlendV1": ("raster", "multiply"),
    "CrossDissolveV1": ("raster", "dissolve"),
    "DrawTextV1": ("raster", "title_bold_italic"),
    "TextDecorationV1": ("raster", "translucent"),
    "PrimaryEmbeddedFollowVideoV1": ("source", "owner_handoff"),
    "WipeV1": ("raster", "wipe_from_left_v1-0"),
}


def log_rows(path: Path) -> tuple[list[dict[str, Any]], str]:
    """The JSON lines of one phase log and the digest of the log's bytes."""
    body = path.read_bytes()
    encoding = "utf-16" if body[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig"
    rows = [json.loads(line) for line in body.decode(encoding).splitlines() if line.startswith("{")]
    return rows, "sha256:" + hashlib.sha256(body).hexdigest()


def observation(value: object) -> str:
    # Metrics keep their original native log representation; this is its identity, not a
    # claim that a JSON float is an interoperable core wire value.
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def check_report(report: dict[str, Any], implementation: dict[str, str]) -> None:
    """The loader's own shape check: every section has the size and key set admission requires."""
    qualification._report_identity(report, implementation)


def _runtime_facts(settings: Settings) -> dict[str, Any]:
    control = Control(30)
    runtime: dict[str, Any] = {}
    pins = {
        "renderer": (settings.ffmpeg, settings.ffmpeg_fingerprint),
        "probe": (settings.ffprobe, settings.ffprobe_fingerprint),
    }
    with render_process_session() as session:
        for role, (path, digest) in pins.items():
            with pin_render_executable(path, digest, control=control) as executable:
                version = session.run(
                    executable, ("-version",), cwd=settings.evidence, control=control
                )
                license_output = session.run(
                    executable, ("-L",), cwd=settings.evidence, control=control
                )
                require(
                    version.exit_code == license_output.exit_code == 0
                    and version.active_processes == license_output.active_processes == 0,
                    f"tool_query_failed:{role}",
                )
                version_text = version.stdout.decode("utf-8")
                license_text = license_output.stdout.decode("utf-8")
                require(
                    settings.build_marker in version_text
                    and settings.license_marker in license_text,
                    f"tool_identity_differs:{role}",
                )
                runtime[role] = {
                    "artifact": digest,
                    "version": version_text.splitlines()[0],
                    "build_fingerprint": "sha256:" + hashlib.sha256(version.stdout).hexdigest(),
                    "license_spdx": settings.license_spdx,
                    "license_fingerprint": (
                        "sha256:" + hashlib.sha256(license_output.stdout).hexdigest()
                    ),
                }
    return runtime


def main() -> int:
    settings = Settings.from_environment()
    evidence = settings.evidence
    implementation = implementation_fingerprints()
    subject = read_json(evidence / RUNTIME_RECORD)
    require(subject["implementation"] == implementation, "implementation_changed_during_corpus")
    commands = read_json(evidence / COMMAND_REPORT)
    require(
        tuple(row["command"] for row in commands["rows"]) == NLE_OPERATION_IDS
        and set(commands["primitives"]) == set(RENDER_PRIMITIVE_IDS)
        and all(row["status"] == "PASS" and len(row["outputs"]) == 2 for row in commands["rows"]),
        "command_corpus_not_passed",
    )
    raster, raster_log = log_rows(evidence / "compositor-primitives.log")
    raster_facts = {row["case"]: row for row in raster if "output" in row}
    require(
        set(raster_facts) == {row["case"] for row in raster if row.get("phase") == "PASS"}
        and len(raster_facts) == len(RASTER_CASES)
        and all(row["active"] == 0 for row in raster_facts.values()),
        "raster_corpus_not_passed",
    )
    wipes = read_json(evidence / "wipe-rasters/summary.json")
    require(
        wipes["status"] == "PIXEL_CORRECTNESS_PASS" and wipes["primitives"] == ["WipeV1"],
        "wipe_summary_not_passed",
    )
    wipe_facts = {
        row["case"]: dict(row, output="sha256:" + row["artifact_sha256"], active=0)
        for row in wipes["rows"]
    }
    expected_wipes = {f"{kind}-{rotation}" for kind in WIPE_KINDS for rotation in (0, 1)}
    require(
        set(wipe_facts) == expected_wipes and not set(wipe_facts) & set(raster_facts),
        "wipe_cases_differ",
    )
    require(
        all(
            row["active_processes"] == 0
            and all(check["wrong_coverage_pixels"] == 0 for check in row["checks"])
            for row in wipe_facts.values()
        ),
        "wipe_coverage_wrong",
    )
    raster_facts.update(wipe_facts)
    titles = read_json(evidence / "title-matrix/summary.json")
    require(
        len(titles) == len(TITLE_CASES)
        and all(
            row["status"] == "PASS" and row["frames"] == 12 and row["active_processes"] == 0
            for row in titles
        ),
        "title_matrix_not_passed",
    )
    title_facts = {
        row["case"]: dict(row, output=row["output_fingerprint"], active=row["active_processes"])
        for row in titles
    }
    require(not set(title_facts) & set(raster_facts), "title_cases_collide")
    raster_facts.update(title_facts)
    browser = read_json(evidence / "title-browser-report.json")
    sampled = len(TITLE_CASES) * len(TITLE_SAMPLE_FRAMES)
    require(
        browser["status"] == "PASS"
        and browser["nativeExit"] == 0
        and browser["cases"] == len(TITLE_CASES)
        and browser["frames"] == sampled,
        "browser_report_not_passed",
    )
    budget = read_json(evidence / "title-budget/summary.json")
    limits = RenderJobLimits()
    require(
        len(budget) == len(BUDGET_CASES)
        and all(
            row["status"] == "PASS"
            and row["source_stable"]
            and row["frames_observed"] == MAX_FRAMES
            and row["render_wall_seconds"] < limits.deadline_ms / 1000
            and row["render_child_cpu_seconds"] < limits.child_cpu_seconds
            and max(row["peak_committed_bytes"], row["peak_working_set_bytes"])
            <= limits.child_memory_bytes
            for row in budget
        ),
        "budget_not_passed",
    )
    alpha = read_json(evidence / "title-alpha/result.json")
    require(
        alpha[-1]["rgba"][0] >= 250
        and alpha[-1]["rgba"][3] in range(125, 130)
        and all(row["active"] == 0 for row in alpha),
        "alpha_not_passed",
    )
    loop = read_json(evidence / "title-loop/result.json")
    require(
        loop["status"] == "PASS"
        and loop["frames"] == 12
        and loop["first_middle_last_identical"]
        and loop["active_processes"] == 0,
        "loop_not_passed",
    )
    source, source_log = log_rows(evidence / "real-media.log")
    source_facts = {row["case"]: row for row in source if row.get("phase") == "PASS"}
    require(
        len(source_facts) == len(SOURCE_CASES)
        and all(
            row["active"] == 0 and len(row["colors"]) == SOURCE_FRAMES
            for row in source_facts.values()
        ),
        "source_corpus_not_passed",
    )
    generated, generated_log = log_rows(evidence / "generated-render.log")
    require(
        len(generated) == 1
        and generated[0]["status"] == "PASS"
        and generated[0]["owner_release_borrower_render"] == "PASS"
        and generated[0]["production_revocation"] == "source_replaced"
        and generated[0]["source_frames"] == GENERATED_SECONDS * GENERATED_FPS
        and generated[0]["active"] == 0,
        "generated_render_not_passed",
    )
    service = read_json(evidence / "native-service-bootstrap-report-integration-01.json")
    require(
        tuple(row["case"] for row in service["rows"]) == SERVICE_ROW_CASES
        and all(row["status"] == "PASS" for row in service["rows"])
        and service["rows"][-1]["frames"] == MAX_FRAMES
        and service["rows"][-1]["running"] == "succeeded",
        "native_service_not_passed",
    )
    runtime = _runtime_facts(settings)
    command_rows = {row["command"]: canonical_fingerprint(row) for row in commands["rows"]}
    primitive_rows = {
        key: observation((source_facts if group == "source" else raster_facts)[case])
        for key, (group, case) in _PRIMITIVE_CASES.items()
    }
    runtime_row = canonical_fingerprint(runtime)
    evidence_rows = {
        "renderer_identity": runtime_row,
        "renderer_version": runtime_row,
        "renderer_build": runtime_row,
        "renderer_artifact": runtime_row,
        "renderer_license": runtime_row,
        "source_profile": canonical_fingerprint(
            {"context_sources": source_log, "generated_source": generated_log}
        ),
        "source_color": source_log,
        "output_profile": canonical_fingerprint(commands["runtime_boundary"]),
        "semantic_commands": canonical_fingerprint(command_rows),
        "render_primitives": canonical_fingerprint(
            {
                "legacy": raster_log,
                "wipes": observation(wipes),
                "title_matrix": observation(titles),
                "title_browser": observation(browser),
            }
        ),
        "embedded_audio": source_log,
        "resource_limits": canonical_fingerprint(
            {
                "native_service": canonical_fingerprint(service),
                "decorated_complete_budget": observation(budget),
            }
        ),
    }
    require(set(evidence_rows) == set(RENDERER_QUALIFICATION_ROW_IDS), "qualification_rows_differ")
    report: dict[str, Any] = {
        "schema": "h3.authoring.native_renderer_qualification.v1",
        "renderer": settings.ffmpeg_fingerprint,
        "probe": settings.ffprobe_fingerprint,
        "profile": required_unqualified_renderer_profile().profile_fingerprint,
        "font_package": load_packaged_font_manifest().package_fingerprint,
        "implementation": implementation,
        "limits": asdict(limits),
        "commands": command_rows,
        "primitives": primitive_rows,
        "qualification_rows": evidence_rows,
        "runtime": runtime,
        "runtime_boundary": commands["runtime_boundary"],
        "source_rows": {
            key: {"artifact": row["output"], "observation": observation(row)}
            for key, row in source_facts.items()
        },
        "raster_rows": {
            key: {"artifact": row["output"], "observation": observation(row)}
            for key, row in raster_facts.items()
        },
        "native_service_rows": service["rows"],
        "title_rendering": {
            "schema": "h3.authoring.title_rendering_observation.v1",
            "layout": "literal_lf_bands_all_backgrounds_before_glyphs_v1",
            "decorated_alpha": "independent_coverage_explicit_premultiplied_unpremultiply_v1",
            "static_hold": "single_rgba_frame_before_temporal_operations_v1",
            "preview_final_geometry": {
                "cases": len(TITLE_CASES),
                "frames": sampled,
                "tolerance_pixels": 2,
                "observation": observation(browser),
            },
            "complete_decorated_budget": {
                "frames": MAX_FRAMES,
                "width": 1920,
                "height": 1080,
                "wall_milliseconds": round(budget[-1]["render_wall_seconds"] * 1000),
                "child_cpu_milliseconds": round(budget[-1]["render_child_cpu_seconds"] * 1000),
                "peak_committed_bytes": budget[-1]["peak_committed_bytes"],
                "peak_working_set_bytes": budget[-1]["peak_working_set_bytes"],
                "observation": observation(budget),
            },
            "capabilities": {"loop": observation(loop), "alpha": observation(alpha)},
        },
        "native_service_mode": "bootstrap_actual_executor_without_packaged_admission",
        "generated_source_rows": generated,
        "tabbed_text_layout": _TABBED_LAYOUT,
    }
    check_report(report, implementation)
    encoded = json.dumps(report, indent=2, ensure_ascii=True) + "\n"
    require(len(encoded.encode()) <= _SUBJECT_SHARE_BYTES, "report_exceeds_subject_share")
    (evidence / CANDIDATE_REPORT).write_text(encoded, encoding="utf-8", newline="\n")
    print(
        json.dumps(
            {
                "qualification_fingerprint": canonical_fingerprint(report),
                "commands": len(command_rows),
                "primitives": len(primitive_rows),
                "source_rows": len(source_facts),
                "raster_rows": len(raster_facts),
                "native_service_bootstrap_rows": len(service["rows"]),
                "bytes": len(encoded.encode()),
                "packaged_admission": "NOT_YET_TESTED",
                "item_acceptance": "PENDING",
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
