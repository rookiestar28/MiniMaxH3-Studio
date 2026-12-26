"""The reference-video conversion job: lifecycle, capacity, cancel, expiry, wire and routes."""

from __future__ import annotations

import asyncio
import json
import re
import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any, cast
from unittest.mock import patch

import pytest
from deployment_request_doubles import LOOPBACK_HOST, ListenerTransport

from comfyui_h3_context.adapters import (
    authoring_render_source as render_source,
)
from comfyui_h3_context.adapters import (
    comfyui_authoring_reference_conversion as routes_module,
)
from comfyui_h3_context.adapters import composition_root
from comfyui_h3_context.adapters.authoring_reference_conversion import (
    ReferenceConversionRegistry,
)
from comfyui_h3_context.adapters.authoring_source_binding import AuthoringSourceBindingError
from comfyui_h3_context.adapters.comfyui_authoring_workspace import AuthoringWorkbenchError
from comfyui_h3_context.core import authoring_reference_conversion_protocol as protocol
from comfyui_h3_context.core.authoring_reference_conversion_protocol import (
    ConversionProtocolError,
)
from scripts.hc_09_host_seam_test_double import host_prompt_server_module

WORKSPACE = "authoring-" + "a" * 32
OTHER = "authoring-" + "b" * 32


def test_the_editor_starts_a_job_for_every_refusal_a_job_answers() -> None:
    # A listed code the frontend does not start a job for would take the whole editor away again.
    contracts = Path(__file__).resolve().parents[1] / "frontend/src/contracts"
    source = (contracts / "referenceConversionCodec.ts").read_text(encoding="utf-8")
    block = source.split("REFERENCE_CONVERSION_TRIGGER_REFUSALS", 1)[1].split("]);", 1)[0]

    assert set(re.findall(r'"([a-z_]+)"', block)) == (
        protocol.CONVERSION_LISTED_SOURCE_CODES
        | protocol.CONVERSION_PROBE_CODES
        | {"reference_conversion_required"}
    )


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


class Workspace:
    """The registry seam: one projection per workspace and one binding stand-in each."""

    def __init__(self, sources: dict[str, tuple[str, ...]] | None = None) -> None:
        self.sources = sources or {}
        self.receipts: dict[str, SimpleNamespace] = {}
        self.listed: list[tuple[str, str]] = []
        #: Whether the registry can set a source aside; a clip using it, for one, says no.
        self.can_list = False

    def refuse_reference_source(
        self, handle: str, receipt: object, source_id: str, code: str
    ) -> bool:
        if not self.can_list:
            return False
        self.listed.append((source_id, code))
        return True

    def reference_conversion_inputs(self, handle: str) -> tuple[dict[str, object], Any]:
        if handle not in self.sources and handle != WORKSPACE:
            raise AuthoringWorkbenchError(404, "authoring_gone")
        ids = self.sources.get(handle, ("video_1",))
        receipt = self.receipts.setdefault(handle, SimpleNamespace(released=False))
        rows = [{"source_id": i, "admitted": True, "kind": "video"} for i in ids]
        rows.append({"source_id": "audio_1", "admitted": True, "kind": "audio"})
        return {"reference": {"sources": rows}}, receipt


class Claims:
    """A stand-in for `claim_render_source` that holds, reports and obeys the run's cancel."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.entered = threading.Event()
        self.release = threading.Event()
        self.reports: list[int] = []
        self.failure: BaseException | None = None
        self.failures: dict[str, BaseException] = {}
        #: What a claim interrupted by a cancel answers.
        self.cancelled_code = "source_timeout"
        self.hold = False

    def __call__(self, receipt: object, source_id: str, *, deadline: float) -> None:
        run = render_source._CONVERSION_RUN.get()
        assert run is not None, "a job claim must run inside a conversion run"
        self.calls.append(source_id)
        self.entered.set()
        for value in (2_500, 5_000, 4_000, 9_000):
            run.report(value)
            self.reports.append(value)
        failure = self.failures.get(source_id, self.failure)
        if failure is not None:
            raise failure
        if self.hold:
            deadline_at = time.monotonic() + 10
            while not self.release.is_set() and time.monotonic() < deadline_at:
                if run.cancellation.is_cancelled():
                    raise AuthoringSourceBindingError(self.cancelled_code)
                time.sleep(0.01)


_CLAIMS: list[Claims] = []


def _claim(receipt: object, source_id: str, *, deadline: float) -> None:
    """The claim the job's driver calls: the stand-in while a test holds one, else the real one."""

    if _CLAIMS:
        _CLAIMS[-1](receipt, source_id, deadline=deadline)
        return
    render_source.claim_render_source(cast("Any", receipt), source_id, deadline=deadline)


