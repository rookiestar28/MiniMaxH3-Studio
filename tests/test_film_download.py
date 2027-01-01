"""Saving the assembled film: authority, projection, admission and the real HTTP edge.

The publication fixture runs the real registry, assembly publication and private reconstruction
store; only the codec and the host are stand-ins. The routes are served by a real aiohttp listener.
"""

from __future__ import annotations

import asyncio
import hashlib
import sys
import threading
import time
from collections.abc import Awaitable, Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import pytest
import test_production_import as production_import
from test_production_import import (
    _assemble_action,
    _assembly_read,
    _assembly_ready_sequence,
    _assembly_store_backed_publication,
    _Materializer,
    _request,
)

from comfyui_h3_context.adapters import comfyui_film_download as routes_module
from comfyui_h3_context.adapters import comfyui_media_preview as preview_routes
from comfyui_h3_context.adapters import comfyui_production_workspace as subject
from comfyui_h3_context.adapters import film_download_authority as authority_module
from comfyui_h3_context.adapters.av_reconstruction_media import AVMediaAdapterError
from comfyui_h3_context.adapters.av_reconstruction_pipeline import _output_handle
from comfyui_h3_context.adapters.av_reconstruction_store import AVStoreError
from comfyui_h3_context.adapters.comfyui_media_preview import (
    MEDIA_PREVIEW_REQUEST_SCHEMA,
    MEDIA_PREVIEW_ROUTE,
    ensure_media_preview_route_registered,
)
from comfyui_h3_context.adapters.comfyui_production_workspace import (
    PRODUCTION_ACTION_SCHEMA,
    ProductionWorkbenchError,
    ProductionWorkspaceRegistry,
)
from comfyui_h3_context.adapters.film_download_authority import FilmDownloadSource
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.core.production_import import ProductionAutomaticPlanAuthorityV2
from comfyui_h3_context.core.production_workbench import (
    ProductionWorkbenchProjection,
    ProductionWorkbenchProjectionError,
)

#: Captured before any test patches the module attribute the publication looks up.
_REGISTER_ROUTES = routes_module.ensure_film_download_route_registered
_BODY = b"bounded-reconstruction-output"


@dataclass
class Film:
    registry: ProductionWorkspaceRegistry
    projection: ProductionWorkbenchProjection
    source: FilmDownloadSource
    scratch: Path
    receipt: Path
    member: Path

    @property
    def handle(self) -> str:
        return self.projection.workspace_handle

    def identity(self, **changes: object) -> dict[str, object]:
        body: dict[str, object] = {
            "schema": routes_module.FILM_DOWNLOAD_REQUEST_SCHEMA,
            "workspace_handle": self.projection.workspace_handle,
            "expected_workspace_revision": self.projection.workspace_revision,
            "expected_workspace_fingerprint": self.projection.workspace_fingerprint,
            "output_handle": self.source.opaque_output_handle,
        }
        body.update(changes)
        return body

    def admit(self, **changes: object) -> FilmDownloadSource:
        identity = self.identity(**changes)
        return self.registry.admit_film_download_source(
            workspace_handle=cast(str, identity["workspace_handle"]),
            expected_workspace_revision=cast(int, identity["expected_workspace_revision"]),
            expected_workspace_fingerprint=cast(str, identity["expected_workspace_fingerprint"]),
            output_handle=cast(str, identity["output_handle"]),
        )

    def scratch_entries(self) -> list[str]:
        return sorted(item.name for item in self.scratch.iterdir())


def _assemble(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, routes: bool
) -> tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection]:
    monkeypatch.setattr(routes_module, "ensure_film_download_route_registered", lambda: routes)
    registry, ready, callbacks, _receipts = _assembly_store_backed_publication(
        tmp_path, monkeypatch
    )
    registry.dispatch(_assemble_action(ready, "request.film.assemble"))
    callbacks.pop()()
    projection = _assembly_read(registry, ready)
    assert projection.assembly.state == "succeeded"
    monkeypatch.setattr(subject, "_registry", lambda: registry)
    return registry, projection


