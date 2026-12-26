"""The transition route's wire: the shared examples are what the codec accepts and answers."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.core import clip_transition_protocol as wire
from comfyui_h3_context.core.sequence_continuation import HANDLE_PATTERN

FIXTURE = Path(__file__).parent / "fixtures" / "clip_transition_wire_v1.json"


def _fixture() -> Any:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _bytes(value: object) -> bytes:
    return json.dumps(value).encode("utf-8")


def test_the_shared_constants_and_refusals_are_the_modules() -> None:
    shared = _fixture()
    assert shared["route"] == wire.ROUTE
    assert shared["request_schema"] == wire.REQUEST_SCHEMA
    assert shared["answer_schema"] == wire.ANSWER_SCHEMA
    assert shared["run_settings"] == dict(wire.RUN_SETTINGS)
    assert {
        code: (row["status"], row["ask_again"]) for code, row in shared["refusals"].items()
    } == dict(wire.REFUSALS)


def test_every_example_request_is_decoded_member_for_member() -> None:
    kinds = {
        "check": wire.CheckRequest,
        "begin": wire.BeginRequest,
        "complete": wire.CompleteRequest,
        "cancel": wire.CancelRequest,
    }
    for name, example in _fixture()["requests"].items():
        request = wire.decode_request(_bytes(example))
        assert type(request) is kinds[example["action"]], name
        for key, value in example.items():
            if key in ("schema", "action"):
                continue
            held = getattr(request, "attempt" if key == "try" else key)
            if key == "output" and value is not None:
                held = {"filename": held.filename, "subfolder": held.subfolder}
            assert held == value, (name, key)


def test_every_example_answer_is_what_the_builders_make() -> None:
    answers = _fixture()["answers"]
    run = answers["run"]["run"]
    fixed = set(wire.RUN_SETTINGS)
    members = {key: value for key, value in run.items() if key not in fixed}
    built = wire.run_answer(
        attempt=members.pop("try"),
        left_handle=members["left"]["handle"],
        left_has_sound=members.pop("left")["has_sound"],
        right_handle=members["right"]["handle"],
        right_has_sound=members.pop("right")["has_sound"],
        **members,
    )
    assert built == answers["run"]
    for name, build in (
        ("eligible", wire.eligible_answer),
        ("placed", wire.placed_answer),
        ("not_placed", wire.not_placed_answer),
    ):
        example = {
            key: value for key, value in answers[name].items() if key not in ("schema", "outcome")
        }
        assert build(**example) == answers[name], name
    assert wire.ended_answer(answers["ended"]["operation_id"]) == answers["ended"]
    assert wire.cancelled_answer(answers["cancelled"]["operation_id"]) == answers["cancelled"]
    assert wire.refused_answer(answers["refused"]["code"]) == (423, answers["refused"])


def test_the_example_handles_are_the_form_the_tail_and_finish_nodes_take() -> None:
    run = _fixture()["answers"]["run"]["run"]
    handles = (run["left"]["handle"], run["right"]["handle"], run["capture_handle"])
    assert all(HANDLE_PATTERN.fullmatch(handle) for handle in handles)
    assert len(set(handles)) == 3


def test_an_unlisted_code_never_leaves() -> None:
    status, body = wire.refused_answer("C:/private/path")
    assert (status, body["code"]) == (500, "internal_invariant")


@pytest.mark.parametrize(
    ("example", "change"),
    [
        ("check", {"extra": 1}),
        ("check", {"left_clip_id": "../x"}),
        ("check", {"authoring_workspace_handle": "authoring-1"}),
        ("check", {"action": "start"}),
        ("check", {"schema": "h3.context.clip_transition.request.v2"}),
        ("begin", {"movement": "zoom"}),
        ("begin", {"steps": 0}),
        ("begin", {"steps": 101}),
        ("begin", {"steps": True}),
        ("begin", {"fast_generation": 1}),
        ("begin", {"first_description": None}),
        ("begin", {"first_description": "x" * 1025}),
        ("begin_keep_going", {"first_description": "a red door"}),
        ("complete", {"try": 3}),
        ("complete", {"try": True}),
        ("complete", {"operation_id": "transition-1"}),
        ("complete", {"output": {"filename": "a.mp4"}}),
        ("complete", {"output": {"filename": "", "subfolder": ""}}),
        ("complete", {"output": {"filename": "a\n.mp4", "subfolder": ""}}),
    ],
)
def test_a_changed_request_is_refused(example: str, change: dict[str, object]) -> None:
    request = {**_fixture()["requests"][example], **change}
    with pytest.raises(wire.ClipTransitionRequestError):
        wire.decode_request(_bytes(request))


def test_a_missing_member_a_repeated_one_and_a_non_object_are_refused() -> None:
    check = _fixture()["requests"]["check"]
    without = {key: value for key, value in check.items() if key != "right_clip_id"}
    same = {**check, "right_clip_id": check["left_clip_id"]}
    repeated = _bytes(check)[:-1] + b', "action": "check"}'
    for payload in (_bytes(without), _bytes(same), repeated, b"[]", b"NaN", b"", b"\xff"):
        with pytest.raises(wire.ClipTransitionRequestError):
            wire.decode_request(payload)


def test_the_descriptions_are_in_no_repr() -> None:
    request = wire.decode_request(_bytes(_fixture()["requests"]["begin"]))
    shown = repr(request)
    assert "lighthouse" not in shown and "forest" not in shown
