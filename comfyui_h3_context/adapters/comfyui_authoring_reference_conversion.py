"""Same-origin routes of the reference-video conversion job: create, status and cancel."""

from __future__ import annotations

import asyncio
from typing import Any, cast

from ..core.authoring_reference_conversion_protocol import (
    CONVERSION_CANCEL_PATH,
    CONVERSION_JOB_PATH,
    CONVERSION_REQUEST_BYTES,
    CONVERSION_STATUS_PATH,
    CONVERSION_STATUS_SCHEMA,
    ConversionProtocolError,
    decode_conversion_cancel_json,
    decode_conversion_create_json,
    require_conversion_handle,
    require_conversion_workspace,
)
from .authoring_reference_conversion import ReferenceConversionRegistry
from .comfyui_authoring_workspace import AuthoringWorkbenchError
from .comfyui_route_seam import OriginRule, RoutePolicy, RouteResult, register_owned_route
from .composition_root import AUTHORING_REFERENCE_CONVERSION, component

_HEADERS = (
    ("Cache-Control", "private, no-store"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
)
_CREATE_OWNER = "__h3_context_authoring_reference_conversion_create_v1__"
_STATUS_OWNER = "__h3_context_authoring_reference_conversion_status_v1__"
_CANCEL_OWNER = "__h3_context_authoring_reference_conversion_cancel_v1__"
_CREATE_POLICY = RoutePolicy(
    path=CONVERSION_JOB_PATH,
    owner=CONVERSION_STATUS_SCHEMA,
    owner_attribute=_CREATE_OWNER,
    max_bytes=CONVERSION_REQUEST_BYTES,
    refusals=(ConversionProtocolError, AuthoringWorkbenchError),
)
_STATUS_POLICY = RoutePolicy(
    path=CONVERSION_STATUS_PATH,
    owner=CONVERSION_STATUS_SCHEMA,
    owner_attribute=_STATUS_OWNER,
    method="GET",
    origin=OriginRule.SAME_ORIGIN_GET,
    refusals=(ConversionProtocolError, AuthoringWorkbenchError),
)
_CANCEL_POLICY = RoutePolicy(
    path=CONVERSION_CANCEL_PATH,
    owner=CONVERSION_STATUS_SCHEMA,
    owner_attribute=_CANCEL_OWNER,
    max_bytes=CONVERSION_REQUEST_BYTES,
    refusals=(ConversionProtocolError, AuthoringWorkbenchError),
)
_registry = component(AUTHORING_REFERENCE_CONVERSION, ReferenceConversionRegistry)


def _json(status: int, wire: object) -> RouteResult:
    return RouteResult(status, wire, _HEADERS)


def _refusal_body(_status: int, reason: str) -> dict[str, str]:
    return ConversionProtocolError(
        "invalid_request" if reason in {"invalid_request", "media_type_rejected"} else reason
    ).to_wire()


def _refuse(error: BaseException) -> RouteResult:
    if isinstance(error, AuthoringWorkbenchError):
        # A missing or foreign workspace is the same answer as an absent job; a binding that is
        # not there yet is the caller's to fix. Nothing else of the workspace is described.
        code = "unavailable" if error.status in {404, 410} else "invalid_request"
        refusal = ConversionProtocolError(code)
    elif isinstance(error, ConversionProtocolError):
        refusal = error
    else:
        refusal = ConversionProtocolError("internal_error")
    return _json(refusal.status, refusal.to_wire())


def _status_prelude(request: Any) -> object:
    """The job handle and the workspace of a status read; any other query key is refused."""

    if list(request.query.keys()) != ["workspace_handle"] or request.can_read_body:
        return _json(400, ConversionProtocolError().to_wire())
    values = request.query.getall("workspace_handle", [])
    if type(values) is not list or len(values) != 1:
        return _json(400, ConversionProtocolError().to_wire())
    return (
        require_conversion_handle(request.match_info.get("handle")),
        require_conversion_workspace(values[0]),
    )


def _cancel_prelude(request: Any) -> object:
    if request.query:
        return _json(400, ConversionProtocolError().to_wire())
    return require_conversion_handle(request.match_info.get("handle"))


def _create_prelude(request: Any) -> object:
    if request.query:
        return _json(400, ConversionProtocolError().to_wire())
    return None


async def _create(payload: bytes, _context: object) -> RouteResult:
    workspace = decode_conversion_create_json(payload)
    # The registry validates and queues; it reads one dictionary under the workspace lock.
    return _json(200, await asyncio.to_thread(_registry().create, workspace))


async def _status(_payload: bytes, context: object) -> RouteResult:
    handle, workspace = cast("tuple[str, str]", context)
    return _json(200, await asyncio.to_thread(_registry().status, handle, workspace))


async def _cancel(payload: bytes, context: object) -> RouteResult:
    workspace = decode_conversion_cancel_json(payload)
    return _json(200, await asyncio.to_thread(_registry().cancel, cast("str", context), workspace))


def ensure_authoring_reference_conversion_routes_registered() -> bool:
    """Register the three owned routes; true only when all of them are ours."""

    return all(
        (
            register_owned_route(
                _CREATE_POLICY,
                __name__,
                _create,
                _refusal_body,
                refusal_mapper=_refuse,
                prelude=_create_prelude,
            ),
            register_owned_route(
                _STATUS_POLICY,
                __name__,
                _status,
                _refusal_body,
                refusal_mapper=_refuse,
                prelude=_status_prelude,
            ),
            register_owned_route(
                _CANCEL_POLICY,
                __name__,
                _cancel,
                _refusal_body,
                refusal_mapper=_refuse,
                prelude=_cancel_prelude,
            ),
        )
    )
