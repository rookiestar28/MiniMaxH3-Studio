"""The clip transition's route: the registered handler, its refusals, and what may leave it.

The editor and the service are those of ``test_clip_transition_service``; only the host's router and
the kept-media service are stood in for.
"""

from __future__ import annotations

import asyncio
import json
import logging
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import pytest
from test_clip_transition_service import Studio
from test_m23_47_route_seam import _Headers, _ReadableContent, _Routes, _web

from comfyui_h3_context.adapters import clip_transition_service as service_module
from comfyui_h3_context.adapters import composition_root
from comfyui_h3_context.adapters.retained_asset_service import RetainedAssetService
from comfyui_h3_context.core.clip_transition_protocol import (
    ANSWER_SCHEMA,
    REQUEST_SCHEMA,
    ROUTE,
    SavedOutput,
)
from scripts.hc_09_host_seam_test_double import host_prompt_server_module

#: Two descriptions whose words stand nowhere else in this product.
MARKED = ("QQ-first a red kite over the harbour", "QQ-second a quiet library at dusk")


@contextmanager
def _served(studio: Studio, monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[Any, list[object]]]:
    """The registered handler over ``studio``'s service, and what kept media was asked to keep."""

    kept: list[object] = []

    def keep(_self: object, claim: object, **_: object) -> str:
        kept.append(claim)
        return "kept"

    monkeypatch.setattr(RetainedAssetService, "qualify", lambda _self: object())
    monkeypatch.setattr(RetainedAssetService, "keep_transition", keep)
    routes = _Routes()
    aiohttp = ModuleType("aiohttp")
    aiohttp.__dict__["web"] = _web()
    monkeypatch.setitem(sys.modules, "server", host_prompt_server_module(routes))
    monkeypatch.setitem(sys.modules, "aiohttp", aiohttp)
    assert service_module.ensure_clip_transition_route_registered()
    assert service_module.ensure_clip_transition_route_registered()
    assert [(row.method, row.path) for row in routes] == [("POST", ROUTE)]
    retained = object.__new__(RetainedAssetService)
    with (
        composition_root.substituted(composition_root.CLIP_TRANSITION, studio.service),
        composition_root.substituted(composition_root.RETAINED_ASSETS, retained),
    ):
        yield routes[0].handler, kept


def _send(handler: Any, body: bytes, *, peer: str = "127.0.0.1") -> Any:
    addresses = {"sockname": ("127.0.0.1", 8188), "peername": (peer, 55)}
    request = SimpleNamespace(
        content_type="application/json",
        headers=_Headers(["http://127.0.0.1:8188"]),
        content_length=len(body),
        content=_ReadableContent(body),
        transport=SimpleNamespace(get_extra_info=addresses.get, is_closing=lambda: False),
        host="127.0.0.1:8188",
        scheme="http",
        query={},
        method="POST",
    )
    return asyncio.run(handler(request))


def _wire(action: str, **members: object) -> bytes:
    return json.dumps({"schema": REQUEST_SCHEMA, "action": action, **members}).encode()


def _check_wire(studio: Studio) -> bytes:
    return _wire(
        "check",
        authoring_workspace_handle=studio.handle,
        left_clip_id="clip.a",
        right_clip_id="clip.b",
    )


def _begin_wire(studio: Studio, **changes: object) -> bytes:
    members: dict[str, object] = {
        "authoring_workspace_handle": studio.handle,
        "left_clip_id": "clip.a",
        "right_clip_id": "clip.b",
        "movement": "keep_going",
        "first_description": None,
        "second_description": None,
        "fast_generation": True,
        "steps": 8,
    }
    return _wire("begin", **(members | changes))


def _complete_wire(studio: Studio, run: dict[str, Any], output: SavedOutput) -> bytes:
    return _wire(
        "complete",
        authoring_workspace_handle=studio.handle,
        operation_id=run["operation_id"],
        output={"filename": output.filename, "subfolder": output.subfolder},
        **{"try": run["try"]},
    )


