"""The ``reference_route`` request of a propose action, with and without the user's subject text.

The request is enforced on two ends: the backend decodes it here, and the browser's codec checks
the same request before it sends one. One fixture lists the requests and the verdict both ends
must give. This file owns the cases and writes the fixture (run it with ``--write``); the frontend
codec test reads the same file, so the two cannot drift.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, cast

import pytest
from test_continuous_join_planning import _propose as _propose_through_service
from test_planning_reference_route import _ready, _refused

from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.adapters.production_planning_service import (
    PRODUCTION_PLANNING_ACTION_SCHEMA,
    decode_production_planning_json,
)

FIXTURE = Path(__file__).parent / "fixtures" / "reference_subject_route_v1.json"
BINDING = "sha256:" + "a" * 64
TEXT_ONLY: dict[str, Any] = {
    "origin": "text_only",
    "asset_binding_fingerprint": BINDING,
    "steps": 8,
    "fast_generation": True,
}
_ACCEPTED = "accepted"
_SHAPE = 400
_TEXT = 422


def _case(name: str, request: Any, status: int | str) -> dict[str, Any]:
    return {"name": name, "request": request, "verdict": status}


def build_cases() -> list[dict[str, Any]]:
    """Every request, and the verdict both ends give: ``accepted``, 400 (shape) or 422 (text)."""

    return [
        _case("text_only_without_the_member", TEXT_ONLY, _ACCEPTED),
        _case("text_only_one_character", {**TEXT_ONLY, "subject_text": "x"}, _ACCEPTED),
        _case(
            "text_only_a_sentence",
            {**TEXT_ONLY, "subject_text": "A tall woman with short grey hair and a red coat."},
            _ACCEPTED,
        ),
        _case("text_only_inner_spaces", {**TEXT_ONLY, "subject_text": "a  b"}, _ACCEPTED),
        _case("text_only_400_characters", {**TEXT_ONLY, "subject_text": "x" * 400}, _ACCEPTED),
        _case(
            "text_only_400_code_points_outside_the_bmp",
            {**TEXT_ONLY, "subject_text": "\U0001f600" * 400},
            _ACCEPTED,
        ),
        _case("text_only_cjk", {**TEXT_ONLY, "subject_text": "\u4e00\u4e8c\u4e09"}, _ACCEPTED),
        _case("user_references", {"origin": "user_references"}, _ACCEPTED),
        _case("empty", {**TEXT_ONLY, "subject_text": ""}, _TEXT),
        _case("leading_space", {**TEXT_ONLY, "subject_text": " x"}, _TEXT),
        _case("trailing_space", {**TEXT_ONLY, "subject_text": "x "}, _TEXT),
        _case("no_break_space_edge", {**TEXT_ONLY, "subject_text": "x\u00a0"}, _TEXT),
        _case("line_break", {**TEXT_ONLY, "subject_text": "a\nb"}, _TEXT),
        _case("tab", {**TEXT_ONLY, "subject_text": "a\tb"}, _TEXT),
        # A NUL never reaches the text rule: the canonical form that every planning request passes
        # through refuses it first, as a plain 400, for any string of any request.
        _case("nul", {**TEXT_ONLY, "subject_text": "a\x00b"}, _SHAPE),
        _case("zero_width_space", {**TEXT_ONLY, "subject_text": "a\u200bb"}, _TEXT),
        _case("line_separator", {**TEXT_ONLY, "subject_text": "a\u2028b"}, _TEXT),
        _case("paragraph_separator", {**TEXT_ONLY, "subject_text": "a\u2029b"}, _TEXT),
        _case("401_characters", {**TEXT_ONLY, "subject_text": "x" * 401}, _TEXT),
        # The request is read in its NFC form, so 300 characters that each expand to two code
        # points are 600: a browser that counted before normalizing would send what is refused.
        _case("expands_under_nfc", {**TEXT_ONLY, "subject_text": "\u0958" * 300}, _TEXT),
        _case(
            "401_code_points_outside_the_bmp",
            {**TEXT_ONLY, "subject_text": "\U0001f600" * 401},
            _TEXT,
        ),
        _case("a_number", {**TEXT_ONLY, "subject_text": 7}, _SHAPE),
        _case("null", {**TEXT_ONLY, "subject_text": None}, _SHAPE),
        _case("a_list", {**TEXT_ONLY, "subject_text": ["x"]}, _SHAPE),
        _case(
            "the_member_on_user_references",
            {"origin": "user_references", "subject_text": "x"},
            _SHAPE,
        ),
        _case("another_member", {**TEXT_ONLY, "subject_text": "x", "prompt": "x"}, _SHAPE),
        _case("a_member_missing", {k: v for k, v in TEXT_ONLY.items() if k != "steps"}, _SHAPE),
    ]


def _propose(reference_route: Any) -> bytes:
    return json.dumps(
        {
            "schema": PRODUCTION_PLANNING_ACTION_SCHEMA,
            "request_id": "wire.request",
            "action": "propose",
            "payload": {
                "workspace_handle": "pw_" + "a" * 32,
                "expected_workspace_revision": 1,
                "expected_workspace_fingerprint": BINDING,
                "planning_context_id": "planning_" + "a" * 24,
                "expected_planning_revision": 1,
                "admission_id": "admission.one",
                "reference_route": reference_route,
            },
        }
    ).encode("utf-8")


def test_the_fixture_is_what_this_file_generates() -> None:
    assert json.loads(FIXTURE.read_text("utf-8")) == {
        "schema": "h3.context.reference_subject_route_cases.v1",
        "cases": build_cases(),
    }


@pytest.mark.parametrize("case", build_cases(), ids=lambda case: case["name"])
def test_the_backend_gives_the_verdict_of_the_fixture(case: dict[str, Any]) -> None:
    if case["verdict"] == _TEXT:
        # The text rule is checked where a plan is made, so its refusal keeps its own code (a value
        # error at the decoding stage would be turned into a plain 400).
        service, _handle, admitted = _ready()
        decode_production_planning_json(_propose(case["request"]))
        _refused(service, admitted, case["request"], "planning_reference_subject_text")
        return
    if case["verdict"] == _ACCEPTED:
        decoded = decode_production_planning_json(_propose(case["request"]))
        assert cast(dict[str, Any], decoded["payload"])["reference_route"] == case["request"]
        return
    with pytest.raises(ProductionWorkbenchError, match="invalid_planning_action") as refused:
        decode_production_planning_json(_propose(case["request"]))
    assert refused.value.status == 400


def test_a_plan_with_a_subject_text_carries_it_in_its_pending_still() -> None:
    service, handle, admitted = _ready()
    request = {**TEXT_ONLY, "subject_text": "A tall woman with short grey hair."}
    asked = _propose_through_service(service, admitted, "propose.subject", reference_route=request)
    state = service._entries[handle].still
    assert state is not None and state.subject_text == request["subject_text"]
    assert state.recipe.still_text_rule == 3
    plain = _propose_through_service(service, asked, "propose.plain", reference_route=TEXT_ONLY)
    assert service._entries[handle].still.subject_text is None
    assert (
        plain["proposal"]["execution"]["card"]["recipe_key"]
        != asked["proposal"]["execution"]["card"]["recipe_key"]
    )
    # The words of the user are in neither the projection of the card nor the state's repr.
    assert request["subject_text"] not in json.dumps(asked["proposal"]["execution"])
    assert request["subject_text"] not in repr(state)


def test_a_request_without_the_member_is_byte_identical_to_the_one_before_the_field() -> None:
    decoded = decode_production_planning_json(_propose(TEXT_ONLY))
    assert "subject_text" not in cast(dict[str, Any], decoded["payload"])["reference_route"]


if __name__ == "__main__":
    if sys.argv[1:] != ["--write"]:
        raise SystemExit("usage: test_reference_subject_route_wire.py --write")
    document = {
        "schema": "h3.context.reference_subject_route_cases.v1",
        "cases": build_cases(),
    }
    FIXTURE.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8", newline="\n")
