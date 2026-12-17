"""The values a user set on the canvas, from the authorize request to every child.

The browser reads them once, when Generate is pressed. The backend keeps them on the authorization
and echoes them to each child, so a canvas edit during a run changes nothing.
"""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest
import test_m26_03_prepared_context as prepared_fixture
import test_m26_04_managed_sequence_service as service_fixture
from test_m26_04_managed_sequence_route import (
    _authorization,
    _authorize_payload,
    _service,
    _wire,
)

from comfyui_h3_context.adapters.comfyui_sidebar_workspace import SidebarWorkspaceRegistry
from comfyui_h3_context.adapters.managed_sequence_service import (
    ManagedSequenceServiceError,
    decode_managed_sequence_action_json,
)
from comfyui_h3_context.core.canonical import binary64_token
from comfyui_h3_context.core.managed_sequence import (
    CANVAS_PARAMETERS_SCHEMA,
    CanvasParametersV1,
    ManagedSequenceError,
)

MEMBER = "canvas_parameters"
FULL = CanvasParametersV1(
    sampler_name="euler",
    scheduler="beta",
    denoise=0.8,
    noise_seed=2**53 - 1,
    aspect_ratio="16:9 (Widescreen)",
    megapixels=0.42,
    multiple=16,
    upscale_method="lanczos",
    weight_dtype="fp8_e4m3fn",
    clip_device="cpu",
    ref_image_size="max",
)


def _wire_of(**values: object) -> dict[str, object]:
    return {"schema": CANVAS_PARAMETERS_SCHEMA, **values}


def _standard_body() -> dict[str, object]:
    return _authorize_payload({"image_to_video": {"mode": "standard", "steps": 20}})


def _authorize_action(payload: dict[str, object], request_id: str) -> object:
    return decode_managed_sequence_action_json(_wire("authorize_sequence", payload, request_id))


def test_the_browser_fixture_is_what_this_backend_emits() -> None:
    # The browser codec reads the same file, so neither side can change the form alone.
    fixture = Path(__file__).parent / "fixtures" / "canvas_parameters_v1.json"

    assert json.loads(fixture.read_text(encoding="utf-8")) == {
        "every_setting": FULL.to_wire(),
        "explicit_size": CanvasParametersV1(width=960, height=544).to_wire(),
    }


def test_the_record_round_trips_through_its_wire_form() -> None:
    wire = FULL.to_wire()

    assert wire["schema"] == "h3.context.canvas_parameters.v1"
    # Floats cross as their exact bits: the fingerprint takes no floating-point number.
    assert wire["denoise"] == binary64_token(0.8)
    assert wire["megapixels"] == binary64_token(0.42)
    assert "width" not in wire and "height" not in wire
    assert CanvasParametersV1.from_wire(wire) == FULL
    assert CanvasParametersV1.from_wire(wire).megapixels == 0.42


def test_explicit_sizes_travel_together() -> None:
    record = CanvasParametersV1(width=960, height=544)

    assert record.to_wire() == _wire_of(width=960, height=544)
    assert CanvasParametersV1.from_wire(record.to_wire()) == record


@pytest.mark.parametrize(
    "raw",
    [
        None,
        [],
        {},
        _wire_of(),
        {"sampler_name": "euler"},
        {"schema": "h3.context.canvas_parameters.v2", "sampler_name": "euler"},
        _wire_of(sampler_name=None),
        _wire_of(sampler_name=""),
        _wire_of(sampler_name="e" * 81),
        _wire_of(sampler_name="eu\nler"),
        _wire_of(sampler_name=5),
        _wire_of(steps=20),
        _wire_of(noise_seed=-1),
        _wire_of(noise_seed=2**53),
        _wire_of(noise_seed=True),
        _wire_of(noise_seed=1.0),
        _wire_of(megapixels=0.42),
        _wire_of(megapixels="0.42"),
        _wire_of(megapixels=binary64_token(0.0)),
        _wire_of(megapixels=binary64_token(16.5)),
        _wire_of(megapixels="7ff8000000000000"),
        _wire_of(denoise=binary64_token(-0.1)),
        _wire_of(denoise=binary64_token(1.01)),
        _wire_of(multiple=0),
        _wire_of(multiple=513),
        _wire_of(width=960),
        _wire_of(height=544),
        _wire_of(width=8, height=544),
        _wire_of(width=960, height=20000),
    ],
)
def test_the_record_is_closed(raw: object) -> None:
    with pytest.raises(ManagedSequenceError, match="canvas_parameters"):
        CanvasParametersV1.from_wire(raw)


