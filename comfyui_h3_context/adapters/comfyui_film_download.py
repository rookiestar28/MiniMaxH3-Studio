"""Save the assembled film: a checked, streamed download of the stored aggregate member.

The POST answers whether the film can be had, so the interface can say in words why it cannot. The
GET sends it. The browser owns that transfer, so a film of any admitted length never has to fit in
the page's memory. Every file operation on the private scratch copy runs on one worker thread.
"""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from collections.abc import Awaitable, Callable
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Any, Protocol, cast

from .comfyui_media_preview import (
    OutputIdentityAction,
    checked_output_identity,
    decode_output_identity_json,
)
from .comfyui_production_workspace import (
    ProductionWorkbenchError,
    admit_film_download_source,
    refresh_film_download_project,
)
from .comfyui_route_seam import (
    OriginRule,
    RoutePolicy,
    RouteResult,
    already_owned,
    encoded_response,
    host_web_and_routes,
    origin_accepted,
    register_owned_route,
    route_method_available,
    streamed_response,
)
from .film_download_authority import FilmDownloadSource
from .media_subprocess import OwnedOutputLease

_LOGGER = logging.getLogger(__name__)

FILM_DOWNLOAD_REQUEST_SCHEMA = "h3.context.production.film_download.request.v1"
FILM_DOWNLOAD_ROUTE = "/h3-context/v1/production/film-download"
FILM_ROUTE = "/h3-context/v1/production/film/{output_handle}"
MAX_FILM_DOWNLOAD_REQUEST_BYTES = 8_192

_QUERY_KEYS = ("expected_workspace_fingerprint", "expected_workspace_revision", "workspace_handle")
_REVISION = re.compile(r"[1-9][0-9]{0,6}\Z")
_OWNER_ATTRIBUTE = "__h3_context_film_download_request_v1__"
_CHECK_POLICY = RoutePolicy(
    path=FILM_DOWNLOAD_ROUTE,
    owner=FILM_DOWNLOAD_REQUEST_SCHEMA,
    owner_attribute=_OWNER_ATTRIBUTE,
    max_bytes=MAX_FILM_DOWNLOAD_REQUEST_BYTES,
    refusals=(ProductionWorkbenchError,),
)
_SEND_POLICY = RoutePolicy(
    path=FILM_ROUTE,
    owner=FILM_DOWNLOAD_REQUEST_SCHEMA,
    owner_attribute=_OWNER_ATTRIBUTE,
    method="GET",
    origin=OriginRule.SAME_ORIGIN_GET,
)

_COPY_DEADLINE_SECONDS = 120.0
_WRITE_STALL_SECONDS = 30.0
_RESPONSE_DEADLINE_SECONDS = 30 * 60.0
_DISCONNECT_POLL_SECONDS = 0.05
_CHUNK_BYTES = 1024 * 1024

#: One download at a time: each holds a private copy of the whole film in scratch space.
_DOWNLOAD_CLAIM = threading.Lock()
_EXECUTOR: ThreadPoolExecutor | None = None
_EXECUTOR_LOCK = threading.Lock()


class _GetRoutes(Protocol):
    def get(
        self, path: str
    ) -> Callable[[Callable[[Any], Awaitable[Any]]], Callable[[Any], Awaitable[Any]]]: ...


class _Cancellation:
    def __init__(self) -> None:
        self._event = threading.Event()

    def cancel(self) -> None:
        self._event.set()

    def is_cancelled(self) -> bool:
        return self._event.is_set()


def _executor() -> ThreadPoolExecutor:
    global _EXECUTOR
    with _EXECUTOR_LOCK:
        if _EXECUTOR is None:
            _EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="h3-film")
        return _EXECUTOR


def _admit(action: OutputIdentityAction) -> FilmDownloadSource:
    return admit_film_download_source(
        workspace_handle=action["workspace_handle"],
        expected_workspace_revision=action["expected_workspace_revision"],
        expected_workspace_fingerprint=action["expected_workspace_fingerprint"],
        output_handle=action["output_handle"],
    )


def _require_retained(source: FilmDownloadSource) -> None:
    # The store reports a missing and an altered member alike, so presence is asked first.
    try:
        retained = source.is_retained()
    except Exception as exc:
        raise ProductionWorkbenchError("film_unavailable", 422) from exc
    if not retained:
        raise ProductionWorkbenchError("film_not_retained", 410)