def _publish(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Film:
    registry, projection = _assemble(tmp_path, monkeypatch, routes=True)
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    source = registry._entries[projection.workspace_handle].accepted_authorities.film_download
    assert source is not None
    source._adapter._scratch_root = scratch.resolve()
    return Film(
        registry,
        projection,
        source,
        scratch,
        source._store._receipt_path(source._receipt.transaction_id),
        source._store._member_path(source._native_output_handle),
    )


def _action(film: Film, action: str, request_id: str, **payload: object) -> Any:
    return film.registry.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": request_id,
            "action": action,
            "payload": {
                "workspace_handle": film.handle,
                "expected_workspace_revision": film.projection.workspace_revision,
                "expected_workspace_fingerprint": film.projection.workspace_fingerprint,
                **payload,
            },
        }
    )


def _refused(film: Film, code: str, status: int, **changes: object) -> None:
    with pytest.raises(ProductionWorkbenchError) as caught:
        film.admit(**changes)
    assert (caught.value.code, caught.value.status) == (code, status)


def test_an_assembled_film_is_offered_and_resolves_only_by_its_exact_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)
    aggregate = [row for row in film.projection.outputs if row.segment_id is None]
    assert len(aggregate) == 1
    assert aggregate[0].output_handle == film.source.opaque_output_handle
    assert "download_film" in film.projection.allowed_actions
    assert film.admit() is film.source
    assert film.source.byte_length == len(_BODY)

    segment = next(row for row in film.projection.outputs if row.segment_id is not None)
    _refused(film, "film_output_unknown", 404, output_handle=segment.output_handle)
    _refused(film, "film_output_unknown", 404, output_handle="out_" + "0" * 40)
    revision = film.projection.workspace_revision
    _refused(film, "stale_workspace", 409, expected_workspace_revision=revision + 1)
    _refused(film, "stale_workspace", 409, expected_workspace_fingerprint="sha256:" + "0" * 64)
    _refused(film, "workspace_unavailable", 404, workspace_handle="pw_" + "0" * 32)

    assert film.registry._lock.acquire(blocking=False)
    try:
        worker: list[object] = []
        thread = threading.Thread(target=lambda: worker.append(_status_of(lambda: film.admit())))
        thread.start()
        thread.join(timeout=5)
        assert worker == [("workspace_busy", 423)]
    finally:
        film.registry._lock.release()


def _status_of(call: Callable[[], object]) -> object:
    try:
        call()
    except ProductionWorkbenchError as exc:
        return exc.code, exc.status
    return None


def test_a_selection_change_keeps_the_film_and_a_changed_project_drops_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)
    first = film.projection.segments[0].segment_id
    selected = _action(film, "set_selection", "request.film.select", segment_ids=[first])
    film.projection = selected.projection
    assert "download_film" in film.projection.allowed_actions
    assert film.admit() is film.source

    deleted = _action(film, "delete_segment", "request.film.delete", segment_id=first)
    film.projection = deleted.projection
    assert "download_film" not in film.projection.allowed_actions
    _refused(film, "film_unavailable", 422)

    _action(film, "release_workspace", "request.film.release")
    _refused(film, "workspace_gone", 410)


def test_without_its_routes_a_film_has_no_action_and_the_assembly_still_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _registry, projection = _assemble(tmp_path, monkeypatch, routes=False)
    assert "download_film" not in projection.allowed_actions
    assert any(row.segment_id is None for row in projection.outputs)


def test_a_film_authority_cannot_follow_a_different_assembly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)
    authorities = film.registry._entries[film.handle].accepted_authorities
    other = replace(
        film.source,
        receipt_fingerprint="sha256:" + "0" * 64,
        _token=authority_module._FACTORY_TOKEN,
    )
    for changes in ({"film_download": other}, {"assembly_execution": None}):
        with pytest.raises(TypeError, match="film download authority"):
            replace(authorities, **changes)
    with pytest.raises(TypeError, match="factory"):
        replace(film.source, byte_length=1, _token=None)


