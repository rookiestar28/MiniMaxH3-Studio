"""The optional digest of the model files a user chose, from the authorize request to a child.

The browser keeps the file names. The backend carries one digest so a child can prove it loads what
its parent was authorized with, and carries nothing at all when every file is automatic.
"""

from __future__ import annotations

from dataclasses import replace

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
from comfyui_h3_context.core.managed_sequence import ManagedSequenceError

DIGEST = "sha256:" + "5" * 64
MEMBER = "asset_choice_fingerprint"


def _authorize_action(payload: dict[str, object], request_id: str) -> object:
    return decode_managed_sequence_action_json(_wire("authorize_sequence", payload, request_id))


def test_an_authorization_without_a_choice_keeps_its_bytes() -> None:
    plain = _authorization("sequence.1")
    assert MEMBER not in plain.to_wire()

    chosen = replace(plain, asset_choice_fingerprint=DIGEST)

    assert chosen.to_wire() == {**plain.to_wire(), MEMBER: DIGEST}
    assert chosen.fingerprint != plain.fingerprint


@pytest.mark.parametrize("value", ["", "sha256:short", "my_model.safetensors", 5, True])
def test_an_authorization_holds_nothing_but_a_digest(value: object) -> None:
    with pytest.raises(ManagedSequenceError, match="invalid_asset_choice_fingerprint"):
        replace(_authorization("sequence.1"), asset_choice_fingerprint=value)  # type: ignore[arg-type]


def test_authorize_takes_the_member_when_it_is_sent_and_only_then() -> None:
    body = _authorize_payload({"image_to_video": {"mode": "standard", "steps": 20}})

    plain = _authorize_action(body, "authorize.plain").request  # type: ignore[attr-defined]
    chosen = _authorize_action({**body, MEMBER: DIGEST}, "authorize.chosen").request  # type: ignore[attr-defined]

    assert plain.asset_choice_fingerprint is None
    assert MEMBER not in plain.to_wire()
    assert chosen.asset_choice_fingerprint == DIGEST
    assert chosen.to_wire() == {**plain.to_wire(), "request_id": "authorize.chosen", MEMBER: DIGEST}


@pytest.mark.parametrize("value", [None, "", "my_model.safetensors", 5, []])
def test_authorize_refuses_a_member_that_is_not_a_digest(value: object) -> None:
    body = {
        **_authorize_payload({"image_to_video": {"mode": "standard", "steps": 20}}),
        MEMBER: value,
    }

    with pytest.raises(ManagedSequenceServiceError) as raised:
        _authorize_action(body, "authorize.bad")

    assert raised.value.code == "invalid_asset_choice_fingerprint"


def test_authorize_refuses_an_authorization_that_lost_the_digest() -> None:
    # The shared builder double ignores the member, as a builder that forgot to pass it would.
    body = {
        **_authorize_payload({"image_to_video": {"mode": "lightning", "steps": 6}}),
        MEMBER: DIGEST,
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


def test_a_child_of_an_automatic_parent_carries_no_member() -> None:
    assert MEMBER not in _prepared_wire()


def test_a_child_reads_its_parents_digest(monkeypatch: pytest.MonkeyPatch) -> None:
    request = service_fixture._authorize_request
    authorization = service_fixture._authorization
    monkeypatch.setattr(
        prepared_fixture,
        "_authorize_request",
        lambda: replace(request(), asset_choice_fingerprint=DIGEST),
    )
    monkeypatch.setattr(
        prepared_fixture,
        "_authorization",
        lambda *args, **kwargs: replace(
            authorization(*args, **kwargs), asset_choice_fingerprint=DIGEST
        ),
    )

    assert _prepared_wire()[MEMBER] == DIGEST
