"""Closed, content-free wire values of the reference-video conversion job (no authority)."""

from __future__ import annotations

import json
import re
from typing import Final, NoReturn, cast

CONVERSION_REQUEST_SCHEMA: Final = "h3.authoring.reference_conversion_request.v1"
CONVERSION_CANCEL_SCHEMA: Final = "h3.authoring.reference_conversion_cancel.v1"
CONVERSION_STATUS_SCHEMA: Final = "h3.authoring.reference_conversion_status.v1"
CONVERSION_ERROR_SCHEMA: Final = "h3.authoring.reference_conversion_error.v1"
CONVERSION_JOB_PATH: Final = "/h3-context/v1/authoring/reference-conversion"
# Spelled out, never built from the create path: the architecture fitness census reads a route's
# path only when it is a literal or a plain name, and a concatenation fails it.
CONVERSION_STATUS_PATH: Final = "/h3-context/v1/authoring/reference-conversion/{handle}"
CONVERSION_CANCEL_PATH: Final = "/h3-context/v1/authoring/reference-conversion/{handle}/cancel"
CONVERSION_REQUEST_BYTES: Final = 1024

#: The five states a job moves through, in order; the last three are final.
CONVERSION_STATES: Final = ("queued", "running", "succeeded", "failed", "cancelled")
CONVERSION_FINAL_STATES: Final = frozenset({"succeeded", "failed", "cancelled"})
#: Closed failure codes a failed job may carry (D7 of the repair plan); anything else is
#: published as `reference_conversion_failed`.
CONVERSION_FAILURE_CODES: Final = frozenset(
    {
        "reference_codec_unsupported",
        "reference_colour_unsupported",
        "reference_container_unsupported",
        "reference_conversion_failed",
        "reference_copy_too_large",
        "reference_too_long",
        "source_stale",
        "source_timeout",
        "adapter_unavailable",
    }
)
#: Refusals that are a permanent fact of one file: the job lists that file as unusable and goes on
#: with the next one. Every other code (a spent deadline, no adapter, a replaced file) ends the job.
CONVERSION_LISTED_SOURCE_CODES: Final = frozenset(
    {
        "reference_codec_unsupported",
        "reference_colour_unsupported",
        "reference_container_unsupported",
        "reference_conversion_failed",
        "reference_copy_too_large",
        "reference_too_long",
    }
)
#: Probe codes that name no reference refusal by themselves. An initialization answers one for a
#: file whose conversion probe failed in an open way, so they start the job, and the job lists such
#: a file as `reference_conversion_failed`, never under the probe code.
CONVERSION_PROBE_CODES: Final = frozenset({"video_facts_unavailable", "video_facts_unsupported"})
#: Capacity of the job family: one conversion per process, four jobs kept, fifteen minutes.
MAX_CONCURRENT_CONVERSIONS: Final = 1
MAX_KEPT_JOBS: Final = 4
JOB_TTL_SECONDS: Final = 15 * 60
JOB_CAP_SECONDS: Final = 15 * 60
SOURCE_CAP_SECONDS: Final = 600

_WORKSPACE = re.compile(r"authoring-[0-9a-f]{32}\Z")
_JOB_HANDLE = re.compile(r"arc_[A-Za-z0-9_-]{22}\Z")
_ERROR_STATUSES: Final = {
    "invalid_request": 400,
    "forbidden": 403,
    "unavailable": 404,
    "expired": 410,
    "resource_limit": 429,
    "runtime_unavailable": 503,
    "internal_error": 500,
}


class ConversionSourceError(Exception):
    """A source the job could not convert; `code` is one of the closed failure codes or any text."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class ConversionProtocolError(ValueError):
    """Only closed reason codes may reach a public response or exception string."""

    def __init__(self, code: str = "invalid_request") -> None:
        self.code = code if type(code) is str and code in _ERROR_STATUSES else "internal_error"
        self.status = _ERROR_STATUSES[self.code]
        super().__init__(self.code)

    def to_wire(self) -> dict[str, str]:
        return {"schema": CONVERSION_ERROR_SCHEMA, "code": self.code}


def require_conversion_workspace(value: object) -> str:
    if type(value) is not str or _WORKSPACE.fullmatch(value) is None:
        raise ConversionProtocolError()
    return value


def require_conversion_handle(value: object) -> str:
    if type(value) is not str or _JOB_HANDLE.fullmatch(value) is None:
        raise ConversionProtocolError()
    return value


def _pairs(values: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in values:
        if key in result:
            raise ConversionProtocolError()
        result[key] = value
    return result


def _nonfinite(_value: str) -> NoReturn:
    raise ConversionProtocolError()


def _object_json(body: bytes) -> dict[str, object]:
    if type(body) is not bytes or not 1 <= len(body) <= CONVERSION_REQUEST_BYTES:
        raise ConversionProtocolError()
    try:
        value = json.loads(
            body.decode("utf-8"), object_pairs_hook=_pairs, parse_constant=_nonfinite
        )
    except (ValueError, UnicodeError, RecursionError):
        raise ConversionProtocolError() from None
    if type(value) is not dict:
        raise ConversionProtocolError()
    return cast(dict[str, object], value)


def _decode_workspace_body(body: bytes, schema: str) -> str:
    wire = _object_json(body)
    if set(wire) != {"schema", "workspace_handle"} or wire["schema"] != schema:
        raise ConversionProtocolError()
    return require_conversion_workspace(wire["workspace_handle"])


def decode_conversion_create_json(body: bytes) -> str:
    """The workspace handle of a create request; nothing else may ride in it."""

    return _decode_workspace_body(body, CONVERSION_REQUEST_SCHEMA)


def decode_conversion_cancel_json(body: bytes) -> str:
    return _decode_workspace_body(body, CONVERSION_CANCEL_SCHEMA)


def conversion_status_wire(
    *,
    job_handle: str,
    workspace_handle: str,
    state: str,
    progress_bp: int,
    sources_done: int,
    sources_total: int,
    code: str | None,
) -> dict[str, object]:
    """The closed status body: handles, state, counts, one closed code; no path or name."""

    require_conversion_handle(job_handle)
    require_conversion_workspace(workspace_handle)
    if (
        state not in CONVERSION_STATES
        or type(progress_bp) is not int
        or not 0 <= progress_bp <= 10_000
        or (progress_bp == 10_000) != (state == "succeeded")
        or type(sources_done) is not int
        or type(sources_total) is not int
        or not 0 <= sources_done <= sources_total <= 16
        or (state == "succeeded" and sources_done != sources_total)
        or (state == "failed") != (code is not None)
        or (code is not None and code not in CONVERSION_FAILURE_CODES)
    ):
        raise ConversionProtocolError("internal_error")
    return {
        "schema": CONVERSION_STATUS_SCHEMA,
        "job_handle": job_handle,
        "workspace_handle": workspace_handle,
        "state": state,
        "progress_bp": progress_bp,
        "sources_done": sources_done,
        "sources_total": sources_total,
        "code": code,
    }
