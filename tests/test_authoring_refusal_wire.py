"""What the authoring action route answers when it refuses, byte for byte.

The answers that this file pins as golden are the ones a refusal must keep whatever the route
learns to say about its typed refusals: the seam's own refusals (a foreign origin, a wrong media
type, a body that is too large or malformed, a busy worker pool, an unexpected failure) and the
409 conflict, which carries the projection to reconcile against or nothing. They were captured on
the published 1.4.9 source before the typed refusals gained a body.
"""

from __future__ import annotations

import asyncio
import json
import sys
from collections.abc import Callable
from types import ModuleType, SimpleNamespace
from typing import Any, NamedTuple, cast
from unittest.mock import patch

from deployment_request_doubles import LOOPBACK_HOST, LOOPBACK_ORIGIN, ListenerTransport

import comfyui_h3_context.adapters.comfyui_authoring_workspace as route
from comfyui_h3_context.adapters.comfyui_authoring_workspace import (
    MAX_AUTHORING_ACTION_BYTES,
    AuthoringWorkbenchError,
)
from comfyui_h3_context.adapters.route_workers import RouteWorkerCapacityError
from scripts.hc_09_host_seam_test_double import host_prompt_server_module


class Answer(NamedTuple):
    """The three observable parts of one route answer."""

    status: int
    headers: dict[str, str]
    body: bytes


class _Routes(list[SimpleNamespace]):
    def post(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        def decorate(handler: Callable[..., Any]) -> Callable[..., Any]:
            self.append(SimpleNamespace(method="POST", path=path, handler=handler))
            return handler

        return decorate


class _Content:
    def __init__(self, *chunks: bytes) -> None:
        self._chunks = [*chunks, b""]

    async def read(self, _limit: int) -> bytes:
        return self._chunks.pop(0)


class _Headers:
    """The `getall` surface the shared route seam reads the origin through."""

    def __init__(self, origins: list[str]) -> None:
        self._origins = origins

    def getall(self, name: str, default: list[str]) -> list[str]:
        if name == "Host":
            return [LOOPBACK_HOST]
        return self._origins if name == "Origin" else default


def request(
    body: bytes = b"{}",
    *,
    content_type: str = "application/json",
    content_length: int | None = None,
    origins: list[str] | None = None,
) -> SimpleNamespace:
    """One request as the host's router would hand it over."""

    return SimpleNamespace(
        content_type=content_type,
        content_length=len(body) if content_length is None else content_length,
        content=_Content(body),
        headers=_Headers([LOOPBACK_ORIGIN] if origins is None else origins),
        transport=ListenerTransport(),
    )


def _web() -> SimpleNamespace:
    """A host web module that records the answer instead of building a framework response."""

    def response(status: int = 200, headers: dict[str, str] | None = None) -> Answer:
        return Answer(status, dict(headers or {}), b"")

    def json_response(
        wire: object,
        status: int = 200,
        dumps: Callable[[object], str] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Answer:
        return Answer(status, dict(headers or {}), (dumps or json.dumps)(wire).encode("utf-8"))

    return SimpleNamespace(Response=response, json_response=json_response)


def registered_handler() -> Callable[..., Any]:
    """The route's own handler, registered against the recorded host registry shape."""

    routes = _Routes()
    server = host_prompt_server_module(routes)
    aiohttp = ModuleType("aiohttp")
    aiohttp.__dict__["web"] = _web()
    with patch.dict(sys.modules, {"server": server, "aiohttp": aiohttp}):
        with patch.object(route, "_ROUTE_REGISTERED", False, create=True):
            assert route.ensure_authoring_route_registered()
    assert len(routes) == 1
    assert routes[0].path == route.AUTHORING_ACTION_ROUTE
    return cast(Callable[..., Any], routes[0].handler)


def answer_to(
    asked: SimpleNamespace,
    *,
    raising: BaseException | None = None,
) -> Answer:
    """The route's answer to one request; `raising` is what the dispatch would raise."""

    handler = registered_handler()

    def dispatch(_action: dict[str, object]) -> object:
        assert raising is not None
        raise raising

    with (
        patch.object(route, "decode_authoring_action_json", lambda _data: {"action": "unknown"}),
        patch.object(route, "dispatch_authoring_action", dispatch),
    ):
        return cast(Answer, asyncio.run(handler(asked)))


def test_a_foreign_origin_is_refused_with_no_body() -> None:
    assert answer_to(request(origins=["http://foreign.example"])) == Answer(403, {}, b"")


def test_a_wrong_media_type_is_refused_with_no_body() -> None:
    assert answer_to(request(content_type="text/plain")) == Answer(415, {}, b"")


def test_a_declared_length_over_the_bound_is_refused_with_no_body() -> None:
    asked = request(content_length=MAX_AUTHORING_ACTION_BYTES + 1)
    assert answer_to(asked) == Answer(413, {}, b"")


def test_a_malformed_declared_length_is_refused_with_no_body() -> None:
    assert answer_to(request(content_length=-1)) == Answer(400, {}, b"")


def test_malformed_json_is_refused_with_no_body() -> None:
    handler = registered_handler()
    assert asyncio.run(handler(request(b"{not json"))) == Answer(400, {}, b"")


def test_a_full_worker_pool_is_refused_with_no_body() -> None:
    handler = registered_handler()

    async def full(_lane: str, _operation: object) -> object:
        raise RouteWorkerCapacityError("authoring")

    with patch.object(route, "offload_route_handler", full):
        assert asyncio.run(handler(request())) == Answer(503, {}, b"")


def test_an_unexpected_failure_is_refused_with_no_body() -> None:
    assert answer_to(request(), raising=RuntimeError("private detail")) == Answer(500, {}, b"")


def test_a_conflict_with_a_projection_answers_the_projection() -> None:
    projection: dict[str, object] = {"schema": "projection.example", "revision": 3}
    conflict = AuthoringWorkbenchError(409, "source_stale", projection)
    assert answer_to(request(), raising=conflict) == Answer(
        409, {}, json.dumps(projection).encode("utf-8")
    )


def test_a_conflict_without_a_projection_answers_no_body() -> None:
    conflict = AuthoringWorkbenchError(409, "source_stale")
    assert answer_to(request(), raising=conflict) == Answer(409, {}, b"")
