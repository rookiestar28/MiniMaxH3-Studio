"""Derive tooling-only closed reference-conversion wire schemas from the pure protocol."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

from comfyui_h3_context.core import authoring_reference_conversion_protocol as protocol

ROOT = Path(__file__).resolve().parents[1]
SCHEMA_ROOT = ROOT / "governance" / "contracts"
REQUEST_NAME = "authoring_reference_conversion_request_v1.schema.json"
STATUS_NAME = "authoring_reference_conversion_status_v1.schema.json"


def _closed(properties: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "object",
        "additionalProperties": False,
        "properties": properties,
        "required": list(properties),
    }


def _text(pattern: str, maximum: int) -> dict[str, Any]:
    # SECURITY: unlike dollar alone, this end assertion also rejects a trailing newline.
    return {"type": "string", "pattern": "^" + pattern + r"(?![\s\S])", "maxLength": maximum}


def conversion_wire_schemas() -> dict[str, dict[str, Any]]:
    workspace = _text(r"authoring-[0-9a-f]{32}", 42)
    request = _closed(
        {"schema": {"const": protocol.CONVERSION_REQUEST_SCHEMA}, "workspace_handle": workspace}
    )
    cancel = _closed(
        {"schema": {"const": protocol.CONVERSION_CANCEL_SCHEMA}, "workspace_handle": workspace}
    )
    status = _closed(
        {
            "schema": {"const": protocol.CONVERSION_STATUS_SCHEMA},
            "job_handle": _text(r"arc_[A-Za-z0-9_-]{22}", 26),
            "workspace_handle": workspace,
            "state": {"enum": list(protocol.CONVERSION_STATES)},
            "progress_bp": {"type": "integer", "minimum": 0, "maximum": 10_000},
            "sources_done": {"type": "integer", "minimum": 0, "maximum": 16},
            "sources_total": {"type": "integer", "minimum": 0, "maximum": 16},
            "code": {"enum": [None, *sorted(protocol.CONVERSION_FAILURE_CODES)]},
        }
    )
    status["allOf"] = [
        {
            "if": {"properties": {"state": {"const": "succeeded"}}},
            "then": {"properties": {"code": {"type": "null"}, "progress_bp": {"const": 10_000}}},
            "else": {"properties": {"progress_bp": {"maximum": 9_999}}},
        },
        {
            "if": {"properties": {"state": {"const": "failed"}}},
            "then": {"properties": {"code": {"type": "string"}}},
            "else": {"properties": {"code": {"type": "null"}}},
        },
    ]
    error = _closed(
        {
            "schema": {"const": protocol.CONVERSION_ERROR_SCHEMA},
            "code": {"enum": list(protocol._ERROR_STATUSES)},
        }
    )
    schemas: dict[str, dict[str, Any]] = {
        REQUEST_NAME: {
            "$defs": {"request": request, "cancel": cancel},
            "oneOf": [{"$ref": "#/$defs/request"}, {"$ref": "#/$defs/cancel"}],
        },
        STATUS_NAME: {
            "$defs": {"status": status, "error": error},
            "oneOf": [{"$ref": "#/$defs/status"}, {"$ref": "#/$defs/error"}],
        },
    }
    return {
        name: {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$id": "comfyui-h3-context://contracts/" + name,
            **schema,
        }
        for name, schema in schemas.items()
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    for name, wire in conversion_wire_schemas().items():
        encoded = json.dumps(wire, ensure_ascii=False, indent=2) + "\n"
        path = SCHEMA_ROOT / name
        if args.write:
            path.write_text(encoded, encoding="utf-8", newline="\n")
        if args.check or not args.write:
            if not path.is_file() or path.read_text(encoding="utf-8") != encoded:
                print("reference conversion wire schema differs: " + name)
                return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
