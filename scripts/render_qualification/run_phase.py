"""Execute one explicitly selected, immutable native renderer qualification phase."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Final

_TREE = Path(__file__).resolve().parents[2]
if str(_TREE) not in sys.path:
    sys.path.insert(0, str(_TREE))

from comfyui_h3_context.core.media_host_class import HostClass  # noqa: E402
from scripts.render_qualification import settings as run_settings  # noqa: E402
from scripts.render_qualification.cases import (  # noqa: E402
    CANDIDATE_REPORT,
    COMMAND_PARTS,
    COMMAND_REPORT,
    LONG_RUN_REPORT,
    PHASES,
    RASTER_PARTS,
    RUNTIME_RECORD,
)
from scripts.render_qualification.common import (  # noqa: E402
    PACKAGE,
    ROOT,
    apparatus_files,
    read_json,
    redact,
    require,
    safe_path,
    sha256_file,
    write_json,
)
from scripts.render_qualification.evidence import require_passed  # noqa: E402
from scripts.render_qualification.install import installed_files  # noqa: E402
from scripts.render_qualification.platform_session import (  # noqa: E402
    implementation_fingerprints,
    running_class,
)

PHASE_SCHEMA: Final = "h3.authoring.renderer_qualification_phase.v1"
# The phases that run against the installed contract instead of the frozen one.
PACKAGED_PHASES: Final = ("qualified", "generated-qualified")
_SCRIPT_PHASES: Final = {
    "title-matrix": ("title_matrix.py", "summary.json"),
    "title-budget": ("title_budget.py", "summary.json"),
    "title-alpha": ("alpha_capability.py", "result.json"),
    "title-loop": ("loop_capability.py", "result.json"),
}


def configuration(phase: str, evidence: Path) -> tuple[list[str], str, list[str], dict[str, str]]:
    """The child's arguments, its log stem, the reports it must produce and its own variables."""
    extra: dict[str, str] = {}
    if phase == "runtime":
        return ["record_runtime.py"], "record-runtime", [RUNTIME_RECORD], extra
    if phase == "sources":
        return ["real_media_compositor.py"], "real-media", [], extra
    if phase.startswith("commands"):
        number = int(phase[-1])
        extra.update(
            H3_QUAL_PART=str(number),
            H3_QUAL_COMMANDS=",".join(COMMAND_PARTS[number - 1].split()),
        )
        return (
            ["real_media_compositor.py", "--commands"],
            f"command-qualification-part-{number}",
            [f"command-qualification-report-part-{number}.json"],
            extra,
        )
    if phase == "wipes":
        return ["wipe_rasters.py"], "wipe-rasters", ["wipe-rasters/summary.json"], extra
    if phase == "merge":
        return ["merge_command_parts.py"], "command-qualification-merge", [COMMAND_REPORT], extra
    if phase.startswith("raster"):
        number = int(phase[-1])
        store = str(evidence / f"raster-store-{number}")
        return (
            ["compositor_primitives.py", store, *RASTER_PARTS[number - 1].split()],
            f"compositor-primitives-part-{number}",
            ["compositor-primitives.log"] if number == len(RASTER_PARTS) else [],
            extra,
        )
    if phase in _SCRIPT_PHASES:
        script, output = _SCRIPT_PHASES[phase]
        return [script, str(evidence / phase)], phase, [f"{phase}/{output}"], extra
    if phase == "title-browser":
        return ["title_browser.py"], phase, ["title-browser-report.json"], extra
    if phase in {"generated", "generated-qualified"}:
        qualified = phase.endswith("qualified")
        return (
            ["generated_render_qualification.py", *(["--service-qualified"] if qualified else [])],
            "generated-service-qualified" if qualified else "generated-render",
            [],
            extra,
        )
    if phase == "long-run":
        return ["long_run.py"], phase, [LONG_RUN_REPORT], extra
    if phase in {"bootstrap", "qualified"}:
        return (
            ["real_media_compositor.py", f"--service-{phase}"],
            f"native-service-{phase}",
            [f"native-service-{phase}-report-integration-01.json"],
            extra,
        )
    return ["assemble_qualification.py"], "qualification-assembly", [CANDIDATE_REPORT], extra


