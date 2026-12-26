"""Reproduce the accepted Windows rows before any Linux row is issued.

Reads one complete Windows run of this apparatus and the accepted run's merged command report,
compares both with the packaged contract, and writes the receipt that Linux issuance requires.

The contract keeps only a digest of each command row, and a row holds render receipt digests that
differ on every run. The accepted run's own report is therefore needed: its rows must hash to the
packaged digests, and the rows are then compared field by field without the receipts.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Final

_TREE = Path(__file__).resolve().parents[2]
if str(_TREE) not in sys.path:
    sys.path.insert(0, str(_TREE))

from comfyui_h3_context.adapters import (  # noqa: E402
    authoring_renderer_qualification as qualification,
)
from comfyui_h3_context.core.canonical import canonical_fingerprint  # noqa: E402
from comfyui_h3_context.core.media_host_class import HostClass  # noqa: E402
from scripts.render_qualification.cases import COMMAND_REPORT  # noqa: E402
from scripts.render_qualification.common import (  # noqa: E402
    apparatus_sha256,
    read_json,
    require,
    safe_path,
    write_json,
)
from scripts.render_qualification.evidence import read_report  # noqa: E402

COMPARISON_SCHEMA: Final = "h3.authoring.renderer_qualification_comparison.v1"
_VERSION_2: Final = "authoring_renderer_qualification_v2.json"
NOT_COMPARED: Final = {
    "implementation": "names the tree that ran, which may be later than the accepted one",
    "commands[].outputs[].receipt": "binds a random per-process source currentness token",
    "native_service_rows[].receipt": "binds a random per-process source currentness token",
    "native_service_rows[].cleanup_ms": "wall-clock timing",
    "native_service_rows[].phase": "which side of admission a short deadline lands on",
    "title_rendering.complete_decorated_budget timings": "timing and memory measurements",
    "title_rendering.preview_final_geometry.observation": "digest of a browser run's own record",
    "runtime_boundary.record_type": "renamed by this apparatus",
    "qualification_rows.source_profile": "digest of raw log bytes; see source_rows",
    "qualification_rows.source_color": "digest of raw log bytes; see source_rows",
    "qualification_rows.embedded_audio": "digest of raw log bytes; see source_rows",
    "qualification_rows.semantic_commands": "covers the command receipts; see commands",
    "qualification_rows.render_primitives": "covers a dated wipe summary; see raster_rows",
    "qualification_rows.resource_limits": "covers timings",
}
_SAME: Final = (
    "schema",
    "renderer",
    "probe",
    "profile",
    "font_package",
    "limits",
    "native_service_mode",
    "tabbed_text_layout",
    "runtime",
    "primitives",
    "generated_source_rows",
)
_RUNTIME_ROWS: Final = (
    "renderer_identity",
    "renderer_version",
    "renderer_build",
    "renderer_artifact",
    "renderer_license",
)
_UNCOMPARED_ROWS: Final = (
    "source_profile",
    "source_color",
    "embedded_audio",
    "semantic_commands",
    "render_primitives",
    "resource_limits",
)
_UNSTABLE_SERVICE: Final = frozenset({"receipt", "cleanup_ms", "phase"})
_MEASURED_BUDGET: Final = frozenset(
    {
        "wall_milliseconds",
        "child_cpu_milliseconds",
        "peak_committed_bytes",
        "peak_working_set_bytes",
        "observation",
    }
)


def _command_rows(
    report: Mapping[str, Any], rows: Sequence[Mapping[str, Any]], code: str
) -> dict[str, Mapping[str, Any]]:
    """The rows a report's command digests were computed from, by command name."""
    named = {row["command"]: row for row in rows}
    digests = {name: canonical_fingerprint(row) for name, row in named.items()}
    require(len(named) == len(rows) and digests == dict(report["commands"]), code)
    return named


def _without_receipts(row: Mapping[str, Any]) -> dict[str, Any]:
    outputs = [{k: v for k, v in output.items() if k != "receipt"} for output in row["outputs"]]
    return {**row, "outputs": outputs}


def _stable_rendering(rendering: Mapping[str, Any]) -> dict[str, Any]:
    geometry = rendering["preview_final_geometry"]
    budget = rendering["complete_decorated_budget"]
    return {
        **rendering,
        "preview_final_geometry": {k: v for k, v in geometry.items() if k != "observation"},
        "complete_decorated_budget": {k: v for k, v in budget.items() if k not in _MEASURED_BUDGET},
    }