def test_a_projection_refuses_the_action_without_a_ready_film_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _registry, ready, _callbacks, _receipts = _assembly_store_backed_publication(
        tmp_path, monkeypatch
    )
    assert all(row.segment_id is not None for row in ready.outputs)
    assert "download_film" not in ready.allowed_actions
    with pytest.raises(ProductionWorkbenchProjectionError, match="invalid_film_download"):
        replace(ready, allowed_actions=(*ready.allowed_actions, "download_film"))


async def _serve(scenario: Callable[[Any, str], Awaitable[None]]) -> None:
    web = pytest.importorskip("aiohttp.web")
    utilities = pytest.importorskip("aiohttp.test_utils")
    from scripts.host_seam_test_double import host_prompt_server_module

    table = web.RouteTableDef()
    with patch.dict(
        sys.modules,
        {"server": host_prompt_server_module(table), "aiohttp": sys.modules["aiohttp"]},
    ):
        assert _REGISTER_ROUTES()
        assert _REGISTER_ROUTES()
    assert [(route.method, route.path) for route in table] == [
        ("POST", routes_module.FILM_DOWNLOAD_ROUTE),
        ("GET", routes_module.FILM_ROUTE),
    ]
    app = web.Application()
    app.add_routes(table)
    client = utilities.TestClient(utilities.TestServer(app))
    await client.start_server()
    try:
        await scenario(client, f"http://{client.host}:{client.port}")
    finally:
        await client.close()


def _url(film: Film, **changes: object) -> tuple[str, dict[str, str]]:
    identity = film.identity(**changes)
    path = routes_module.FILM_ROUTE.format(output_handle=identity.pop("output_handle"))
    del identity["schema"]
    return path, {key: str(value) for key, value in identity.items()}


async def _until_idle(film: Film) -> None:
    deadline = time.monotonic() + 10
    while routes_module._DOWNLOAD_CLAIM.locked() or film.scratch_entries():
        assert time.monotonic() < deadline, "the download kept its slot or its scratch copy"
        await asyncio.sleep(0.01)


def test_the_check_and_the_download_send_exactly_the_stored_film(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)
    now = [1_000.0]
    film.registry._clock = lambda: now[0]
    entry = film.registry._entries[film.handle]
    entry.touched_at = now[0]

    async def scenario(client: Any, origin: str) -> None:
        now[0] = 1_100.0
        stale = film.identity(expected_workspace_revision=999)
        response = await client.post(
            routes_module.FILM_DOWNLOAD_ROUTE, json=stale, headers={"Origin": origin}
        )
        assert response.status == 409
        assert await response.read() == b""
        assert entry.touched_at == 1_000.0, "a refused check is not activity"

        response = await client.post(
            routes_module.FILM_DOWNLOAD_ROUTE, json=film.identity(), headers={"Origin": origin}
        )
        assert response.status == 204
        assert entry.touched_at == 1_100.0

        now[0] = 1_200.0
        path, query = _url(film)
        response = await client.get(path, params=query, headers={"Range": "bytes=0-3"})
        assert response.status == 200
        body = await response.read()
        assert body == _BODY
        receipt = film.source._receipt
        assert "sha256:" + hashlib.sha256(body).hexdigest() == (
            receipt.outputs[0].content_fingerprint
        )
        assert response.headers["Content-Type"] == "video/mp4"
        assert response.headers["Content-Length"] == str(len(_BODY))
        assert response.headers["Content-Disposition"] == 'attachment; filename="h3-film.mp4"'
        assert response.headers["Cache-Control"] == "private, no-store"
        assert response.headers["X-Content-Type-Options"] == "nosniff"
        assert response.headers["Referrer-Policy"] == "no-referrer"
        assert "Accept-Ranges" not in response.headers
        assert entry.touched_at == 1_100.0, "the download itself is not activity"
        await _until_idle(film)

    asyncio.run(_serve(scenario))


