"""Reassemble the partitioned command corpus into the one report the assembler reads.

Every part was rendered by its own process against the same corpus; the parts must agree on the
corpus fingerprint and the runtime boundary, and together they must cover every accepted command
exactly once, in the contract's order. Nothing here invents a row.
"""

from __future__ import annotations

import json
from typing import Any

from comfyui_h3_context.core.composition_contract import NLE_OPERATION_IDS, WIPE_KINDS
from comfyui_h3_context.core.render_planner import RENDER_PRIMITIVE_IDS
from scripts.render_qualification.cases import COMMAND_REPORT
from scripts.render_qualification.common import read_json, require
from scripts.render_qualification.settings import Settings


def main() -> int:
    evidence = Settings.from_environment().evidence
    parts = sorted(evidence.glob("command-qualification-report-part-*.json"))
    require(parts, "no_command_parts")
    documents = [read_json(part) for part in parts]
    corpus = {document["corpus"] for document in documents}
    require(len(corpus) == 1, "parts_disagree_on_corpus")
    # A part records only the output shapes its own rows produced, so the boundaries are merged
    # by shape: every field but `shapes` must agree, an overlapping shape must be observed
    # identically, and together the parts must have observed both shapes.
    boundary_fields = {
        json.dumps(
            {k: v for k, v in document["runtime_boundary"].items() if k != "shapes"},
            sort_keys=True,
        )
        for document in documents
    }
    require(len(boundary_fields) == 1, "parts_disagree_on_boundary")
    shapes: dict[str, Any] = {}
    for document in documents:
        for shape_id, shape in document["runtime_boundary"]["shapes"].items():
            require(shapes.setdefault(shape_id, shape) == shape, f"shape_differs:{shape_id}")
    require(set(shapes) == {"audio", "silent"}, "output_shapes_differ")
    rows: dict[str, Any] = {}
    for document in documents:
        for row in document["rows"]:
            require(row["command"] not in rows, f"command_repeated:{row['command']}")
            require(
                row["status"] == "PASS" and len(row["outputs"]) == 2,
                f"command_not_passed:{row['command']}",
            )
            rows[row["command"]] = row
    require(set(rows) == set(NLE_OPERATION_IDS), "command_coverage_differs")
    wipes = read_json(evidence / "wipe-rasters/summary.json")
    require(
        wipes["status"] == "PIXEL_CORRECTNESS_PASS"
        and len(wipes["rows"]) == len(WIPE_KINDS) * 2
        and wipes["primitives"] == ["WipeV1"],
        "wipe_summary_not_passed",
    )
    require(
        all(
            row["primitives"] == ["WipeV1"]
            and all(check["wrong_coverage_pixels"] == 0 for check in row["checks"])
            for row in wipes["rows"]
        ),
        "wipe_coverage_wrong",
    )
    covered: set[str] = set(wipes["primitives"])
    for document in documents:
        covered.update(document["primitives"])
    primitives = sorted(covered)
    require(covered == set(RENDER_PRIMITIVE_IDS), "primitive_coverage_differs")
    merged = {
        "corpus": corpus.pop(),
        "rows": [rows[command] for command in NLE_OPERATION_IDS],
        "primitives": primitives,
        "runtime_boundary": {
            **documents[0]["runtime_boundary"],
            "shapes": {key: shapes[key] for key in sorted(shapes)},
        },
        "partition": [
            {"part": part.name, "commands": [row["command"] for row in document["rows"]]}
            for part, document in zip(parts, documents, strict=True)
        ],
    }
    (evidence / COMMAND_REPORT).write_text(json.dumps(merged, indent=2), encoding="utf-8")
    print(
        json.dumps(
            {
                "parts": len(parts),
                "commands": len(rows),
                "primitives": len(primitives),
                "corpus": merged["corpus"],
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