def _require_available(source: FilmDownloadSource) -> None:
    """What the check and the download both require, in the order the words are chosen."""

    _require_retained(source)
    if _DOWNLOAD_CLAIM.locked():
        raise ProductionWorkbenchError("film_busy", 423)
    if not source.scratch_has_room():
        raise ProductionWorkbenchError("film_unavailable", 422)


async def _check(payload: bytes, _context: object) -> RouteResult:
    action = decode_output_identity_json(payload, FILM_DOWNLOAD_REQUEST_SCHEMA)
    source = _admit(action)
    _require_available(source)
    # Only a check that answers 204 counts as activity; the download itself never does.
    refresh_film_download_project(workspace_handle=action["workspace_handle"], source=source)
    return RouteResult(204)


def _refusal_body(_status: int, _reason: str) -> None:
    return None


def _refuse(error: BaseException) -> RouteResult:
    if type(error) is ProductionWorkbenchError:
        return RouteResult(error.status)
    return RouteResult(500)


def _query_identity(request: Any) -> OutputIdentityAction:
    query = request.query
    if sorted(query.keys()) != list(_QUERY_KEYS):
        raise ValueError("film download query is invalid")
    values: dict[str, str] = {}
    for key in _QUERY_KEYS:
        found = query.getall(key, [])
        if len(found) != 1 or type(found[0]) is not str:
            raise ValueError("film download query is invalid")
        values[key] = found[0]
    revision = values["expected_workspace_revision"]
    if _REVISION.fullmatch(revision) is None:
        raise ValueError("film download revision is invalid")
    return checked_output_identity(
        {
            "schema": FILM_DOWNLOAD_REQUEST_SCHEMA,
            "workspace_handle": values["workspace_handle"],
            "expected_workspace_revision": int(revision),
            "expected_workspace_fingerprint": values["expected_workspace_fingerprint"],
            "output_handle": request.match_info.get("output_handle"),
        },
        FILM_DOWNLOAD_REQUEST_SCHEMA,
    )


def _empty(status: int) -> Any:
    return encoded_response(b"", status=status, headers={"Cache-Control": "no-store"})


def _connected(request: object) -> bool:
    # CRITICAL: aiohttp drops the transport once the connection is lost, so absent means gone.
    transport = getattr(request, "transport", None)
    if transport is None:
        return False
    closing = getattr(transport, "is_closing", None)
    return not (callable(closing) and closing())


def _abort(request: object) -> None:
    transport = getattr(request, "transport", None)
    abort = getattr(transport, "abort", None)
    if callable(abort):
        abort()


def _release(lease: OwnedOutputLease | None) -> None:
    """Remove the scratch copy, then free the one download slot."""

    try:
        if lease is not None and not lease.released:
            lease.release()
    except Exception:
        _LOGGER.warning("H3 Context could not remove a film download's scratch copy")
    finally:
        _DOWNLOAD_CLAIM.release()


def _release_on_worker(lease: OwnedOutputLease) -> None:
    # IMPORTANT: release behind any read still running on the single worker. Windows cannot delete
    # an open file, so releasing from another thread would strand the copy in scratch.
    try:
        _executor().submit(_release, lease)
    except RuntimeError:
        _release(lease)


def _discard(copy: Future[OwnedOutputLease]) -> None:
    lease = None
    if not copy.cancelled() and copy.exception() is None:
        lease = copy.result()
    _release(lease)


def _copy_failure_status(source: FilmDownloadSource, failure: BaseException) -> int:
    code = getattr(failure, "code", None)
    if code == "preview_deadline":
        return 504
    try:
        if not source.is_retained():
            return 410
    except Exception:
        return 422
    altered = {"reconstruction_not_complete", "unsafe_store_entry", "member_too_large"}
    _LOGGER.warning(
        "H3 Context could not prepare a film download: reason=%s",
        "film_unverified" if code in altered else "film_unavailable",
    )
    return 422


def _read_chunk(path: Path, offset: int) -> bytes:
    with path.open("rb") as handle:
        handle.seek(offset)
        return handle.read(_CHUNK_BYTES)