def verify_frozen_inputs(
    frozen: Mapping[str, Any], settings: run_settings.Settings, phase: str
) -> None:
    # CRITICAL: only a packaged phase may see an installed tree, and there only the two receipted
    # files at exactly the installed digests. Widening this lets a changed subject pass as frozen.
    installed = installed_files(settings.evidence) if phase in PACKAGED_PHASES else {}
    for row in frozen["subject_catalogue"]:
        expected = installed.get(row["path"], row["sha256"])
        require(sha256_file(ROOT / row["path"]) == expected, "public_corpus_input_changed")
    # A newly installed contract has no catalogue row of its own.
    for name, digest in installed.items():
        require(
            (ROOT / name).is_file() and sha256_file(ROOT / name) == digest,
            "installed_file_changed",
        )
    for row in frozen["external_type_inputs"]:
        require(
            sha256_file(settings.comfyui_root / row["path"]) == row["sha256"],
            "external_type_input_changed",
        )


def verify_prepared(
    frozen: Mapping[str, Any], settings: run_settings.Settings, host: HostClass
) -> None:
    """The evidence was prepared for this host, these tools, these inputs and this package."""
    evidence = settings.evidence
    require(frozen["host_class"] == host.value, "frozen_inputs_other_host")
    require(frozen["media"] == settings.media_claim(), "media_identity_changed")
    catalogue = {row["path"] for row in frozen["subject_catalogue"]}
    for path in (
        settings.corpus,
        settings.planner_helpers,
        settings.lease_helpers,
        settings.import_helpers,
    ):
        require(
            path.is_relative_to(ROOT) and path.relative_to(ROOT).as_posix() in catalogue,
            "corpus_input_not_frozen",
        )
    identity = read_json(evidence / "apparatus-identity.json")
    require(
        identity["frozen_inputs_sha256"] == sha256_file(evidence / "frozen-inputs.json"),
        "frozen_inputs_changed",
    )
    require(
        {row["file"] for row in identity["files"]} == {path.name for path in apparatus_files()},
        "apparatus_changed",
    )
    for row in identity["files"]:
        require(sha256_file(PACKAGE / row["file"]) == row["preparedSha256"], "apparatus_changed")
    for tool, expected in (
        (settings.ffmpeg, settings.ffmpeg_sha256),
        (settings.ffprobe, settings.ffprobe_sha256),
    ):
        require(tool.is_file() and sha256_file(tool) == expected, "media_identity_changed")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=PHASES)
    run_settings.add_arguments(parser)
    arguments = parser.parse_args(argv)
    phase: str = arguments.phase
    settings = run_settings.from_arguments(arguments)
    host = running_class()
    require(
        settings.venv.resolve().is_relative_to(ROOT)
        and Path(sys.prefix).resolve() == settings.venv.resolve(),
        "project_python_required",
    )
    require(phase != "title-browser" or settings.e2e_port is not None, "e2e_port_required")
    evidence = settings.evidence
    safe_path(evidence)
    frozen = read_json(evidence / "frozen-inputs.json")
    verify_frozen_inputs(frozen, settings, phase)
    verify_prepared(frozen, settings, host)
    args, stem, outputs, extras = configuration(phase, evidence)
    reserved = [
        evidence / name
        for name in (
            f"{stem}.log",
            f"{stem}.stderr.log",
            f"{phase}.receipt.json",
            f"{phase}.started.json",
            *outputs,
        )
    ]
    for path in reserved:
        safe_path(path)
        require(not path.exists(), "phase_evidence_already_exists")
    for prior in PHASES[: PHASES.index(phase)]:
        require_passed(read_json(evidence / f"{prior}.receipt.json"), evidence)
    before = implementation_fingerprints()
    if phase != "runtime":
        baseline = read_json(evidence / RUNTIME_RECORD)["implementation"]
        require(before == baseline, "implementation_changed_before_phase")
    scratch = evidence / f"temp-{phase}"
    safe_path(scratch)
    require(not scratch.exists(), "phase_temp_exists")
    scratch.mkdir()
    if phase.startswith("raster"):
        store = Path(args[1])
        safe_path(store)
        require(not store.exists(), "raster_store_exists")
        store.mkdir()
    environment = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith(run_settings.PREFIX)
    }
    environment.update(settings.to_environment())
    environment.update(extras)
    environment.update(
        PYTHONPATH=str(ROOT),
        PYTHONIOENCODING="utf-8",
        PYTHONDONTWRITEBYTECODE="1",
        TEMP=str(scratch),
        TMP=str(scratch),
        TMPDIR=str(scratch),
        H3_CONTEXT_AUTHORIZED_FFMPEG_PATH=str(settings.ffmpeg),
        H3_CONTEXT_AUTHORIZED_FFPROBE_PATH=str(settings.ffprobe),
    )
    command = [
        sys.executable,
        "-B",
        str(PACKAGE / "observe_imports.py"),
        str(PACKAGE / args[0]),
        *args[1:],
    ]
    roots = settings.redaction_roots()
    receipt: dict[str, Any] = {
        "schema": PHASE_SCHEMA,
        "phase": phase,
        "hostClass": host.value,
        "status": "FAIL",
        "nativeExit": None,
        "inputsStable": False,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "command": json.loads(redact(json.dumps(command).encode("utf-8"), roots)),
        "cwd": "<repository>",
        "environment": {
            "PYTHONPATH": "<repository>",
            "TEMP": f"<evidence>/temp-{phase}",
            "TMP": f"<evidence>/temp-{phase}",
            **extras,
        },
        "runnerSha256": sha256_file(Path(__file__)),
        "apparatusManifestSha256": sha256_file(evidence / "apparatus-identity.json"),
        "implementationBefore": before,
    }
    write_json(evidence / f"{phase}.started.json", receipt)
    started = time.monotonic()
    try:
        result = subprocess.run(
            command,
            cwd=ROOT,
            env=environment,
            shell=False,
            stdin=subprocess.DEVNULL,
            capture_output=True,
        )
        receipt["nativeExit"] = result.returncode
        for suffix, body in ((".log", result.stdout), (".stderr.log", result.stderr)):
            with (evidence / f"{stem}{suffix}").open("xb") as stream:
                stream.write(redact(body, roots))
        verify_frozen_inputs(frozen, settings, phase)
        after = implementation_fingerprints()
        receipt["implementationAfter"] = after
        receipt["inputsStable"] = before == after
        require(receipt["inputsStable"], "implementation_changed_during_phase")
        require(result.returncode == 0, "phase_nonzero_exit")
        if phase == "runtime":
            require(
                read_json(evidence / RUNTIME_RECORD)["implementation"] == before,
                "runtime_subject_mismatch",
            )
        if phase == f"raster{len(RASTER_PARTS)}":
            with (evidence / "compositor-primitives.log").open("xb") as stream:
                for number in range(1, len(RASTER_PARTS) + 1):
                    part = evidence / f"compositor-primitives-part-{number}.log"
                    stream.write(part.read_bytes())
        require(all((evidence / name).is_file() for name in outputs), "phase_output_missing")
        receipt["outputs"] = {
            name: sha256_file(evidence / name)
            for name in (f"{stem}.log", f"{stem}.stderr.log", *outputs)
        }
        receipt["status"] = "PASS"
    except Exception as exc:
        # The class name only: never retain exception text or private traceback state.
        receipt["failureClass"] = type(exc).__name__
    finally:
        try:
            verify_frozen_inputs(frozen, settings, phase)
            receipt["implementationAfter"] = implementation_fingerprints()
            receipt["inputsStable"] = receipt["implementationAfter"] == before
        except Exception:
            receipt["inputsStable"] = False
        if not receipt["inputsStable"]:
            receipt["status"] = "FAIL"
        receipt["elapsedSeconds"] = round(time.monotonic() - started, 3)
        receipt["finishedAt"] = datetime.now(timezone.utc).isoformat()
        write_json(evidence / f"{phase}.receipt.json", receipt)
        print(
            json.dumps(
                {
                    "phase": phase,
                    "status": receipt["status"],
                    "nativeExit": receipt["nativeExit"],
                    "inputsStable": receipt["inputsStable"],
                    "receipt": f"{phase}.receipt.json",
                }
            )
        )
    return 0 if receipt["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
