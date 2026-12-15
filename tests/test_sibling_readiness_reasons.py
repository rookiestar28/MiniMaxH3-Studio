"""Two more causes of a missing canonical lowering hold readiness under reasons of their own.

A plan whose intent graph declares subjects (the "H3 Intent Graph Producer" node feeding the Plan
node), and a segment whose rendered prompt is over the lowering's bound, used to hold under
``qualification_host_bindings_unavailable``, whose text tells the user to update ComfyUI. These
drive the actual Production import, canonical materializer and producer with the model-free host and
loaded-source observation of ``test_native_source_admission_producer``, so every hold is the
product's own. The graph comes from the public node; the long segments come from reviewed storyboard
rows, as a user's script splits into them.
"""

from typing import Any

import pytest
from native_source_doubles import EQUIVALENT_BLOB, observed_source
from test_native_source_admission_producer import _CHANGED, _prepare, _ready_environment

from comfyui_h3_context.adapters import managed_mode_qualification as producer_module
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.adapters.production_context_materializer import (
    MAX_PRODUCTION_CANONICAL_LOWERING_PROMPT_LENGTH as BOUND,
)
from comfyui_h3_context.adapters.production_context_materializer import (
    claim_canonical_production_materialization,
)
from comfyui_h3_context.core.downstream_producer import build_manual_hard_constraints
from comfyui_h3_context.core.production_storyboard import StoryboardShotV1
from comfyui_h3_context.evidence_producer_nodes import H3IntentGraphProducerNode
from comfyui_h3_context.nodes import H3ContextRequestNode, H3ReferenceRegistryNode

_SUBJECTS = "qualification_segment_intent_graph_subjects"
_LONG = "qualification_segment_prompt_too_long"
_CONSTRAINED = "qualification_segment_hard_constrained"

# What the node is given: a declared subject, with and without an action.
_GRAPHS: dict[str, dict[str, str]] = {
    "subject_and_action": {"subject_label": "traveler", "action_description": "crosses the room"},
    "subject_only": {"subject_label": "traveler"},
}


def _qualified_source() -> Any:
    return observed_source(EQUIVALENT_BLOB)


def _graph(subject_label: str = "", action_description: str = "") -> Any:
    """An explicit intent graph from the public node, for the same 10 s text-to-video request."""

    request = H3ContextRequestNode().build_request("t2va", "A blue sphere turns slowly.", 10.0)[0]
    registry = H3ReferenceRegistryNode().build_registry()[0]
    return H3IntentGraphProducerNode().produce(
        request, registry, subject_label=subject_label, action_description=action_description
    )[0]