@pytest.fixture
def claims() -> Iterator[Claims]:
    value = Claims()
    _CLAIMS.append(value)
    try:
        yield value
    finally:
        _CLAIMS.clear()


def _registry(
    workspace: Workspace | None = None, clock: Clock | None = None
) -> ReferenceConversionRegistry:
    return ReferenceConversionRegistry(
        workspace or Workspace(),
        render_source.RenderSourceConversionDriver(_claim),
        clock=clock or Clock(),
    )


def _wait(registry: ReferenceConversionRegistry, handle: str, states: set[str]) -> dict[str, Any]:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        wire = cast("dict[str, Any]", registry.status(handle, WORKSPACE))
        if wire["state"] in states:
            return wire
        time.sleep(0.01)
    raise AssertionError("the job did not reach " + ",".join(sorted(states)))


def test_a_job_runs_queued_to_succeeded_with_monotone_progress(claims: Claims) -> None:
    registry = _registry(Workspace({WORKSPACE: ("video_1", "video_2")}))
    try:
        created = registry.create(WORKSPACE)
        assert created["state"] in {"queued", "running", "succeeded"}
        final = _wait(registry, cast("str", created["job_handle"]), {"succeeded"})
    finally:
        registry.close()

    assert claims.calls == ["video_1", "video_2"]
    assert final["progress_bp"] == 10_000
    assert (final["sources_done"], final["sources_total"], final["code"]) == (2, 2, None)
    assert set(final) == {
        "schema",
        "job_handle",
        "workspace_handle",
        "state",
        "progress_bp",
        "sources_done",
        "sources_total",
        "code",
    }


def test_progress_never_goes_backwards_and_never_reads_full_before_the_end(
    claims: Claims,
) -> None:
    claims.hold = True
    registry = _registry()
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        assert claims.entered.wait(5)
        seen: list[int] = []
        for _ in range(20):
            wire = registry.status(handle, WORKSPACE)
            seen.append(cast("int", wire["progress_bp"]))
            time.sleep(0.005)
        claims.release.set()
        _wait(registry, handle, {"succeeded"})
    finally:
        claims.release.set()
        registry.close()

    assert seen == sorted(seen)
    assert max(seen) == 9_000 and all(value < 10_000 for value in seen)


def test_create_returns_while_the_conversion_runs_and_every_call_stays_short(
    claims: Claims,
) -> None:
    # A conversion that takes minutes must not hold any request of the family.
    claims.hold = True
    registry = _registry()
    try:
        started = time.monotonic()
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        assert claims.entered.wait(5)
        registry.status(handle, WORKSPACE)
        registry.cancel(handle, WORKSPACE)
        elapsed = time.monotonic() - started
        _wait(registry, handle, {"cancelled"})
    finally:
        claims.release.set()
        registry.close()

    assert elapsed < 2.0


def test_cancel_stops_a_running_job_through_the_conversions_probe(claims: Claims) -> None:
    claims.hold = True
    registry = _registry()
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        assert claims.entered.wait(5)
        registry.cancel(handle, WORKSPACE)
        final = _wait(registry, handle, {"cancelled"})
    finally:
        claims.release.set()
        registry.close()

    assert final["code"] is None
    assert final["progress_bp"] < 10_000


def test_a_queued_job_is_cancelled_without_ever_starting(claims: Claims) -> None:
    claims.hold = True
    workspace = Workspace({WORKSPACE: ("video_1",), OTHER: ("video_9",)})
    registry = _registry(workspace)
    try:
        first = cast("str", registry.create(WORKSPACE)["job_handle"])
        assert claims.entered.wait(5)
        queued = registry.create(OTHER)
        assert queued["state"] == "queued"
        cancelled = registry.cancel(cast("str", queued["job_handle"]), OTHER)
        assert cancelled["state"] == "cancelled"
        claims.release.set()
        _wait(registry, first, {"succeeded"})
    finally:
        claims.release.set()
        registry.close()

    assert claims.calls == ["video_1"]