def test_the_routes_refuse_foreign_malformed_and_head_requests(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)

    async def scenario(client: Any, origin: str) -> None:
        check = routes_module.FILM_DOWNLOAD_ROUTE
        path, query = _url(film)
        foreign = {"Origin": "http://foreign.invalid"}
        assert (await client.post(check, json=film.identity(), headers=foreign)).status == 403
        assert (await client.post(check, json=film.identity())).status == 403
        assert (await client.get(path, params=query, headers=foreign)).status == 403
        cross = {"Sec-Fetch-Site": "cross-site"}
        assert (await client.get(path, params=query, headers=cross)).status == 403
        assert (await client.head(path, params=query)).status == 405

        own = {"Origin": origin}
        preview_schema = film.identity(schema="h3.context.production.media_preview.request.v1")
        assert (await client.post(check, json=preview_schema, headers=own)).status == 400
        extra = film.identity(extra=1)
        assert (await client.post(check, json=extra, headers=own)).status == 400
        segment = next(row for row in film.projection.outputs if row.segment_id is not None)
        other = film.identity(output_handle=segment.output_handle)
        assert (await client.post(check, json=other, headers=own)).status == 404

        for params in (
            {**query, "extra": "1"},
            {key: value for key, value in query.items() if key != "workspace_handle"},
            {**query, "expected_workspace_revision": "01"},
            {**query, "expected_workspace_revision": "-1"},
            [*query.items(), ("workspace_handle", query["workspace_handle"])],
        ):
            assert (await client.get(path, params=params)).status == 400, params
        other_path, other_query = _url(film, output_handle=segment.output_handle)
        assert (await client.get(other_path, params=other_query)).status == 404
        assert (
            await client.get(path, params={**query, "expected_workspace_revision": "999"})
        ).status == 409
        assert (await client.get(path, params=query, data=b"x")).status == 400
        assert not routes_module._DOWNLOAD_CLAIM.locked()
        assert film.scratch_entries() == []

    asyncio.run(_serve(scenario))


@pytest.mark.parametrize(
    ("damage", "check_status", "download_status"),
    [
        ("member_removed", 410, 410),
        ("receipt_removed", 410, 410),
        ("member_altered", 204, 422),
        ("no_room", 422, 422),
        ("copy_fails", 204, 422),
        ("over_the_bound", 204, 422),
        ("busy", 423, 423),
    ],
)
def test_a_film_that_cannot_be_sent_is_refused_without_any_byte(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    damage: str,
    check_status: int,
    download_status: int,
) -> None:
    film = _publish(tmp_path, monkeypatch)
    if damage == "member_removed":
        film.member.unlink()
    elif damage == "receipt_removed":
        film.receipt.unlink()
    elif damage == "member_altered":
        film.member.write_bytes(_BODY[:-1] + b"X")
    elif damage == "no_room":
        monkeypatch.setattr(film.source._adapter.__class__, "film_scratch_has_room", _no_room)
    elif damage == "copy_fails":

        def fail(_self: object) -> object:
            raise AVMediaAdapterError("preview_copy_unavailable")

        monkeypatch.setattr(film.source._adapter.__class__, "create_film_lease", fail)
    elif damage == "over_the_bound":
        monkeypatch.setattr(authority_module, "MAX_FILM_DOWNLOAD_BYTES", len(_BODY) - 1)
    entry = film.registry._entries[film.handle]
    film.registry._clock = lambda: 2_000.0
    entry.touched_at = 1_999.0

    async def scenario(client: Any, origin: str) -> None:
        if damage == "busy":
            assert routes_module._DOWNLOAD_CLAIM.acquire(blocking=False)
        try:
            response = await client.post(
                routes_module.FILM_DOWNLOAD_ROUTE,
                json=film.identity(),
                headers={"Origin": origin},
            )
            assert response.status == check_status
            assert entry.touched_at == (2_000.0 if check_status == 204 else 1_999.0)
            path, query = _url(film)
            response = await client.get(path, params=query)
            assert response.status == download_status
            assert await response.read() == b""
            assert "Content-Disposition" not in response.headers
        finally:
            if damage == "busy":
                routes_module._DOWNLOAD_CLAIM.release()
        await _until_idle(film)

    asyncio.run(_serve(scenario))


