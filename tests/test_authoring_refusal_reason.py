"""The reason a typed refusal of the authoring action route publishes, and what it never publishes.

A typed refusal (`AuthoringWorkbenchError` other than a 409 conflict) answers one code of a closed
vocabulary in a small JSON body, so the sidebar can say why. The vocabulary is the only gate: a code
built from an exception message, a path or a user-supplied fragment becomes the fixed fallback. The
refusals that the route seam answers on its own, and the 409 conflict, keep the answers that
`test_authoring_refusal_wire.py` pins.
"""

from __future__ import annotations

import ast
import json
import logging
import re
from pathlib import Path

import pytest
from test_authoring_refusal_wire import Answer, answer_to, request

import comfyui_h3_context.adapters.comfyui_authoring_workspace as route
from comfyui_h3_context.adapters.comfyui_authoring_workspace import (
    REFUSAL_CODES,
    REFUSAL_FALLBACK_CODE,
    REFUSAL_SCHEMA,
    AuthoringWorkbenchError,
    classify_refusal,
)
from comfyui_h3_context.core.authoring_reference_conversion_protocol import (
    CONVERSION_LISTED_SOURCE_CODES,
)

PACKAGE = Path(route.__file__).resolve().parents[1]
CODE_SHAPE = re.compile(r"^[a-z][a-z_]{0,63}$")
MAX_BODY_BYTES = 128
TYPED_STATUSES = (400, 404, 408, 410, 422, 423, 429, 503)


def _tree(relative: str) -> ast.Module:
    path = PACKAGE / relative
    return ast.parse(path.read_text(encoding="utf-8"), filename=str(path))


def _callee(call: ast.Call) -> str | None:
    target = call.func
    if isinstance(target, ast.Name):
        return target.id
    return target.attr if isinstance(target, ast.Attribute) else None


def _literal(node: ast.AST) -> object:
    try:
        return ast.literal_eval(node)
    except (ValueError, SyntaxError):
        return None


def _first_literals(tree: ast.Module, name: str, index: int = 0) -> set[str]:
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and _callee(node) == name and len(node.args) > index:
            value = _literal(node.args[index])
            if isinstance(value, str):
                found.add(value)
    return found


def _refused(status: int, code: str) -> Answer:
    return answer_to(request(), raising=AuthoringWorkbenchError(status, code))


def _published(answer: Answer) -> dict[str, object]:
    assert answer.headers == {"Cache-Control": "no-store"}
    assert len(answer.body) <= MAX_BODY_BYTES
    body = json.loads(answer.body)
    assert list(body) == ["schema", "code"]
    assert body["schema"] == REFUSAL_SCHEMA
    return cast_dict(body)


def cast_dict(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return value


def test_the_vocabulary_is_closed_and_every_member_has_the_published_shape() -> None:
    assert REFUSAL_FALLBACK_CODE in REFUSAL_CODES
    assert all(CODE_SHAPE.fullmatch(code) for code in REFUSAL_CODES)
    assert all(
        len(json.dumps({"schema": REFUSAL_SCHEMA, "code": code})) <= MAX_BODY_BYTES
        for code in REFUSAL_CODES
    )


@pytest.mark.parametrize("status", TYPED_STATUSES)
def test_a_typed_refusal_answers_its_status_and_one_closed_code(status: int) -> None:
    for code in sorted(REFUSAL_CODES):
        answer = _refused(status, code)
        assert answer.status == status
        assert _published(answer)["code"] == code


@pytest.mark.parametrize(
    "text",
    [
        "",
        "Unknown_Code",
        "C:\\private\\folder\\clip.mp4: not found",
        "../../etc/passwd",
        "a" * 400,
        "timeline_invalid: /tmp/x",
        "not a code at all",
    ],
)
def test_a_code_outside_the_vocabulary_becomes_the_fallback(text: str) -> None:
    answer = _refused(422, text)
    assert answer.status == 422
    assert _published(answer)["code"] == REFUSAL_FALLBACK_CODE
    assert text.encode("utf-8") not in answer.body or text == ""


def test_a_conflict_keeps_the_answer_the_wire_tests_pin() -> None:
    assert _refused(409, "source_stale") == Answer(409, {}, b"")


@pytest.mark.parametrize("status", [200, 302, 399, 600, True, None, "422"])
def test_a_status_that_is_not_an_error_status_classifies_to_the_fallback(status: object) -> None:
    assert classify_refusal(status, "capacity") == REFUSAL_FALLBACK_CODE


@pytest.mark.parametrize("code", [None, 3, b"capacity", ["capacity"], "capacity "])
def test_a_code_that_is_not_a_plain_member_classifies_to_the_fallback(code: object) -> None:
    assert classify_refusal(422, code) == REFUSAL_FALLBACK_CODE


def test_the_log_line_carries_the_classified_code_and_never_the_raw_text(
    caplog: pytest.LogCaptureFixture,
) -> None:
    private_text = "C:\\Users\\someone\\private clip.mp4: unreadable"
    with caplog.at_level(logging.INFO, logger=route.__name__):
        _refused(422, private_text)
        _refused(429, "capacity")
    text = caplog.text
    assert "code=refusal_unclassified" in text
    assert "code=capacity" in text
    assert "someone" not in text and "private clip" not in text


def test_the_reasons_a_source_is_listed_as_not_admissible_pass_the_same_gate() -> None:
    assert route._publishable_code("duplicate_source") == "duplicate_source"
    assert route._publishable_code("duplicate_source: C:\\x") == REFUSAL_FALLBACK_CODE
    gated = 0
    for node in ast.walk(_tree("adapters/comfyui_authoring_workspace.py")):
        if isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Subscript)
            and isinstance(target.value, ast.Name)
            and target.value.id == "not_admissible"
            for target in node.targets
        ):
            if isinstance(node.value, ast.Constant):
                assert node.value.value in REFUSAL_CODES, ast.unparse(node)
                continue
            assert isinstance(node.value, ast.Call)
            assert _callee(node.value) == "_publishable_code", ast.unparse(node)
            gated += 1
    # Producers: the reference set's own refusal of a source, the soundtrack pairing
    # refusal, and the capture refusal the seed carries (a closed code such as
    # `reference_copy_too_large`).
    assert gated == 3