def test_one_conversion_runs_per_process_and_the_second_waits(claims: Claims) -> None:
    claims.hold = True
    workspace = Workspace({WORKSPACE: ("video_1",), OTHER: ("video_9",)})
    registry = _registry(workspace)
    try:
        registry.create(WORKSPACE)
        assert claims.entered.wait(5)
        second = registry.create(OTHER)
        time.sleep(0.1)
        assert registry.status(cast("str", second["job_handle"]), OTHER)["state"] == "queued"
        assert claims.calls == ["video_1"]
    finally:
        claims.release.set()
        registry.close()


def test_a_second_create_for_the_same_workspace_returns_the_live_job(claims: Claims) -> None:
    claims.hold = True
    registry = _registry()
    try:
        first = registry.create(WORKSPACE)
        assert claims.entered.wait(5)
        again = registry.create(WORKSPACE)
    finally:
        claims.release.set()
        registry.close()

    assert again["job_handle"] == first["job_handle"]
    assert claims.calls == ["video_1"]


def test_a_fifth_live_job_is_refused_and_a_finished_one_makes_room(claims: Claims) -> None:
    claims.hold = True
    workspaces = [f"authoring-{index:032x}" for index in range(1, 6)]
    registry = _registry(Workspace({name: ("video_1",) for name in workspaces}))
    try:
        for name in workspaces[:4]:
            registry.create(name)
        with pytest.raises(ConversionProtocolError) as refusal:
            registry.create(workspaces[4])
        assert (refusal.value.code, refusal.value.status) == ("resource_limit", 429)
        # A finished job is evicted for a new one.
        first_handle = next(iter(registry._jobs))
        registry.cancel(first_handle, registry._jobs[first_handle].workspace)
        claims.release.set()
        # A running job keeps its slot until its worker stops: cancel() only asks it to.
        deadline = time.monotonic() + 10
        while registry._jobs[first_handle].state not in protocol.CONVERSION_FINAL_STATES:
            assert time.monotonic() < deadline, "the cancelled job did not stop"
            time.sleep(0.01)
        registry.create(workspaces[4])
        assert len(registry._jobs) <= protocol.MAX_KEPT_JOBS
    finally:
        claims.release.set()
        registry.close()


def test_a_finished_job_expires_after_fifteen_minutes(claims: Claims) -> None:
    clock = Clock()
    registry = _registry(clock=clock)
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        _wait(registry, handle, {"succeeded"})
        clock.now += protocol.JOB_TTL_SECONDS - 1
        assert registry.status(handle, WORKSPACE)["state"] == "succeeded"
        clock.now += 2
        with pytest.raises(ConversionProtocolError) as gone:
            registry.status(handle, WORKSPACE)
    finally:
        registry.close()

    assert gone.value.code == "unavailable"


def test_a_released_workspace_cancels_its_job(claims: Claims) -> None:
    claims.hold = True
    workspace = Workspace()
    registry = _registry(workspace)
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        assert claims.entered.wait(5)
        workspace.receipts[WORKSPACE].released = True
        final = _wait(registry, handle, {"cancelled"})
    finally:
        claims.release.set()
        registry.close()

    assert final["code"] is None


def test_a_job_over_its_cap_fails_with_a_timeout_code(claims: Claims) -> None:
    claims.hold = True
    clock = Clock()
    registry = _registry(clock=clock)
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        assert claims.entered.wait(5)
        clock.now += protocol.JOB_CAP_SECONDS + 1
        final = _wait(registry, handle, {"failed"})
    finally:
        claims.release.set()
        registry.close()

    assert final["code"] == "source_timeout"


@pytest.mark.parametrize(
    ("raised", "published"),
    [
        (AuthoringSourceBindingError("reference_too_long"), "reference_too_long"),
        (AuthoringSourceBindingError("reference_copy_too_large"), "reference_copy_too_large"),
        (AuthoringSourceBindingError("reference_conversion_failed"), "reference_conversion_failed"),
        (AuthoringSourceBindingError("some_private_code"), "reference_conversion_failed"),
        (RuntimeError("C:/private/path/clip.mov exploded"), "reference_conversion_failed"),
    ],
    ids=["too-long", "copy-too-large", "failed", "unknown-code", "unexpected"],
)
def test_a_failed_job_carries_only_a_closed_code(
    claims: Claims, raised: BaseException, published: str
) -> None:
    claims.failure = raised
    registry = _registry()
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        final = _wait(registry, handle, {"failed"})
    finally:
        registry.close()

    assert final["code"] == published
    assert "private" not in json.dumps(final) and "exploded" not in json.dumps(final)