def compare_reports(
    accepted: Mapping[str, Any],
    candidate: Mapping[str, Any],
    accepted_rows: Sequence[Mapping[str, Any]],
    candidate_rows: Sequence[Mapping[str, Any]],
) -> list[str]:
    """Names of the accepted fields the candidate did not reproduce."""
    old = _command_rows(accepted, accepted_rows, "accepted_commands_not_the_accepted_run")
    new = _command_rows(candidate, candidate_rows, "candidate_commands_not_the_candidate_run")
    differences = [key for key in _SAME if accepted[key] != candidate[key]]
    for section in ("source_rows", "raster_rows"):
        for name in sorted(set(accepted[section]) | set(candidate[section])):
            if accepted[section].get(name) != candidate[section].get(name):
                differences.append(f"{section}.{name}")
    for name in sorted(set(old) | set(new)):
        if (
            name not in old
            or name not in new
            or _without_receipts(old[name]) != _without_receipts(new[name])
        ):
            differences.append(f"commands.{name}")
    accepted_service, candidate_service = (
        [
            {k: v for k, v in row.items() if k not in _UNSTABLE_SERVICE}
            for row in report["native_service_rows"]
        ]
        for report in (accepted, candidate)
    )
    if len(accepted_service) != len(candidate_service):
        differences.append("native_service_rows")
    else:
        differences.extend(
            f"native_service_rows.{before['case']}"
            for before, after in zip(accepted_service, candidate_service, strict=True)
            if before != after
        )
    boundary = {
        **candidate["runtime_boundary"],
        "record_type": accepted["runtime_boundary"]["record_type"],
    }
    if boundary != accepted["runtime_boundary"]:
        differences.append("runtime_boundary")
    before_rendering = _stable_rendering(accepted["title_rendering"])
    after_rendering = _stable_rendering(candidate["title_rendering"])
    for key in sorted(set(before_rendering) | set(after_rendering)):
        if before_rendering.get(key) != after_rendering.get(key):
            differences.append(f"title_rendering.{key}")
    rows = accepted["qualification_rows"]
    for name in _RUNTIME_ROWS:
        if rows[name] != candidate["qualification_rows"][name]:
            differences.append(f"qualification_rows.{name}")
    if canonical_fingerprint(boundary) != rows["output_profile"]:
        differences.append("qualification_rows.output_profile")
    return differences


def accepted_windows_subject(name: str) -> tuple[Mapping[str, Any], str]:
    """The reviewed Windows subject the rows must reproduce, and its contract's fingerprint.

    The contract is read by its own schema. A loader wired to version 3 and not installed yet has no
    file, and version 2 is then still the reviewed contract.
    """
    path = qualification._EVIDENCE
    if not path.is_file():
        path = path.with_name(_VERSION_2)
    envelope = read_json(path)
    fingerprint = canonical_fingerprint(envelope)
    require(
        fingerprint == qualification._ACCEPTED_EVIDENCE, "packaged_contract_not_the_accepted_one"
    )
    if envelope["schema"] == qualification._PROFILE_SCHEMA:
        subjects = envelope["profiles"][HostClass.WINDOWS_X86_64.value]["subjects"]
    else:
        subjects = envelope["subjects"]
    return subjects[name], fingerprint


def informational(accepted: Mapping[str, Any], candidate: Mapping[str, Any]) -> dict[str, bool]:
    """Whether fields outside the comparison happened to agree; they never decide it."""
    same = {"implementation": accepted["implementation"] == candidate["implementation"]}
    for name in _UNCOMPARED_ROWS:
        same[f"qualification_rows.{name}"] = (
            accepted["qualification_rows"][name] == candidate["qualification_rows"][name]
        )
    return same


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--evidence", type=Path, required=True, help="a complete Windows run")
    parser.add_argument(
        "--accepted-commands",
        type=Path,
        required=True,
        help=f"the accepted run's {COMMAND_REPORT}",
    )
    parser.add_argument("--accepted-subject", choices=("source", "public"), default="source")
    parser.add_argument(
        "--receipt", type=Path, help="default: comparison.receipt.json in the evidence directory"
    )
    arguments = parser.parse_args(argv)
    evidence = arguments.evidence.absolute()
    safe_path(evidence)
    receipt_path = (arguments.receipt or evidence / "comparison.receipt.json").absolute()
    safe_path(receipt_path)
    accepted, accepted_fingerprint = accepted_windows_subject(arguments.accepted_subject)
    candidate = read_report(evidence, HostClass.WINDOWS_X86_64)
    accepted_commands = read_json(arguments.accepted_commands)
    candidate_commands = read_json(evidence / COMMAND_REPORT)
    differences = compare_reports(
        accepted, candidate, accepted_commands["rows"], candidate_commands["rows"]
    )
    if accepted_commands["corpus"] != candidate_commands["corpus"]:
        differences.append("commands.corpus")
    receipt = {
        "schema": COMPARISON_SCHEMA,
        "status": "FAIL" if differences else "PASS",
        "hostClass": HostClass.WINDOWS_X86_64.value,
        "apparatusSha256": apparatus_sha256(),
        "acceptedFingerprint": accepted_fingerprint,
        "acceptedSubject": arguments.accepted_subject,
        "candidateFingerprint": canonical_fingerprint(candidate),
        "mismatches": differences,
        "notCompared": NOT_COMPARED,
        "informational": informational(accepted, candidate),
        "finishedAt": datetime.now(timezone.utc).isoformat(),
    }
    write_json(receipt_path, receipt)
    print(json.dumps({"status": receipt["status"], "mismatches": len(differences)}))
    return 1 if differences else 0


if __name__ == "__main__":
    raise SystemExit(main())
