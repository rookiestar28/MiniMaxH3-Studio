"""Whether a long film can run on the reference route, and what it runs as when it cannot.

The reasons are read in one fixed order and the first one met is the one the user is told.
"""

from __future__ import annotations

import json
from dataclasses import fields, replace
from itertools import combinations
from pathlib import Path

import pytest

from comfyui_h3_context.core.reference_route_readiness import (
    ReferenceRouteFactsV1,
    ReferenceRouteReasonV1,
    ReferenceRouteV1,
    decide_reference_route,
)
from comfyui_h3_context.core.sequence_execution import ExecutionOriginV1

TEXT = ExecutionOriginV1.TEXT_ONLY
REFERENCES = ExecutionOriginV1.USER_REFERENCES
Reason = ReferenceRouteReasonV1
Route = ReferenceRouteV1

_READY = ReferenceRouteFactsV1(
    continuation_available=True,
    still_node_present=True,
    still_model_resolved=True,
    still_lora_resolved=True,
    r2v_template_present=True,
    ref2va_model_resolved=True,
    ref2va_lora_resolved=True,
    reference_prompts_fit=True,
    fast_generation=True,
)
#: The one fact that, made false, meets each reason, in the order the reasons are read.
_BREAKS: tuple[tuple[str, ReferenceRouteReasonV1], ...] = (
    ("continuation_available", Reason.CONTINUATION_UNAVAILABLE),
    ("still_node_present", Reason.STILL_NODE_MISSING),
    ("still_model_resolved", Reason.STILL_ASSETS_MISSING),
    ("r2v_template_present", Reason.R2V_TEMPLATE_MISSING),
    ("ref2va_model_resolved", Reason.REF2VA_MODEL_MISSING),
    ("ref2va_lora_resolved", Reason.REF2VA_LORA_MISSING),
    ("reference_prompts_fit", Reason.REFERENCE_PROMPT_TOO_LONG),
)
#: What only a text-only film needs: its still, and room in each prompt for the sentence about it.
_TEXT_FILM_ONLY = {"still_node_present", "still_model_resolved", "reference_prompts_fit"}


def test_the_reason_codes_are_these_seven_in_this_order() -> None:
    assert [reason.value for reason in Reason] == [
        "continuation_unavailable",
        "still_node_missing",
        "still_assets_missing",
        "r2v_template_missing",
        "ref2va_model_missing",
        "ref2va_lora_missing",
        "reference_prompt_too_long",
    ]


@pytest.mark.parametrize("origin", [TEXT, REFERENCES], ids=lambda origin: origin.value)
def test_a_ready_host_takes_the_reference_route(origin: ExecutionOriginV1) -> None:
    decision = decide_reference_route(origin, _READY, text_join_admitted=True)
    assert (decision.route, decision.reason) == (Route.REFERENCE, None)


@pytest.mark.parametrize(("first", "second"), list(combinations(_BREAKS, 2)))
def test_the_earlier_of_two_reasons_wins(
    first: tuple[str, ReferenceRouteReasonV1], second: tuple[str, ReferenceRouteReasonV1]
) -> None:
    facts = replace(_READY, **{first[0]: False, second[0]: False})
    assert decide_reference_route(TEXT, facts, text_join_admitted=True).reason is first[1]


@pytest.mark.parametrize(("fact", "reason"), _BREAKS, ids=[name for name, _ in _BREAKS])
def test_a_text_film_falls_back_to_the_text_join_except_without_continuation(
    fact: str, reason: ReferenceRouteReasonV1
) -> None:
    facts = replace(_READY, **{fact: False})
    admitted = decide_reference_route(TEXT, facts, text_join_admitted=True)
    expected = Route.BASELINE if reason is Reason.CONTINUATION_UNAVAILABLE else Route.TEXT_JOIN
    assert (admitted.route, admitted.reason) == (expected, reason)
    held = decide_reference_route(TEXT, facts, text_join_admitted=False)
    assert (held.route, held.reason) == (Route.BASELINE, reason)


@pytest.mark.parametrize(("fact", "reason"), _BREAKS, ids=[name for name, _ in _BREAKS])
def test_the_users_own_references_need_no_still_and_gain_no_sentence(
    fact: str, reason: ReferenceRouteReasonV1
) -> None:
    facts = replace(_READY, **{fact: False})
    decision = decide_reference_route(REFERENCES, facts, text_join_admitted=True)
    if fact in _TEXT_FILM_ONLY:
        assert (decision.route, decision.reason) == (Route.REFERENCE, None)
    else:
        # Their baseline is the cut plan; the text join is not theirs to fall back to.
        assert (decision.route, decision.reason) == (Route.BASELINE, reason)


def test_a_lora_matters_only_with_fast_generation() -> None:
    no_loras = replace(_READY, still_lora_resolved=False, ref2va_lora_resolved=False)
    fast = decide_reference_route(TEXT, no_loras, text_join_admitted=True)
    assert fast.reason is Reason.STILL_ASSETS_MISSING
    standard = replace(no_loras, fast_generation=False)
    decision = decide_reference_route(TEXT, standard, text_join_admitted=True)
    assert (decision.route, decision.reason) == (Route.REFERENCE, None)


def test_a_fact_that_is_not_a_plain_boolean_is_refused() -> None:
    for item in fields(ReferenceRouteFactsV1):
        with pytest.raises(ValueError, match="reference_route_facts"):
            replace(_READY, **{item.name: 1})  # type: ignore[arg-type]


def _reason_table() -> dict[str, object]:
    """Every combination of facts of a text-only film, with the one reason it is told.

    A row is ``[number, reason]``: bit ``i`` of ``number`` is the fact named at ``order[i]``.
    """
    names = [item.name for item in fields(ReferenceRouteFactsV1)]
    rows: list[list[object]] = []
    for number in range(2 ** len(names)):
        values = {name: bool(number >> index & 1) for index, name in enumerate(names)}
        decision = decide_reference_route(
            TEXT, ReferenceRouteFactsV1(**values), text_join_admitted=False
        )
        rows.append([number, None if decision.reason is None else decision.reason.value])
    return {"order": names, "rows": rows}


def test_the_browser_reads_the_same_reason_for_every_combination_of_facts() -> None:
    """The browser mirrors the order; both ends read one pinned table, so neither can drift."""
    path = Path(__file__).parent / "fixtures" / "reference_route_reasons_v1.json"
    assert json.loads(path.read_text("utf-8")) == _reason_table()