def test_a_job_lists_the_files_it_can_never_use_and_converts_the_rest(claims: Claims) -> None:
    claims.failures = {
        "video_1": AuthoringSourceBindingError("reference_colour_unsupported"),
        # A probe code is never a listed reason: the file reads as a failed conversion.
        "video_3": AuthoringSourceBindingError("video_facts_unsupported"),
    }
    workspace = Workspace({WORKSPACE: ("video_1", "video_2", "video_3")})
    workspace.can_list = True
    registry = _registry(workspace)
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        final = _wait(registry, handle, {"succeeded", "failed"})
    finally:
        registry.close()

    assert claims.calls == ["video_1", "video_2", "video_3"]
    assert (final["state"], final["code"]) == ("succeeded", None)
    assert (final["sources_done"], final["sources_total"], final["progress_bp"]) == (3, 3, 10_000)
    assert workspace.listed == [
        ("video_1", "reference_colour_unsupported"),
        ("video_3", "reference_conversion_failed"),
    ]


@pytest.mark.parametrize("code", ["source_timeout", "adapter_unavailable", "source_stale"])
def test_a_refusal_that_is_not_about_one_file_still_fails_the_job(
    claims: Claims, code: str
) -> None:
    claims.failures = {"video_1": AuthoringSourceBindingError(code)}
    workspace = Workspace({WORKSPACE: ("video_1", "video_2")})
    workspace.can_list = True
    registry = _registry(workspace)
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        final = _wait(registry, handle, {"succeeded", "failed"})
    finally:
        registry.close()

    assert (final["state"], final["code"]) == ("failed", code)
    assert workspace.listed == [] and claims.calls == ["video_1"]


def test_an_unexpected_error_fails_the_job_and_lists_nothing(claims: Claims) -> None:
    claims.failures = {"video_1": RuntimeError("C:/private/path/clip.mov exploded")}
    workspace = Workspace({WORKSPACE: ("video_1", "video_2")})
    workspace.can_list = True
    registry = _registry(workspace)
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        final = _wait(registry, handle, {"succeeded", "failed"})
    finally:
        registry.close()

    assert (final["state"], final["code"]) == ("failed", "reference_conversion_failed")
    assert workspace.listed == []


def test_a_cancelled_job_lists_nothing(claims: Claims) -> None:
    claims.hold = True
    claims.cancelled_code = "video_facts_unsupported"
    workspace = Workspace()
    workspace.can_list = True
    registry = _registry(workspace)
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        assert claims.entered.wait(5)
        registry.cancel(handle, WORKSPACE)
        final = _wait(registry, handle, {"cancelled", "succeeded", "failed"})
    finally:
        claims.release.set()
        registry.close()

    assert final["state"] == "cancelled" and workspace.listed == []


def test_another_workspace_cannot_read_or_cancel_a_job(claims: Claims) -> None:
    claims.hold = True
    registry = _registry(Workspace({WORKSPACE: ("video_1",), OTHER: ("video_9",)}))
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        for operation in (registry.status, registry.cancel):
            with pytest.raises(ConversionProtocolError) as refusal:
                operation(handle, OTHER)
            assert refusal.value.code == "unavailable"
    finally:
        claims.release.set()
        registry.close()


def test_create_for_an_unknown_workspace_starts_no_job(claims: Claims) -> None:
    registry = _registry(Workspace({OTHER: ("video_9",)}))
    try:
        with pytest.raises(AuthoringWorkbenchError):
            registry.create("authoring-" + "c" * 32)
        assert registry._jobs == {}
    finally:
        registry.close()


def test_close_cancels_a_running_job_and_waits_for_it(claims: Claims) -> None:
    claims.hold = True
    registry = _registry()
    handle = cast("str", registry.create(WORKSPACE)["job_handle"])
    assert claims.entered.wait(5)

    registry.close()

    assert registry._jobs[handle].state == "cancelled"
    with pytest.raises(ConversionProtocolError) as late:
        registry.create(OTHER)
    assert late.value.code == "runtime_unavailable"


