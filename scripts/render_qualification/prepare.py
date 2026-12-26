"""Freeze one run's inputs: write the two files the orchestrator checks before every phase.

`frozen-inputs.json` holds the tracked files of this tree, the external type inputs under the
ComfyUI root and the expected media identity; `apparatus-identity.json` holds this package's
files. Neither holds a host path.

The list of external type inputs cannot be derived from code: which ComfyUI files the phase
children load is carried over from an earlier freeze. It is therefore an argument, and this step
only rehashes it. A listed digest that no longer matches stops the run unless the printed drift
digest is passed back.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from collections.abc import Sequence
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Final

_TREE = Path(__file__).resolve().parents[2]
if str(_TREE) not in sys.path:
    sys.path.insert(0, str(_TREE))

from scripts.render_qualification import settings as run_settings  # noqa: E402
from scripts.render_qualification.common import (  # noqa: E402
    PACKAGE,
    ROOT,
    apparatus_files,
    apparatus_sha256,
    read_json,
    require,
    safe_path,
    sha256_file,
    write_json,
)
from scripts.render_qualification.platform_session import (  # noqa: E402
    implementation_fingerprints,
    running_class,
)

INPUTS_SCHEMA: Final = "h3.authoring.renderer_qualification_inputs.v1"
IDENTITY_SCHEMA: Final = "OwnedRendererQualificationApparatusV1"


def _git(*arguments: str) -> bytes:
    command = ["git", "--no-optional-locks", "-C", str(ROOT), *arguments]
    return subprocess.run(command, capture_output=True, stdin=subprocess.DEVNULL, check=True).stdout


def subject_catalogue() -> list[dict[str, Any]]:
    rows = []
    for name in _git("ls-files", "-z").decode("utf-8").split("\0"):
        if not name:
            continue
        path = ROOT / name
        require(path.is_file() and not path.is_symlink(), "tracked_file_missing_or_linked")
        rows.append({"path": name, "bytes": path.stat().st_size, "sha256": sha256_file(path)})
    return rows


def external_type_inputs(
    document: Any, comfyui_root: Path
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Rehash a listed set; return the rows and those whose recorded digest no longer holds."""
    listed = document.get("external_type_inputs") if isinstance(document, dict) else document
    if not isinstance(listed, list) or not listed:
        raise RuntimeError("external_type_input_list_required")
    rows: list[dict[str, Any]] = []
    drifted: list[dict[str, str]] = []
    seen: set[str] = set()
    for entry in listed:
        relative = entry.get("path") if isinstance(entry, dict) else entry
        if not isinstance(relative, str) or not relative:
            raise RuntimeError("external_type_input_path_invalid")
        parts = PurePosixPath(relative)
        require(
            not parts.is_absolute()
            and ".." not in parts.parts
            and "\\" not in relative
            and ":" not in relative
            and relative not in seen,
            "external_type_input_path_invalid",
        )
        seen.add(relative)
        path = comfyui_root / relative
        require(path.is_file(), "external_type_input_missing")
        digest = sha256_file(path)
        rows.append({"path": relative, "bytes": path.stat().st_size, "sha256": digest})
        recorded = entry.get("sha256") if isinstance(entry, dict) else None
        if recorded is not None and recorded != digest:
            drifted.append(
                {"path": relative, "recorded_sha256": str(recorded), "current_sha256": digest}
            )
    return rows, drifted


def drift_sha256(drifted: list[dict[str, str]]) -> str:
    encoded = json.dumps(drifted, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    run_settings.add_arguments(parser)
    parser.add_argument("--subject", choices=("source", "public"), required=True)
    parser.add_argument(
        "--external-inputs",
        type=Path,
        required=True,
        help="JSON list of ComfyUI-relative paths, or an earlier frozen-inputs.json",
    )
    parser.add_argument(
        "--accept-external-drift",
        help="drift digest printed by a preparation that stopped on changed type inputs",
    )
    arguments = parser.parse_args(argv)
    settings = run_settings.from_arguments(arguments)
    host = running_class()
    evidence = settings.evidence
    safe_path(evidence)
    frozen_path = evidence / "frozen-inputs.json"
    identity_path = evidence / "apparatus-identity.json"
    require(not frozen_path.exists() and not identity_path.exists(), "already_prepared")
    catalogue = subject_catalogue()
    tracked = {row["path"] for row in catalogue}
    for path in (
        settings.corpus,
        settings.planner_helpers,
        settings.lease_helpers,
        settings.import_helpers,
    ):
        require(
            path.is_relative_to(ROOT) and path.relative_to(ROOT).as_posix() in tracked,
            "corpus_input_not_tracked",
        )
    for tool, expected in (
        (settings.ffmpeg, settings.ffmpeg_sha256),
        (settings.ffprobe, settings.ffprobe_sha256),
    ):
        require(tool.is_file() and sha256_file(tool) == expected, "media_identity_changed")
    external, drifted = external_type_inputs(
        read_json(arguments.external_inputs), settings.comfyui_root
    )
    if drifted and arguments.accept_external_drift != drift_sha256(drifted):
        print(
            json.dumps(
                {
                    "status": "STOP_EXTERNAL_TYPE_INPUT_DRIFT",
                    "changed": len(drifted),
                    "drift_sha256": drift_sha256(drifted),
                }
            )
        )
        return 3
    checkpoint = _git("rev-parse", "HEAD").decode("ascii").strip()
    evidence.mkdir(parents=True, exist_ok=True)
    write_json(
        frozen_path,
        {
            "schema": INPUTS_SCHEMA,
            "subject": arguments.subject,
            "source_checkpoint": checkpoint,
            "source_tree": _git("rev-parse", "HEAD^{tree}").decode("ascii").strip(),
            "host_class": host.value,
            "apparatus_sha256": apparatus_sha256(),
            "media": settings.media_claim(),
            "native_implementation": implementation_fingerprints(),
            "external_types_changed_since_list": len(drifted),
            "subject_catalogue": catalogue,
            "external_type_inputs": external,
        },
    )
    write_json(
        identity_path,
        {
            "schema": IDENTITY_SCHEMA,
            "prepared_at": datetime.now(timezone.utc).isoformat(),
            "source_checkpoint": checkpoint,
            "subject": arguments.subject,
            "frozen_inputs_sha256": sha256_file(frozen_path),
            "files": [
                {"file": path.name, "preparedSha256": sha256_file(PACKAGE / path.name)}
                for path in apparatus_files()
            ],
        },
    )
    print(
        json.dumps(
            {
                "status": "PREPARED_NOT_QUALIFIED",
                "subject": arguments.subject,
                "host_class": host.value,
                "tracked_files": len(catalogue),
                "external_type_inputs": len(external),
                "external_types_changed_since_list": len(drifted),
                "frozen_inputs_sha256": sha256_file(frozen_path),
                "apparatus_identity_sha256": sha256_file(identity_path),
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