# Completeness: a code that a producer can raise and the route can publish must be a member.
# Add the new code to the matching part of the vocabulary in the route module.


def test_every_literal_code_the_route_raises_is_a_member() -> None:
    tree = _tree("adapters/comfyui_authoring_workspace.py")
    literals = _first_literals(tree, "AuthoringWorkbenchError", index=1)
    assert literals
    assert literals <= REFUSAL_CODES, sorted(literals - REFUSAL_CODES)


def test_the_route_builds_a_code_from_text_only_at_the_pinned_sites() -> None:
    """Each non-literal site forwards a producer's code, which the other guards here cover."""

    tree = _tree("adapters/comfyui_authoring_workspace.py")
    dynamic = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and _callee(node) == "AuthoringWorkbenchError"
        and not (
            len(node.args) > 1
            and isinstance(_literal(node.args[0]), int)
            and isinstance(_literal(node.args[1]), str)
        )
    ]
    assert len(dynamic) == 9, "a new non-literal site: name its producer in the vocabulary guards"
    # The ninth is `add_source` of a listed reference: it answers the entry's recorded refusal,
    # which holds only listed codes, and every listed code is a member of the closed set.
    assert CONVERSION_LISTED_SOURCE_CODES <= REFUSAL_CODES


def test_every_production_refusal_the_route_can_reach_is_a_member() -> None:
    tree = _tree("adapters/comfyui_production_workspace.py")
    functions: dict[str, list[ast.AST]] = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            functions.setdefault(node.name, []).append(node)
    queue = ["authoring_anchor_for_project", "claim_authoring_output_batch"]
    seen: set[str] = set()
    codes: set[str] = set()
    while queue:
        name = queue.pop()
        if name in seen or name not in functions:
            continue
        seen.add(name)
        for function in functions[name]:
            for node in ast.walk(function):
                if not isinstance(node, ast.Call):
                    continue
                callee = _callee(node)
                if callee == "ProductionWorkbenchError" and node.args:
                    value = _literal(node.args[0])
                    if isinstance(value, str):
                        codes.add(value)
                elif callee in functions and callee not in seen:
                    queue.append(str(callee))
    assert {"workspace_gone", "production_stale"} <= codes
    assert codes <= REFUSAL_CODES, sorted(codes - REFUSAL_CODES)


@pytest.mark.parametrize(
    ("relative", "name"),
    [
        ("adapters/authoring_source_binding.py", "AuthoringSourceBindingError"),
        ("adapters/authoring_video_facts.py", "AuthoringVideoFactsError"),
    ],
)
def test_every_forwarded_producer_code_is_a_member(relative: str, name: str) -> None:
    codes: set[str] = set()
    for path in sorted((PACKAGE / "adapters").glob("*.py")):
        codes |= _first_literals(ast.parse(path.read_text(encoding="utf-8")), name)
    assert codes
    assert codes <= REFUSAL_CODES, sorted(codes - REFUSAL_CODES)
    assert (PACKAGE / relative).is_file()


def test_every_reference_set_rejection_is_a_member() -> None:
    codes = _first_literals(_tree("core/reference_set_authoring.py"), "_reject")
    assert len(codes) > 30
    assert codes <= REFUSAL_CODES, sorted(codes - REFUSAL_CODES)


def test_the_committed_vocabulary_fixture_equals_the_route_vocabulary() -> None:
    """The client test reads the same file, so a code added on one side alone fails one test."""

    fixture = PACKAGE.parent / "tests" / "fixtures" / "authoring_refusal_vocabulary_v1.json"
    expected = {
        "schema": REFUSAL_SCHEMA,
        "fallback": REFUSAL_FALLBACK_CODE,
        "codes": sorted(REFUSAL_CODES),
    }
    committed = fixture.read_text(encoding="utf-8")
    assert committed == json.dumps(expected, indent=2, sort_keys=True) + "\n", (
        "regenerate tests/fixtures/authoring_refusal_vocabulary_v1.json from the route vocabulary"
    )