def test_the_job_claims_only_the_admitted_non_audio_sources(claims: Claims) -> None:
    registry = _registry(Workspace({WORKSPACE: ("video_1", "image_1")}))
    try:
        handle = cast("str", registry.create(WORKSPACE)["job_handle"])
        _wait(registry, handle, {"succeeded"})
    finally:
        registry.close()

    assert claims.calls == ["video_1", "image_1"]


# -- the wire ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"[]",
        b"{",
        b"\xff",
        b'{"schema":"x","schema":"y"}',
        json.dumps({"schema": protocol.CONVERSION_REQUEST_SCHEMA}).encode(),
        json.dumps(
            {"schema": protocol.CONVERSION_REQUEST_SCHEMA, "workspace_handle": WORKSPACE, "x": 1}
        ).encode(),
        json.dumps({"schema": "other", "workspace_handle": WORKSPACE}).encode(),
        json.dumps(
            {"schema": protocol.CONVERSION_REQUEST_SCHEMA, "workspace_handle": "bad"}
        ).encode(),
        b"x" * (protocol.CONVERSION_REQUEST_BYTES + 1),
    ],
)
def test_the_request_decoder_is_closed(body: bytes) -> None:
    with pytest.raises(ConversionProtocolError) as refusal:
        protocol.decode_conversion_create_json(body)
    assert refusal.value.code == "invalid_request"


def test_the_request_and_cancel_decoders_accept_exactly_their_schema() -> None:
    create = json.dumps(
        {"schema": protocol.CONVERSION_REQUEST_SCHEMA, "workspace_handle": WORKSPACE}
    ).encode()
    cancel = json.dumps(
        {"schema": protocol.CONVERSION_CANCEL_SCHEMA, "workspace_handle": WORKSPACE}
    ).encode()

    assert protocol.decode_conversion_create_json(create) == WORKSPACE
    assert protocol.decode_conversion_cancel_json(cancel) == WORKSPACE
    with pytest.raises(ConversionProtocolError):
        protocol.decode_conversion_create_json(cancel)
    with pytest.raises(ConversionProtocolError):
        protocol.decode_conversion_cancel_json(create)


@pytest.mark.parametrize(
    "fields",
    [
        {"state": "bogus"},
        {"progress_bp": 10_001},
        {"progress_bp": 10_000, "state": "running"},
        {"state": "succeeded", "progress_bp": 9_999},
        {"state": "failed", "code": None},
        {"state": "running", "code": "reference_too_long"},
        {"state": "failed", "code": "a_path_like_code"},
        {"sources_done": 2, "sources_total": 1},
    ],
)
def test_the_status_wire_refuses_an_inconsistent_body(fields: dict[str, object]) -> None:
    base: dict[str, Any] = {
        "job_handle": "arc_" + "A" * 22,
        "workspace_handle": WORKSPACE,
        "state": "running",
        "progress_bp": 100,
        "sources_done": 0,
        "sources_total": 1,
        "code": None,
    }
    base.update(fields)
    with pytest.raises(ConversionProtocolError):
        protocol.conversion_status_wire(**base)


# -- the routes -------------------------------------------------------------------------------