def _no_room(_self: object, _byte_length: int) -> bool:
    return False


def test_an_abandoned_download_frees_its_slot_and_leaves_no_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)
    monkeypatch.setattr(routes_module, "_CHUNK_BYTES", 1)
    read = routes_module._read_chunk
    copies: list[int] = []

    def slow(path: Path, offset: int) -> bytes:
        copies.append(len(film.scratch_entries()))
        time.sleep(0.05)
        return read(path, offset)

    monkeypatch.setattr(routes_module, "_read_chunk", slow)

    async def scenario(client: Any, origin: str) -> None:
        path, query = _url(film)
        response = await client.get(path, params=query)
        assert response.status == 200
        assert await response.content.read(1) == _BODY[:1]
        second = await client.get(path, params=query)
        assert second.status == 423
        response.close()
        await _until_idle(film)
        assert copies and set(copies) == {1}, "the copy was not held while it was being sent"
        assert len(copies) < len(_BODY), "an abandoned download kept sending"

    asyncio.run(_serve(scenario))


@pytest.mark.parametrize("worker_stopped", [False, True], ids=["worker", "stopped-worker"])
def test_a_cancelled_handler_frees_its_slot_and_leaves_no_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, worker_stopped: bool
) -> None:
    film = _publish(tmp_path, monkeypatch)
    monkeypatch.setattr(routes_module, "_CHUNK_BYTES", 1)
    read = routes_module._read_chunk
    stream = routes_module._stream
    handlers: list[asyncio.Task[Any]] = []

    def slow(path: Path, offset: int) -> bytes:
        time.sleep(0.05)
        return read(path, offset)

    async def recording(request: Any, lease: Any, byte_length: int) -> Any:
        handler = asyncio.current_task()
        assert handler is not None
        handlers.append(handler)
        return await stream(request, lease, byte_length)

    monkeypatch.setattr(routes_module, "_read_chunk", slow)
    monkeypatch.setattr(routes_module, "_stream", recording)

    async def scenario(client: Any, origin: str) -> None:
        path, query = _url(film)
        response = await client.get(path, params=query)
        assert await response.content.read(1) == _BODY[:1]
        assert len(film.scratch_entries()) == 1
        if worker_stopped:
            # The process is ending: the worker takes nothing new, so the handler releases itself.
            stopped = ThreadPoolExecutor(max_workers=1)
            stopped.shutdown()
            monkeypatch.setattr(routes_module, "_executor", lambda: stopped)
        # What a stopping server does to a handler that is still sending.
        handlers[0].cancel()
        await _until_idle(film)
        response.close()

    asyncio.run(_serve(scenario))


def test_a_client_gone_while_the_film_is_copied_cancels_the_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)
    store_type = type(film.source._store)
    copy = store_type.copy_selected_output
    cancelled: list[bool] = []

    def slow(self: Any, receipt: Any, handle: str, destination: Any, **kwargs: Any) -> Any:
        deadline = time.monotonic() + 5
        while not kwargs["cancellation"].is_cancelled() and time.monotonic() < deadline:
            time.sleep(0.01)
        cancelled.append(kwargs["cancellation"].is_cancelled())
        return copy(self, receipt, handle, destination, **kwargs)

    monkeypatch.setattr(store_type, "copy_selected_output", slow)

    async def scenario(client: Any, origin: str) -> None:
        path, query = _url(film)
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(client.get(path, params=query), 0.3)
        await _until_idle(film)
        assert cancelled == [True]

    asyncio.run(_serve(scenario))