def test_an_authorization_without_user_values_keeps_its_bytes() -> None:
    plain = _authorization("sequence.1")
    assert MEMBER not in plain.to_wire()

    set_on_canvas = replace(plain, canvas_parameters=FULL)

    assert set_on_canvas.to_wire() == {**plain.to_wire(), MEMBER: FULL.to_wire()}
    assert set_on_canvas.fingerprint != plain.fingerprint
    other = replace(plain, canvas_parameters=replace(FULL, sampler_name="lcm"))
    assert other.fingerprint != set_on_canvas.fingerprint


@pytest.mark.parametrize("value", [{"sampler_name": "euler"}, "euler", 1])
def test_an_authorization_holds_only_the_closed_record(value: object) -> None:
    with pytest.raises(ManagedSequenceError, match="canvas_parameters"):
        replace(_authorization("sequence.1"), canvas_parameters=value)  # type: ignore[arg-type]


def test_authorize_takes_the_member_when_it_is_sent_and_only_then() -> None:
    body = _standard_body()

    plain = _authorize_action(body, "authorize.plain").request  # type: ignore[attr-defined]
    chosen = _authorize_action({**body, MEMBER: FULL.to_wire()}, "authorize.chosen").request  # type: ignore[attr-defined]

    assert plain.canvas_parameters is None
    assert MEMBER not in plain.to_wire()
    assert chosen.canvas_parameters == FULL
    assert chosen.to_wire() == {
        **plain.to_wire(),
        "request_id": "authorize.chosen",
        MEMBER: FULL.to_wire(),
    }


@pytest.mark.parametrize("value", [None, {}, _wire_of(), _wire_of(steps=4), "euler"])
def test_authorize_refuses_a_malformed_member_whole(value: object) -> None:
    with pytest.raises(ManagedSequenceServiceError) as raised:
        _authorize_action({**_standard_body(), MEMBER: value}, "authorize.bad")

    assert (raised.value.code, raised.value.status) == ("canvas_parameters", 422)


def test_authorize_refuses_an_authorization_that_lost_the_values() -> None:
    # The shared builder double ignores the member, as a builder that forgot to pass it would.
    body = {
        **_authorize_payload({"image_to_video": {"mode": "lightning", "steps": 6}}),
        MEMBER: FULL.to_wire(),
    }

    request = _authorize_action(body, "authorize.drift").request  # type: ignore[attr-defined]

    with pytest.raises(ManagedSequenceServiceError) as raised:
        _service().authorize(request)

    assert raised.value.code == "authorization_builder_drift"


def _prepared_wire() -> dict[str, object]:
    service, request, *_ = prepared_fixture._prepared_service(
        SidebarWorkspaceRegistry(max_entries=4, ttl_seconds=60)
    )
    return service.read_prepared_child_context(request).to_wire()


def test_a_child_of_an_untouched_canvas_carries_no_member() -> None:
    assert MEMBER not in _prepared_wire()


def test_a_child_reads_the_values_its_parent_was_authorized_with(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    request = service_fixture._authorize_request
    authorization = service_fixture._authorization
    monkeypatch.setattr(
        prepared_fixture,
        "_authorize_request",
        lambda: replace(request(), canvas_parameters=FULL),
    )
    monkeypatch.setattr(
        prepared_fixture,
        "_authorization",
        lambda *args, **kwargs: replace(authorization(*args, **kwargs), canvas_parameters=FULL),
    )

    assert _prepared_wire()[MEMBER] == FULL.to_wire()