class _Routes(list[SimpleNamespace]):
    def _add(self, method: str, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        def decorate(handler: Callable[..., Any]) -> Callable[..., Any]:
            self.append(SimpleNamespace(method=method, path=path, handler=handler))
            return handler

        return decorate

    def post(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._add("POST", path)

    def get(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._add("GET", path)


class _Content:
    def __init__(self, body: bytes) -> None:
        self._body = body
        self._done = False

    async def read(self, _limit: int) -> bytes:
        if self._done:
            return b""
        self._done = True
        return self._body


class _Headers:
    def __init__(self, origins: list[str], fetch_sites: list[str] | None = None) -> None:
        self._origins = origins
        self._fetch_sites = fetch_sites or []

    def getall(self, name: str, default: list[str]) -> list[str]:
        if name == "Host":
            return [LOOPBACK_HOST]
        if name == "Sec-Fetch-Site":
            return self._fetch_sites or default
        return self._origins if name == "Origin" else default


class _Query(dict[str, str]):
    def getall(self, name: str, default: list[str]) -> list[str]:
        return [self[name]] if name in self else default


def _request(
    method: str,
    *,
    body: bytes = b"",
    query: dict[str, str] | None = None,
    handle: str | None = None,
    origins: list[str] | None = None,
    fetch_sites: list[str] | None = None,
    content_type: str = "application/json",
) -> SimpleNamespace:
    return SimpleNamespace(
        method=method,
        content_type=content_type,
        content_length=len(body),
        content=_Content(body),
        can_read_body=bool(body),
        headers=_Headers(["http://127.0.0.1:8188"] if origins is None else origins, fetch_sites),
        transport=ListenerTransport(),
        query=_Query(query or {}),
        match_info={"handle": handle} if handle is not None else {},
    )


def _registered() -> dict[tuple[str, str], Callable[..., Any]]:
    routes = _Routes()
    server = host_prompt_server_module(routes)
    aiohttp = ModuleType("aiohttp")
    aiohttp.__dict__["web"] = SimpleNamespace(
        json_response=lambda value, status=200, **_k: SimpleNamespace(status=status, body=value),
        Response=lambda status=200, **_k: SimpleNamespace(status=status, body=None),
    )
    with patch.dict(sys.modules, {"server": server, "aiohttp": aiohttp}):
        assert routes_module.ensure_authoring_reference_conversion_routes_registered()
        assert routes_module.ensure_authoring_reference_conversion_routes_registered()
    assert len(routes) == 3
    return {(row.method, row.path): row.handler for row in routes}


def test_the_three_routes_are_owned_same_origin_and_closed(claims: Claims) -> None:
    claims.hold = True
    registry = _registry()
    table = _registered()
    base = protocol.CONVERSION_JOB_PATH
    create = table[("POST", base)]
    status = table[("GET", base + "/{handle}")]
    cancel = table[("POST", base + "/{handle}/cancel")]
    body = json.dumps(
        {"schema": protocol.CONVERSION_REQUEST_SCHEMA, "workspace_handle": WORKSPACE}
    ).encode()
    cancel_body = json.dumps(
        {"schema": protocol.CONVERSION_CANCEL_SCHEMA, "workspace_handle": WORKSPACE}
    ).encode()

    async def exercise() -> None:
        with composition_root.substituted(
            composition_root.AUTHORING_REFERENCE_CONVERSION, registry
        ):
            foreign = await create(_request("POST", body=body, origins=[]))
            assert foreign.status == 403
            wrong_type = await create(_request("POST", body=body, content_type="text/plain"))
            assert wrong_type.status == 415
            bad = await create(_request("POST", body=b"{"))
            assert (bad.status, bad.body["code"]) == (400, "invalid_request")
            with_query = await create(_request("POST", body=body, query={"x": "1"}))
            assert with_query.status == 400

            created = await create(_request("POST", body=body))
            assert created.status == 200
            assert created.body["schema"] == protocol.CONVERSION_STATUS_SCHEMA
            handle = created.body["job_handle"]

            read = await status(
                _request("GET", query={"workspace_handle": WORKSPACE}, handle=handle)
            )
            assert read.status == 200 and read.body["job_handle"] == handle
            wrong_query = await status(
                _request("GET", query={"workspace_handle": WORKSPACE, "x": "1"}, handle=handle)
            )
            assert wrong_query.status == 400
            foreign_read = await status(
                _request("GET", query={"workspace_handle": OTHER}, handle=handle)
            )
            assert (foreign_read.status, foreign_read.body["code"]) == (404, "unavailable")
            bad_handle = await status(
                _request("GET", query={"workspace_handle": WORKSPACE}, handle="x")
            )
            assert bad_handle.status == 400

            cancelled = await cancel(_request("POST", body=cancel_body, handle=handle))
            assert cancelled.status == 200
            claims.release.set()

    try:
        asyncio.run(exercise())
    finally:
        claims.release.set()
        registry.close()


def test_the_status_get_answers_an_absent_origin_but_refuses_a_foreign_one(
    claims: Claims,
) -> None:
    # The status GET is the one member of the conversion routes that a same-origin fetch reaches
    # without an Origin header; it must stay read-only and still refuse a foreign caller.
    claims.hold = True
    registry = _registry()
    table = _registered()
    status = table[("GET", protocol.CONVERSION_JOB_PATH + "/{handle}")]
    query = {"workspace_handle": WORKSPACE}

    async def exercise() -> None:
        with composition_root.substituted(
            composition_root.AUTHORING_REFERENCE_CONVERSION, registry
        ):
            handle = cast("str", registry.create(WORKSPACE)["job_handle"])
            before = dict(registry._jobs)
            absent = await status(_request("GET", query=query, handle=handle, origins=[]))
            assert (absent.status, absent.body["job_handle"]) == (200, handle)
            for origins, sites in (
                (["http://foreign.invalid"], None),
                (["http://127.0.0.1:8188", "http://foreign.invalid"], None),
                ([], ["cross-site"]),
            ):
                refused = await status(
                    _request("GET", query=query, handle=handle, origins=origins, fetch_sites=sites)
                )
                assert refused.status == 403
                assert refused.body is None or set(refused.body) <= {"schema", "code"}
            # Reading starts and removes no job. The job itself runs on its own clock, so only
            # the set of jobs is compared, never a progress value.
            assert dict(registry._jobs) == before and len(before) == 1
            claims.release.set()

    try:
        asyncio.run(exercise())
    finally:
        claims.release.set()
        registry.close()


def test_a_workspace_that_is_gone_is_not_found_on_create(claims: Claims) -> None:
    registry = _registry(Workspace({OTHER: ("video_9",)}))
    table = _registered()
    body = json.dumps(
        {"schema": protocol.CONVERSION_REQUEST_SCHEMA, "workspace_handle": "authoring-" + "c" * 32}
    ).encode()

    async def exercise() -> None:
        with composition_root.substituted(
            composition_root.AUTHORING_REFERENCE_CONVERSION, registry
        ):
            answer = await table[("POST", protocol.CONVERSION_JOB_PATH)](
                _request("POST", body=body)
            )
            assert (answer.status, answer.body["code"]) == (404, "unavailable")

    try:
        asyncio.run(exercise())
    finally:
        registry.close()


def test_the_generated_schemas_match_the_closed_wire() -> None:
    from jsonschema import Draft202012Validator

    from scripts.authoring_reference_conversion_schemas import (
        REQUEST_NAME,
        ROOT,
        STATUS_NAME,
        conversion_wire_schemas,
    )

    schemas = conversion_wire_schemas()
    for name, schema in schemas.items():
        on_disk = (ROOT / "governance" / "contracts" / name).read_text(encoding="utf-8")
        assert json.loads(on_disk) == schema
        Draft202012Validator.check_schema(schema)
    requests = Draft202012Validator(schemas[REQUEST_NAME])
    workspace = "authoring-" + "a" * 32
    for body_schema in (protocol.CONVERSION_REQUEST_SCHEMA, protocol.CONVERSION_CANCEL_SCHEMA):
        assert requests.is_valid({"schema": body_schema, "workspace_handle": workspace})
        assert not requests.is_valid({"schema": body_schema, "workspace_handle": workspace + "\n"})
        assert not requests.is_valid({"schema": body_schema})
    statuses = Draft202012Validator(schemas[STATUS_NAME])

    def status(state: str, progress: int, code: str | None) -> dict[str, object]:
        return protocol.conversion_status_wire(
            job_handle="arc_" + "A" * 22,
            workspace_handle=workspace,
            state=state,
            progress_bp=progress,
            sources_done=1 if state == "succeeded" else 0,
            sources_total=1,
            code=code,
        )

    for wire in (
        status("queued", 0, None),
        status("running", 5000, None),
        status("succeeded", 10_000, None),
        status("failed", 100, "reference_too_long"),
        status("cancelled", 100, None),
    ):
        assert statuses.is_valid(wire)
    # The schema refuses the same shapes the wire builder refuses.
    assert not statuses.is_valid({**status("running", 5000, None), "progress_bp": 10_000})
    assert not statuses.is_valid({**status("running", 5000, None), "code": "reference_too_long"})
    assert not statuses.is_valid({**status("failed", 100, "reference_too_long"), "code": None})
    for code in protocol._ERROR_STATUSES:
        assert statuses.is_valid({"schema": protocol.CONVERSION_ERROR_SCHEMA, "code": code})
    assert not statuses.is_valid({"schema": protocol.CONVERSION_ERROR_SCHEMA, "code": "teapot"})