def test_an_expired_or_unknown_project_sends_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _publish(tmp_path, monkeypatch)

    async def scenario(client: Any, origin: str) -> None:
        check = routes_module.FILM_DOWNLOAD_ROUTE
        own = {"Origin": origin}
        unknown = "pw_" + "0" * 32
        body = film.identity(workspace_handle=unknown)
        assert (await client.post(check, json=body, headers=own)).status == 404
        path, query = _url(film, workspace_handle=unknown)
        assert (await client.get(path, params=query)).status == 404

        entry = film.registry._entries[film.handle]
        film.registry._clock = lambda: entry.touched_at + 901.0
        response = await client.post(check, json=film.identity(), headers=own)
        assert response.status == 410
        path, query = _url(film)
        response = await client.get(path, params=query)
        assert response.status == 410
        assert await response.read() == b""
        assert film.scratch_entries() == []

    asyncio.run(_serve(scenario))


@pytest.fixture
def private_preview_routes(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """A real preview request builds the preview route's process-wide executor: keep it private.

    Other preview tests assert there is none, so one left behind here fails them in a later file.
    """
    monkeypatch.setattr(preview_routes, "_EXECUTOR", None)
    monkeypatch.setattr(preview_routes, "_ROUTE_REGISTERED", False)
    yield
    created = preview_routes._EXECUTOR
    if created is not None:
        created.shutdown(wait=True)


@pytest.mark.usefixtures("private_preview_routes")
@pytest.mark.parametrize("damage", ["none", "member_removed", "receipt_removed"])
def test_the_preview_of_a_removed_film_is_refused_before_any_media_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, damage: str
) -> None:
    web = pytest.importorskip("aiohttp.web")
    utilities = pytest.importorskip("aiohttp.test_utils")
    from scripts.host_seam_test_double import host_prompt_server_module

    table = web.RouteTableDef()
    with patch.dict(
        sys.modules,
        {"server": host_prompt_server_module(table), "aiohttp": sys.modules["aiohttp"]},
    ):
        assert ensure_media_preview_route_registered()
        # The preview authority is minted at publication, so publish with the route there.
        film = _publish(tmp_path, monkeypatch)
    assert next(row for row in film.projection.outputs if row.segment_id is None).preview

    probes: list[bool] = []

    def probe(*_args: object, **_kwargs: object) -> object:
        probes.append(True)
        raise AVMediaAdapterError("media_output_invalid")

    # The first media process after the verified copy of the stored member.
    monkeypatch.setattr(film.source._adapter.__class__, "_preview_probe", probe)
    if damage == "member_removed":
        film.member.unlink()
    elif damage == "receipt_removed":
        film.receipt.unlink()

    async def scenario() -> None:
        app = web.Application()
        app.add_routes(table)
        client = utilities.TestClient(utilities.TestServer(app))
        await client.start_server()
        try:
            response = await client.post(
                MEDIA_PREVIEW_ROUTE,
                json=film.identity(schema=MEDIA_PREVIEW_REQUEST_SCHEMA),
                headers={"Origin": f"http://{client.host}:{client.port}"},
            )
            assert response.status == 422
            assert await response.read() == b""
        finally:
            await client.close()

    asyncio.run(scenario())
    # Only an intact film gets that far; a removed one is refused on its own evidence.
    assert probes == ([True] if damage == "none" else [])


def test_a_held_store_lock_costs_the_preview_and_not_the_assembly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A download's verified copy holds this lock, and publication verifies the preview through it.
    monkeypatch.setattr(subject, "PRODUCTION_GENERATED_PREVIEW_ADMISSION_SECONDS", 0.2)
    real = cast(Callable[..., object], vars(subject)["build_media_preview_source_authority"])
    held: list[bool] = []

    def while_the_lock_is_held(**kwargs: Any) -> object:
        store = kwargs["store"]
        taken, done = threading.Event(), threading.Event()

        def hold() -> None:
            with store._lock:
                taken.set()
                done.wait(10)

        holder = threading.Thread(target=hold)
        holder.start()
        try:
            assert taken.wait(5)
            held.append(True)
            return real(**kwargs)
        finally:
            done.set()
            holder.join()

    monkeypatch.setattr(subject, "build_media_preview_source_authority", while_the_lock_is_held)

    film = _publish(tmp_path, monkeypatch)

    assert held == [True]
    aggregate = next(row for row in film.projection.outputs if row.segment_id is None)
    assert aggregate.state == "ready"
    assert not aggregate.preview
    assert "download_film" in film.projection.allowed_actions
    assert film.admit() is film.source


