"""Reading back a run: passed receipts, unchanged outputs and the subject that was executed."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from typing import Any

from comfyui_h3_context.adapters.authoring_renderer_qualification import (
    profile_implementation_fingerprints,
)
from comfyui_h3_context.core.media_host_class import HostClass
from scripts.render_qualification.cases import CANDIDATE_REPORT, PHASES, RUNTIME_RECORD
from scripts.render_qualification.common import (
    apparatus_sha256,
    read_json,
    require,
    sha256_file,
)


def require_passed(receipt: Mapping[str, Any], evidence: Path) -> None:
    require(
        receipt["status"] == "PASS"
        and receipt["nativeExit"] == 0
        and receipt["inputsStable"] is True,
        "predecessor_not_passed",
    )
    require(
        all(sha256_file(evidence / name) == digest for name, digest in receipt["outputs"].items()),
        "predecessor_output_changed",
    )


def read_report(evidence: Path, host: HostClass) -> dict[str, Any]:
    """The assembled report of one complete, unchanged corpus run on ``host``."""
    for phase in PHASES[: PHASES.index("qualified")]:
        require_passed(read_json(evidence / f"{phase}.receipt.json"), evidence)
    frozen = read_json(evidence / "frozen-inputs.json")
    runtime = read_json(evidence / RUNTIME_RECORD)
    report: dict[str, Any] = read_json(evidence / CANDIDATE_REPORT)
    require(frozen["host_class"] == runtime["host_class"] == host.value, "evidence_other_host")
    require(frozen["apparatus_sha256"] == apparatus_sha256(), "evidence_other_apparatus")
    require(
        report["implementation"] == runtime["implementation"] == frozen["native_implementation"],
        "implementation_not_the_executed_subject",
    )
    require(
        set(report["implementation"]) == set(profile_implementation_fingerprints(host)),
        "implementation_keys_not_the_profile",
    )
    return report