async def _stream(request: Any, lease: OwnedOutputLease, byte_length: int) -> Any:
    deadline = time.monotonic() + _RESPONSE_DEADLINE_SECONDS
    response = streamed_response(
        status=200,
        headers={
            "Content-Type": "video/mp4",
            "Content-Length": str(byte_length),
            "Content-Disposition": 'attachment; filename="h3-film.mp4"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        },
    )

    async def write(operation: Any) -> None:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not _connected(request):
            operation.close()
            raise ConnectionError("film download abandoned")
        await asyncio.wait_for(operation, min(_WRITE_STALL_SECONDS, remaining))

    try:
        await write(response.prepare(request))
        offset = 0
        while offset < byte_length:
            chunk = await asyncio.get_running_loop().run_in_executor(
                _executor(), _read_chunk, lease.path, offset
            )
            if not chunk:
                raise OSError("film download copy ended early")
            offset += len(chunk)
            await write(response.write(chunk))
        await write(response.write_eof())
    except asyncio.CancelledError:
        _abort(request)
        raise
    except Exception:
        # CRITICAL: after the headers an interrupted body is a failed download. Never answer a
        # second response or let a short body end as if it were the whole film.
        _abort(request)
    return response


async def _send(request: Any) -> Any:
    # CRITICAL: every path returns a response; other packs' middleware reads the return value.
    if not origin_accepted(request, OriginRule.SAME_ORIGIN_GET):
        return _empty(403)
    # The host's router also registers an implicit HEAD; refuse it before any admission.
    if getattr(request, "method", None) != "GET":
        return _empty(405)
    try:
        if request.can_read_body or request.content_length not in (None, 0):
            raise ValueError("a film download carries no body")
        source = _admit(_query_identity(request))
        _require_available(source)
    except ProductionWorkbenchError as exc:
        return _empty(exc.status)
    except (TypeError, ValueError):
        return _empty(400)
    except Exception:
        return _empty(500)

    if not _DOWNLOAD_CLAIM.acquire(blocking=False):
        return _empty(423)
    cancellation = _Cancellation()
    try:
        copy = _executor().submit(
            source.copy_to_lease,
            deadline=time.monotonic() + _COPY_DEADLINE_SECONDS,
            cancellation=cancellation,
        )
    except Exception:
        _DOWNLOAD_CLAIM.release()
        return _empty(422)
    lease: OwnedOutputLease | None = None
    try:
        copied = asyncio.wrap_future(copy)
        # A failed or abandoned copy still gets its exception read, so the loop logs nothing.
        copied.add_done_callback(lambda done: None if done.cancelled() else done.exception())
        while not copied.done():
            if not _connected(request):
                return _empty(499)
            await asyncio.wait({copied}, timeout=_DISCONNECT_POLL_SECONDS)
        failure = copied.exception()
        if failure is not None:
            return _empty(_copy_failure_status(source, failure))
        lease = copied.result()
        return await _stream(request, lease, source.byte_length)
    finally:
        if lease is None:
            cancellation.cancel()
            copy.add_done_callback(_discard)
        else:
            _release_on_worker(lease)


def ensure_film_download_route_registered() -> bool:
    """Lazily register both owned routes, or neither, without importing optional host modules."""

    found = host_web_and_routes()
    if found is None:
        return False
    _web, host_routes = found
    routes = cast(_GetRoutes, host_routes)
    policies = (_CHECK_POLICY, _SEND_POLICY)
    ownership = [already_owned(routes, policy, __name__) for policy in policies]
    if any(value is False for value in ownership) or not all(
        route_method_available(routes, policy) for policy in policies
    ):
        return False
    if any(value is True for value in ownership):
        return all(value is True for value in ownership)

    register_owned_route(_CHECK_POLICY, __name__, _check, _refusal_body, refusal_mapper=_refuse)

    @routes.get(FILM_ROUTE)
    async def film(request: Any) -> Any:
        return await _send(request)

    setattr(film, _OWNER_ATTRIBUTE, FILM_DOWNLOAD_REQUEST_SCHEMA)
    return True


__all__ = [
    "FILM_DOWNLOAD_REQUEST_SCHEMA",
    "FILM_DOWNLOAD_ROUTE",
    "FILM_ROUTE",
    "MAX_FILM_DOWNLOAD_REQUEST_BYTES",
    "ensure_film_download_route_registered",
]
