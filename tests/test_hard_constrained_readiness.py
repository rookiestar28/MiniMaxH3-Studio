"""A segment that keeps a hard constraint holds managed readiness under a reason of its own.

These drive the actual Production import, canonical materializer and producer with the model-free
host and loaded-source observation of ``test_native_source_admission_producer``, so every hold is
the product's own. The six kinds are the inputs of the "H3 Hard Constraint Producer" node, built by
the same ``build_manual_hard_constraints`` the node calls.
"""

from typing import Any

import pytest
from native_source_doubles import EQUIVALENT_BLOB, observed_source
from test_native_source_admission_producer import _CHANGED, _prepare, _ready_environment

from comfyui_h3_context.adapters import managed_mode_qualification as producer_module
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.adapters.production_context_materializer import (
    claim_canonical_production_materialization,
)
from comfyui_h3_context.core.constraints import HardConstraintSet
from comfyui_h3_context.core.downstream_producer import build_manual_hard_constraints

_REASON = "qualification_segment_hard_constrained"

# One input of each kind the node builds. Each is owned by exactly one segment of the two-segment
# plan (the timing window lies inside segment 1; the text kinds appear in the segment prompts).
_KINDS: dict[str, dict[str, str]] = {
    "timing": {"timing_start": "1.0", "timing_end": "3.0"},
    "dialogue": {"dialogue": "Hello there.", "dialogue_speaker": "Ana"},
    "visible_text": {"visible_text": "OPEN"},
    "required_content": {"required_content": "blue sphere"},
    "forbidden_content": {"forbidden_content": "a logo"},
    "keep_directive": {"keep_target": "subject", "keep_value": "the sphere"},
}


def _qualified_source() -> Any:
    return observed_source(EQUIVALENT_BLOB)


@pytest.mark.parametrize("kind", list(_KINDS))
def test_each_kind_of_hard_constraint_holds_under_its_own_reason(
    monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    service, registry, selection, _clock, _facts, sidebar, _calls, _count = _ready_environment(
        monkeypatch,
        source=_qualified_source(),
        constraints=build_manual_hard_constraints(**_KINDS[kind]),
    )
    before = set(sidebar._entries)
    held = _prepare(service, selection, f"prepare.{kind}")
    # The host is fine and the plan is plannable; only the constraint is named.
    assert (held["status"], held["reason"]) == ("held", _REASON)
    assert held["qualification"] is None and held["qualification_fingerprint"] is None
    assert registry._current is None and set(sidebar._entries) == before
    with pytest.raises(ProductionWorkbenchError) as raised:
        registry._producer.observe(**selection)
    assert (raised.value.code, raised.value.status) == (_REASON, 409)
    assert set(sidebar._entries) == before


def test_the_constraint_free_control_still_qualifies(monkeypatch: pytest.MonkeyPatch) -> None:
    service, registry, selection, _clock, _facts, sidebar, _calls, _count = _ready_environment(
        monkeypatch, source=_qualified_source(), constraints=build_manual_hard_constraints()
    )
    before = set(sidebar._entries)
    prepared = _prepare(service, selection, "prepare.control")
    assert (prepared["status"], prepared["reason"]) == ("ready", "qualified")
    assert registry._current is not None and set(sidebar._entries) == before


@pytest.mark.parametrize(
    ("source_kind", "reason"),
    [
        # A source that was read and matches no audited lineage keeps its own advice.
        ("unrecognized", "native_source_structure_unrecognized"),
        # A missing native source keeps the generic host reason.
        ("unavailable", "qualification_composition_unqualified"),
    ],
)
def test_a_host_reason_precedes_the_constraint_reason(
    monkeypatch: pytest.MonkeyPatch, source_kind: str, reason: str
) -> None:
    # CRITICAL: the user cannot fix a host problem by editing constraints, so the hard-constraint
    # check must come after the composition and source checks. Moving it to the top of the segment
    # loop would tell a user whose host needs an update to edit a node.
    source = (
        observed_source(EQUIVALENT_BLOB, check=_CHANGED) if source_kind == "unrecognized" else None
    )
    service, registry, selection, _clock, _facts, sidebar, _calls, _count = _ready_environment(
        monkeypatch,
        source=source,
        constraints=build_manual_hard_constraints(**_KINDS["timing"]),
    )
    before = set(sidebar._entries)
    held = _prepare(service, selection, f"prepare.{source_kind}")
    assert (held["status"], held["reason"]) == ("held", reason)
    assert registry._current is None and set(sidebar._entries) == before


@pytest.mark.parametrize("kind", ["control", *_KINDS])
def test_a_constraint_set_and_a_missing_lowering_go_together(
    monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    # Premise pin. The new reason only names a hold that already happens, because a segment with a
    # non-empty constraint set never has a canonical lowering and every mode needs one to qualify.
    # If a later change certifies constraints, this test fails: retire the reason with that change.
    seen: list[tuple[bool, bool]] = []

    def spy(claim: Any) -> Any:
        snapshot = claim_canonical_production_materialization(claim)
        seen.append(
            (
                snapshot.canonical_lowering is None,
                snapshot.report.request.hard_constraints != HardConstraintSet.empty(),
            )
        )
        return snapshot

    monkeypatch.setattr(producer_module, "claim_canonical_production_materialization", spy)
    inputs = {} if kind == "control" else _KINDS[kind]
    service, _registry, selection, _clock, _facts, _sidebar, _calls, _count = _ready_environment(
        monkeypatch,
        source=_qualified_source(),
        constraints=build_manual_hard_constraints(**inputs),
    )
    _prepare(service, selection, f"prepare.premise.{kind}")
    assert seen, "the producer materialized no segment"
    assert all(missing == constrained for missing, constrained in seen), seen
    assert any(constrained for _missing, constrained in seen) is (kind != "control")