def test_the_registered_handler_answers_check_begin_cancel_and_complete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    with _served(studio, monkeypatch) as (handler, kept):
        checked = _send(handler, _check_wire(studio))
        assert checked.status == 200 and checked.body["outcome"] == "eligible"

        first = _send(handler, _begin_wire(studio))
        assert first.status == 200 and first.body["outcome"] == "run"
        cancelled = _send(
            handler,
            _wire(
                "cancel",
                authoring_workspace_handle=studio.handle,
                operation_id=first.body["run"]["operation_id"],
            ),
        )
        assert cancelled.status == 200 and cancelled.body["outcome"] == "cancelled"

        run = _send(handler, _begin_wire(studio)).body["run"]
        studio.finish(run)
        output = studio.saved(run, b"transition-one")
        done = _send(handler, _complete_wire(studio, run, output))
        assert done.status == 200 and done.body["outcome"] == "placed"
        assert done.body["retained"] == "kept" and len(kept) == 1
    assert len(studio.clips()) == 3


def test_a_refusal_a_malformed_body_and_a_fault_say_only_their_code(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    with _served(studio, monkeypatch) as (handler, _):
        refused = _send(
            handler,
            _begin_wire(
                studio,
                movement="whip_pan",
                first_description="ab",
                second_description="a quiet street",
            ),
        )
        assert refused.status == 422
        assert refused.body == {
            "schema": ANSWER_SCHEMA,
            "outcome": "refused",
            "code": "transition_text_invalid",
        }

        for body in (b"not json", _wire("execute", path="forbidden")):
            malformed = _send(handler, body)
            assert malformed.status == 400 and malformed.body["code"] == "request_invalid"

        def broken(_request: object) -> None:
            raise RuntimeError("C:/private/models/weights.bin")

        monkeypatch.setattr(studio.service, "check", broken)
        fault = _send(handler, _check_wire(studio))
        assert fault.status == 500 and fault.body is None


@pytest.mark.parametrize(
    ("peer", "retained", "offered"),
    [("127.0.0.1", "kept", 1), ("192.0.2.7", "unavailable", 0)],
    ids=["loopback", "another-machine"],
)
def test_keeping_is_offered_to_a_loopback_caller_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, peer: str, retained: str, offered: int
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    with _served(studio, monkeypatch) as (handler, kept):
        run = _send(handler, _begin_wire(studio), peer=peer).body["run"]
        studio.finish(run)
        output = studio.saved(run, b"transition-one")
        done = _send(handler, _complete_wire(studio, run, output), peer=peer)

    assert done.status == 200 and done.body["outcome"] == "placed"
    assert done.body["retained"] == retained and len(kept) == offered


def test_the_descriptions_stand_in_the_runs_text_and_nowhere_else(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    studio = Studio(tmp_path, monkeypatch)
    with _served(studio, monkeypatch) as (handler, _):
        refused = _send(
            handler,
            _begin_wire(
                studio,
                movement="whip_pan",
                first_description=MARKED[0],
                second_description=MARKED[1] + " <b>",
            ),
        )
        assert refused.status == 422
        begun = _send(
            handler,
            _begin_wire(
                studio,
                movement="whip_pan",
                first_description=MARKED[0],
                second_description=MARKED[1],
            ),
        )
        run = dict(begun.body["run"])
        text = run.pop("text")
        assert all(marked in text for marked in MARKED)
        checked = _send(handler, _check_wire(studio))
        studio.finish(run)
        output = studio.saved(run, b"transition-one")
        done = _send(handler, _complete_wire(studio, run, output))
        assert done.body["outcome"] == "placed"

    # The capture is live at DEBUG, or the absence below would prove nothing.
    logging.getLogger(service_module.__name__).debug("capture-probe")
    assert "capture-probe" in caplog.text
    # The refusal, every other answer, the run without its text, and the editor's own history.
    spoken = json.dumps([refused.body, run, checked.body, done.body, studio.history()])
    assert "QQ-" not in spoken
    assert "QQ-" not in caplog.text
