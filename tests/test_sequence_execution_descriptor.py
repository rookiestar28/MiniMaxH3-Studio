"""The execution descriptor: what a plan runs as, kept apart from what it was planned from.

A text-only plan stays a text plan in its source and semantic authority; the descriptor says that it
executes as Ref2VA and where its one reference comes from. Only three combinations exist.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from comfyui_h3_context.core.sequence_execution import (
    SequenceExecutionDescriptorV1,
    SequenceExecutionError,
)

_RECIPE = "sha256:" + "a" * 64
_RECEIPT = "sha256:" + "b" * 64
_SCHEMA = "h3.context.sequence_execution_descriptor.v1"
# The client decodes the same file, so both ends accept and refuse the same descriptors.
_SHARED = json.loads(
    (Path(__file__).parent / "fixtures/sequence_execution_descriptor_v1.json").read_text(
        encoding="utf-8"
    )
)


def _pending() -> SequenceExecutionDescriptorV1:
    return SequenceExecutionDescriptorV1.pending_text_only(_RECIPE)


def test_the_three_legal_forms_and_their_wire() -> None:
    assert _pending().to_wire() == {
        "schema": _SCHEMA,
        "execution_mode": "ref2va",
        "origin": "text_only",
        "card": {"state": "pending", "recipe_key": _RECIPE, "receipt_fingerprint": None},
    }
    assert _pending().adopt_card(_RECEIPT).to_wire() == {
        "schema": _SCHEMA,
        "execution_mode": "ref2va",
        "origin": "text_only",
        "card": {"state": "ready", "recipe_key": _RECIPE, "receipt_fingerprint": _RECEIPT},
    }
    assert SequenceExecutionDescriptorV1.user_references().to_wire() == {
        "schema": _SCHEMA,
        "execution_mode": "ref2va",
        "origin": "user_references",
        "card": None,
    }


@pytest.mark.parametrize(
    "descriptor",
    [
        _pending(),
        _pending().adopt_card(_RECEIPT),
        SequenceExecutionDescriptorV1.user_references(),
    ],
    ids=["pending", "ready", "user_references"],
)
def test_the_wire_decodes_to_the_same_descriptor(
    descriptor: SequenceExecutionDescriptorV1,
) -> None:
    decoded = SequenceExecutionDescriptorV1.from_wire(descriptor.to_wire())
    assert decoded == descriptor
    assert decoded.fingerprint == descriptor.fingerprint


def test_the_three_forms_have_three_fingerprints() -> None:
    forms = (
        _pending(),
        _pending().adopt_card(_RECEIPT),
        SequenceExecutionDescriptorV1.user_references(),
    )
    assert len({form.fingerprint for form in forms}) == 3


def test_only_a_ready_card_or_user_references_may_be_authorized() -> None:
    with pytest.raises(SequenceExecutionError, match="execution_card_pending"):
        _pending().require_authorizable()
    for form in (_pending().adopt_card(_RECEIPT), SequenceExecutionDescriptorV1.user_references()):
        assert form.require_authorizable() is form


def test_only_a_pending_card_can_be_adopted() -> None:
    for form in (_pending().adopt_card(_RECEIPT), SequenceExecutionDescriptorV1.user_references()):
        with pytest.raises(SequenceExecutionError, match="execution_card_not_pending"):
            form.adopt_card(_RECEIPT)


def _wire(**changes: object) -> dict[str, object]:
    wire = _pending().to_wire()
    wire.update(changes)
    return wire


def _card(**changes: object) -> dict[str, object]:
    card: dict[str, object] = {
        "state": "pending",
        "recipe_key": _RECIPE,
        "receipt_fingerprint": None,
    }
    card.update(changes)
    return card


@pytest.mark.parametrize(
    "wire",
    [
        _wire(origin="user_references"),
        _wire(card=None),
        _wire(execution_mode="t2va"),
        _wire(origin="frames"),
        _wire(schema="h3.context.sequence_execution_descriptor.v2"),
        _wire(extra=True),
        {key: value for key, value in _wire().items() if key != "card"},
        _wire(card=_card(state="ready")),
        _wire(card=_card(receipt_fingerprint=_RECEIPT)),
        _wire(card=_card(state="failed")),
        _wire(card=_card(recipe_key="sha256:short")),
        _wire(card=_card(recipe_key=None)),
        _wire(card={"state": "pending", "recipe_key": _RECIPE}),
        _wire(card=_card(extra=True)),
        _wire(card="pending"),
        None,
        [],
    ],
)
def test_every_other_combination_is_refused(wire: object) -> None:
    with pytest.raises(SequenceExecutionError, match="execution_descriptor"):
        SequenceExecutionDescriptorV1.from_wire(wire)


@pytest.mark.parametrize("name", sorted(_SHARED["legal"]))
def test_each_shared_legal_descriptor_reads_back_unchanged(name: str) -> None:
    wire = _SHARED["legal"][name]
    assert SequenceExecutionDescriptorV1.from_wire(wire).to_wire() == wire


@pytest.mark.parametrize("name", sorted(_SHARED["illegal"]))
def test_each_shared_illegal_descriptor_is_refused(name: str) -> None:
    with pytest.raises(SequenceExecutionError, match="execution_descriptor"):
        SequenceExecutionDescriptorV1.from_wire(_SHARED["illegal"][name])
