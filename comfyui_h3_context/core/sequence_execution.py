"""What a planned sequence runs as, kept apart from what it was planned from.

A text-only plan keeps its text source, its semantic authority and its T2VA task mode. When it
executes as Ref2VA, a descriptor says so, and says where the one reference comes from: a still that
is generated before segment 1 (the card), or references the user supplied. Pure.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import Enum
from typing import Final

from .canonical import canonical_fingerprint

EXECUTION_DESCRIPTOR_SCHEMA: Final = "h3.context.sequence_execution_descriptor.v1"
EXECUTION_MODE_REF2VA: Final = "ref2va"
_FINGERPRINT: Final = re.compile(r"sha256:[0-9a-f]{64}\Z")


class SequenceExecutionError(ValueError):
    """A closed refusal about an execution descriptor."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class ExecutionOriginV1(str, Enum):
    TEXT_ONLY = "text_only"
    USER_REFERENCES = "user_references"


class CardStateV1(str, Enum):
    PENDING = "pending"
    READY = "ready"


def _is_fingerprint(value: object) -> bool:
    return type(value) is str and _FINGERPRINT.match(value) is not None


@dataclass(frozen=True, slots=True)
class ReferenceCardV1:
    """The generated reference: the recipe it is made by and, once adopted, its receipt."""

    state: CardStateV1
    recipe_key: str
    receipt_fingerprint: str | None

    def __post_init__(self) -> None:
        if type(self.state) is not CardStateV1 or not _is_fingerprint(self.recipe_key):
            raise SequenceExecutionError("execution_descriptor_card")
        adopted = self.state is CardStateV1.READY
        if adopted != _is_fingerprint(self.receipt_fingerprint) or (
            not adopted and self.receipt_fingerprint is not None
        ):
            raise SequenceExecutionError("execution_descriptor_card")

    def to_wire(self) -> dict[str, object]:
        return {
            "state": self.state.value,
            "recipe_key": self.recipe_key,
            "receipt_fingerprint": self.receipt_fingerprint,
        }


@dataclass(frozen=True, slots=True)
class SequenceExecutionDescriptorV1:
    """Exactly three forms: a text-only plan with a pending or a ready card, or user references."""

    origin: ExecutionOriginV1
    card: ReferenceCardV1 | None

    def __post_init__(self) -> None:
        if type(self.origin) is not ExecutionOriginV1 or (
            self.card is not None and type(self.card) is not ReferenceCardV1
        ):
            raise SequenceExecutionError("execution_descriptor")
        # CRITICAL: a text-only plan has no reference but its card, and a plan with the user's
        # references never makes one. A descriptor with neither would run Ref2VA with an empty
        # reference slot; one with both would put two pictures in a slot that holds one.
        if (self.origin is ExecutionOriginV1.TEXT_ONLY) != (self.card is not None):
            raise SequenceExecutionError("execution_descriptor_combination")

    @classmethod
    def pending_text_only(cls, recipe_key: str) -> SequenceExecutionDescriptorV1:
        return cls(
            ExecutionOriginV1.TEXT_ONLY,
            ReferenceCardV1(CardStateV1.PENDING, recipe_key, None),
        )

    @classmethod
    def user_references(cls) -> SequenceExecutionDescriptorV1:
        return cls(ExecutionOriginV1.USER_REFERENCES, None)

    def adopt_card(self, receipt_fingerprint: str) -> SequenceExecutionDescriptorV1:
        """The ready form of a pending card. Adoption happens once."""

        if self.card is None or self.card.state is not CardStateV1.PENDING:
            raise SequenceExecutionError("execution_card_not_pending")
        return SequenceExecutionDescriptorV1(
            self.origin,
            ReferenceCardV1(CardStateV1.READY, self.card.recipe_key, receipt_fingerprint),
        )

    def require_authorizable(self) -> SequenceExecutionDescriptorV1:
        """This descriptor, unless its card is still to be made: a sequence has no pending form."""

        if self.card is not None and self.card.state is CardStateV1.PENDING:
            raise SequenceExecutionError("execution_card_pending")
        return self

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": EXECUTION_DESCRIPTOR_SCHEMA,
            "execution_mode": EXECUTION_MODE_REF2VA,
            "origin": self.origin.value,
            "card": None if self.card is None else self.card.to_wire(),
        }

    @classmethod
    def from_wire(cls, value: object) -> SequenceExecutionDescriptorV1:
        if (
            type(value) is not dict
            or set(value) != {"schema", "execution_mode", "origin", "card"}
            or value["schema"] != EXECUTION_DESCRIPTOR_SCHEMA
            or value["execution_mode"] != EXECUTION_MODE_REF2VA
        ):
            raise SequenceExecutionError("execution_descriptor")
        raw = value["card"]
        try:
            origin = ExecutionOriginV1(value["origin"])
            if raw is None:
                return cls(origin, None)
            if type(raw) is not dict or set(raw) != {"state", "recipe_key", "receipt_fingerprint"}:
                raise SequenceExecutionError("execution_descriptor_card")
            card = ReferenceCardV1(
                CardStateV1(raw["state"]), raw["recipe_key"], raw["receipt_fingerprint"]
            )
        except SequenceExecutionError:
            raise
        except ValueError:
            raise SequenceExecutionError("execution_descriptor") from None
        return cls(origin, card)

    @property
    def fingerprint(self) -> str:
        return canonical_fingerprint(self.to_wire())


__all__ = [
    "EXECUTION_DESCRIPTOR_SCHEMA",
    "EXECUTION_MODE_REF2VA",
    "CardStateV1",
    "ExecutionOriginV1",
    "ReferenceCardV1",
    "SequenceExecutionDescriptorV1",
    "SequenceExecutionError",
]