def _prose(length: int) -> str:
    """Prose of exactly ``length`` characters that neither starts nor ends with a space."""

    text = ("blue sphere " * (length // 12 + 1))[:length]
    return text[:-1] + "x" if text.endswith(" ") else text


_SECOND = StoryboardShotV1("reviewed_2", 2, 10_000, 20_000, "The same sphere stops.")


def _single(first: str, **fields: Any) -> tuple[StoryboardShotV1, ...]:
    """Two reviewed rows, one per 10 s segment; only the first is varied."""

    return (StoryboardShotV1("reviewed_1", 1, 0, 10_000, first, **fields), _SECOND)


def _several(count: int, each: int) -> tuple[StoryboardShotV1, ...]:
    """``count`` short rows that share the first segment, then the second segment's row."""

    step = 10_000 // count
    shots = tuple(
        StoryboardShotV1(f"reviewed_{n}", n, (n - 1) * step, n * step, _prose(each))
        for n in range(1, count + 1)
    )
    last = StoryboardShotV1(f"reviewed_{count + 1}", count + 1, 10_000, 20_000, "The sphere stops.")
    return (*shots, last)


# Name -> keyword arguments of ``_ready_environment``. The first four hold; the rest qualify.
def _case(name: str) -> dict[str, Any]:
    return {
        "control": {},
        "subject_and_action": {"intent_graph": _graph(**_GRAPHS["subject_and_action"])},
        "subject_only": {"intent_graph": _graph(**_GRAPHS["subject_only"])},
        "single_long_row": {"rows": _single(_prose(5_000))},
        # Five rows of 900 characters: each is far under the bound, the segment is not.
        "many_short_rows": {"rows": _several(5, 900)},
        "graph_without_subjects": {"intent_graph": _graph()},
        "dialogue_without_subjects": {
            "rows": _single("A blue sphere turns slowly.", exact_dialogue=("Hello there.",))
        },
    }[name]


_HELD = {
    "subject_and_action": _SUBJECTS,
    "subject_only": _SUBJECTS,
    "single_long_row": _LONG,
    "many_short_rows": _LONG,
}
_QUALIFIED = ("control", "graph_without_subjects", "dialogue_without_subjects")


@pytest.mark.parametrize("name", list(_HELD))
def test_each_cause_holds_under_its_own_reason(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    service, registry, selection, _clock, _facts, sidebar, _calls, _count = _ready_environment(
        monkeypatch, source=_qualified_source(), **_case(name)
    )
    before = set(sidebar._entries)
    held = _prepare(service, selection, f"prepare.{name}")
    # The host is fine and the plan is plannable; only the cause is named.
    assert (held["status"], held["reason"]) == ("held", _HELD[name])
    assert held["qualification"] is None and held["qualification_fingerprint"] is None
    assert registry._current is None and set(sidebar._entries) == before
    with pytest.raises(ProductionWorkbenchError) as raised:
        registry._producer.observe(**selection)
    assert (raised.value.code, raised.value.status) == (_HELD[name], 409)
    assert set(sidebar._entries) == before


@pytest.mark.parametrize("name", _QUALIFIED)
def test_the_controls_still_qualify(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    # The plain control, an explicit graph that declares no subject, and a segment with typed
    # exact-dialogue rows and no declared subject (the R-B shape): none of them is a cause.
    service, registry, selection, _clock, _facts, sidebar, _calls, _count = _ready_environment(
        monkeypatch, source=_qualified_source(), **_case(name)
    )
    before = set(sidebar._entries)
    prepared = _prepare(service, selection, f"prepare.{name}")
    assert (prepared["status"], prepared["reason"]) == ("ready", "qualified")
    assert registry._current is not None and set(sidebar._entries) == before


@pytest.mark.parametrize(
    ("excess", "expected"), [(0, ("ready", "qualified")), (1, ("held", _LONG))]
)
def test_the_bound_is_the_lowerings_own(
    monkeypatch: pytest.MonkeyPatch, excess: int, expected: tuple[str, str]
) -> None:
    # The first segment's rendered prompt is the lowering's input, so the boundary is built from
    # the real rendered length: exactly the bound qualifies and one character more holds.
    probe: list[Any] = []
    _ready_environment(
        monkeypatch, source=_qualified_source(), rows=_single(_prose(1_000)), proposal_sink=probe
    )
    overhead = len(probe[0]["proposal"]["segments"][0]["local_prompt"]) - 1_000
    sink: list[Any] = []
    service, registry, selection, _clock, _facts, _sidebar, _calls, _count = _ready_environment(
        monkeypatch,
        source=_qualified_source(),
        rows=_single(_prose(BOUND - overhead + excess)),
        proposal_sink=sink,
    )
    assert len(sink[0]["proposal"]["segments"][0]["local_prompt"]) == BOUND + excess
    prepared = _prepare(service, selection, "prepare.boundary")
    assert (prepared["status"], prepared["reason"]) == expected
    assert (registry._current is not None) is (expected[0] == "ready")


@pytest.mark.parametrize(
    ("source_kind", "reason"),
    [
        ("unrecognized", "native_source_structure_unrecognized"),
        ("unavailable", "qualification_composition_unqualified"),
    ],
)
@pytest.mark.parametrize("name", ["subject_and_action", "single_long_row"])
def test_a_host_reason_precedes_both_new_reasons(
    monkeypatch: pytest.MonkeyPatch, source_kind: str, reason: str, name: str
) -> None:
    # CRITICAL: a user cannot fix a host problem by editing a node or a row, so these checks come
    # after the composition and source checks.
    source = (
        observed_source(EQUIVALENT_BLOB, check=_CHANGED) if source_kind == "unrecognized" else None
    )
    service, registry, selection, _clock, _facts, sidebar, _calls, _count = _ready_environment(
        monkeypatch, source=source, **_case(name)
    )
    before = set(sidebar._entries)
    held = _prepare(service, selection, f"prepare.{source_kind}.{name}")
    assert (held["status"], held["reason"]) == ("held", reason)
    assert registry._current is None and set(sidebar._entries) == before


@pytest.mark.parametrize("name", ["subject_and_action", "single_long_row"])
def test_the_hard_constraint_reason_precedes_both_new_reasons(
    monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    service, registry, selection, _clock, _facts, _sidebar, _calls, _count = _ready_environment(
        monkeypatch,
        source=_qualified_source(),
        constraints=build_manual_hard_constraints(timing_start="1.0", timing_end="3.0"),
        **_case(name),
    )
    held = _prepare(service, selection, f"prepare.constrained.{name}")
    assert (held["status"], held["reason"]) == ("held", _CONSTRAINED)
    assert registry._current is None


def test_the_subjects_reason_precedes_the_length_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    # The subjects remedy, describing them in the rows, adds text; so it is named first.
    service, registry, selection, _clock, _facts, _sidebar, _calls, _count = _ready_environment(
        monkeypatch,
        source=_qualified_source(),
        **{**_case("subject_and_action"), **_case("single_long_row")},
    )
    held = _prepare(service, selection, "prepare.both")
    assert (held["status"], held["reason"]) == ("held", _SUBJECTS)
    assert registry._current is None


@pytest.mark.parametrize("name", ["control", *_HELD, *_QUALIFIED[1:]])
def test_a_cause_and_a_missing_lowering_go_together(
    monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    # Premise pin. Each new reason only names a hold that already happens: a plan with declared
    # subjects never equals its canonical rebuild, and a prompt over the bound is refused outright,
    # so either way the segment has no canonical lowering, and every mode needs one to qualify. A
    # plan with neither cause keeps its lowering. If a later change certifies either shape, this
    # test fails: retire the reason with that change.
    seen: list[tuple[bool, bool, bool]] = []

    def spy(claim: Any) -> Any:
        snapshot = claim_canonical_production_materialization(claim)
        seen.append(
            (
                snapshot.canonical_lowering is None,
                bool(snapshot.report.plan.intent_graph.subjects),
                len(snapshot.report.request.user_intent) > BOUND,
            )
        )
        return snapshot

    monkeypatch.setattr(producer_module, "claim_canonical_production_materialization", spy)
    service, _registry, selection, _clock, _facts, _sidebar, _calls, _count = _ready_environment(
        monkeypatch, source=_qualified_source(), **_case(name)
    )
    _prepare(service, selection, f"prepare.premise.{name}")
    assert seen, "the producer materialized no segment"
    assert all(missing == (subjects or long) for missing, subjects, long in seen), seen
    assert any(subjects for _missing, subjects, _long in seen) is (_HELD.get(name) == _SUBJECTS)
    assert any(long for _missing, _subjects, long in seen) is (_HELD.get(name) == _LONG)