def test_any_other_preview_failure_still_fails_the_assembly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def altered(**_kwargs: object) -> object:
        raise AVStoreError("reconstruction_not_complete")

    monkeypatch.setattr(subject, "build_media_preview_source_authority", altered)
    registry, ready, callbacks, _receipts = _assembly_store_backed_publication(
        tmp_path, monkeypatch
    )

    registry.dispatch(_assemble_action(ready, "request.film.preview-altered"))
    callbacks.pop()()
    assembly = _assembly_read(registry, ready).assembly

    assert assembly.state == "failed"
    assert assembly.failure_code == "assembly_publication_mismatch"


def test_a_second_assembly_in_the_project_refuses_the_first_film(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    build = production_import._assembly_subject
    built: list[Any] = []

    def recording(*args: Any, **kwargs: Any) -> Any:
        built.append(build(*args, **kwargs))
        return built[-1]

    monkeypatch.setattr(production_import, "_assembly_subject", recording)
    execute = production_import._assembly_successful_low_level_executor

    def named_as_the_pipeline_names(**kwargs: object) -> Any:
        # The pipeline names its output after the transaction; this fixture has one fixed name.
        receipt = execute(**kwargs)
        handle = _output_handle(
            transaction_id=receipt.transaction_id,
            plan_fingerprint=receipt.plan_fingerprint,
            role=receipt.outputs[0].kind.value,
        )
        return replace(
            receipt,
            outputs=(replace(receipt.outputs[0], handle=handle),),
            receipt_fingerprint=None,
        )

    monkeypatch.setattr(
        production_import, "_assembly_successful_low_level_executor", named_as_the_pipeline_names
    )
    film = _publish(tmp_path, monkeypatch)
    context, proposal = built[0][0], built[0][1]
    registry = film.registry
    # The first run's store refuses the same artifacts twice.
    artifacts = PrivateSegmentArtifactStore(
        tmp_path / "artifacts-again", clock_ms=registry._clock_ms
    )
    callbacks: list[Callable[[], None]] = []
    registry._assembly_submitter = callbacks.append

    # A finished assembly closes its plan; importing again is how one project assembles twice.
    imported = registry.import_automatic_plan(
        replace(_request(film.projection, context, proposal), request_id="production.import.again"),
        planning_context=context,
        proposal=proposal,
        materialize=_Materializer(context),
    ).projection
    authority = registry.claim_automatic_plan_authority(
        film.handle,
        expected_workspace_revision=imported.workspace_revision,
        expected_workspace_fingerprint=imported.workspace_fingerprint,
        expected_plan_fingerprint=imported.plan_fingerprint,
    )
    assert isinstance(authority, ProductionAutomaticPlanAuthorityV2)
    sequence, receipts = _assembly_ready_sequence(authority, artifact_store=artifacts)
    ready = registry.replace_generation_authority(
        film.handle,
        expected_workspace_revision=imported.workspace_revision,
        expected_workspace_fingerprint=imported.workspace_fingerprint,
        expected_sequence_state_fingerprint=None,
        generation_sequence=sequence,
        artifact_receipts=receipts,
        artifact_store=artifacts,
    )
    registry.dispatch(_assemble_action(ready, "request.film.assemble-again"))
    callbacks.pop()()
    second = _assembly_read(registry, ready)
    assert second.assembly.state == "succeeded"
    newest = registry._entries[film.handle].accepted_authorities.film_download
    assert newest is not None
    assert newest.opaque_output_handle != film.source.opaque_output_handle

    _refused(film, "stale_workspace", 409)
    _refused(
        film,
        "film_output_unknown",
        404,
        expected_workspace_revision=second.workspace_revision,
        expected_workspace_fingerprint=second.workspace_fingerprint,
    )
