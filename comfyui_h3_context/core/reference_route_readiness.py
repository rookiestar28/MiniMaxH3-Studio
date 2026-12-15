"""Whether a long film runs on the reference route, and what it runs as when it cannot.

Two model families are resolved apart: the image family makes the still of a text-only film, and the
reference family runs every segment. Pure; the caller observes the host and the model selection.
"""

from __future__ import annotations

from dataclasses import dataclass, fields
from enum import Enum

from .sequence_execution import ExecutionOriginV1


class ReferenceRouteReasonV1(str, Enum):
    """Why the reference route is not taken. Declaration order is the order they are read in."""

    CONTINUATION_UNAVAILABLE = "continuation_unavailable"
    STILL_NODE_MISSING = "still_node_missing"
    STILL_ASSETS_MISSING = "still_assets_missing"
    R2V_TEMPLATE_MISSING = "r2v_template_missing"
    REF2VA_MODEL_MISSING = "ref2va_model_missing"
    REF2VA_LORA_MISSING = "ref2va_lora_missing"
    #: A segment prompt has no room for the sentence that names the reference picture.
    REFERENCE_PROMPT_TOO_LONG = "reference_prompt_too_long"


class ReferenceRouteV1(str, Enum):
    #: Every segment is a Ref2VA child carrying the card or the user's references.
    REFERENCE = "reference"
    #: A text-only film joined as it is without a reference.
    TEXT_JOIN = "text_join"
    #: The plan as it ran before this route existed: its typed hold or its authorized cuts.
    BASELINE = "baseline"


@dataclass(frozen=True, slots=True)
class ReferenceRouteFactsV1:
    continuation_available: bool
    still_node_present: bool
    still_model_resolved: bool
    still_lora_resolved: bool
    r2v_template_present: bool
    ref2va_model_resolved: bool
    ref2va_lora_resolved: bool
    #: ``reference_segment_execution.reference_prompts_fit`` against the lowering's bound.
    reference_prompts_fit: bool
    fast_generation: bool

    def __post_init__(self) -> None:
        if any(type(getattr(self, item.name)) is not bool for item in fields(self)):
            raise ValueError("reference_route_facts")


@dataclass(frozen=True, slots=True)
class ReferenceRouteDecisionV1:
    route: ReferenceRouteV1
    reason: ReferenceRouteReasonV1 | None


def decide_reference_route(
    origin: ExecutionOriginV1, facts: ReferenceRouteFactsV1, *, text_join_admitted: bool
) -> ReferenceRouteDecisionV1:
    """The route for a film of ``origin``. A film with the user's references makes no still."""

    text_only = origin is ExecutionOriginV1.TEXT_ONLY
    # A LoRA is needed only with fast generation on; the standard path has no LoRA node.
    still_assets = facts.still_model_resolved and (
        facts.still_lora_resolved or not facts.fast_generation
    )
    unmet = {
        ReferenceRouteReasonV1.CONTINUATION_UNAVAILABLE: not facts.continuation_available,
        ReferenceRouteReasonV1.STILL_NODE_MISSING: text_only and not facts.still_node_present,
        ReferenceRouteReasonV1.STILL_ASSETS_MISSING: text_only and not still_assets,
        ReferenceRouteReasonV1.R2V_TEMPLATE_MISSING: not facts.r2v_template_present,
        ReferenceRouteReasonV1.REF2VA_MODEL_MISSING: not facts.ref2va_model_resolved,
        ReferenceRouteReasonV1.REF2VA_LORA_MISSING: (
            facts.fast_generation and not facts.ref2va_lora_resolved
        ),
        # The user's own references need no sentence, so their prompts never grow.
        ReferenceRouteReasonV1.REFERENCE_PROMPT_TOO_LONG: (
            text_only and not facts.reference_prompts_fit
        ),
    }
    reason = next((item for item in ReferenceRouteReasonV1 if unmet[item]), None)
    if reason is None:
        return ReferenceRouteDecisionV1(ReferenceRouteV1.REFERENCE, None)
    # CRITICAL: without host continuation there is no join of any kind, so the text join is not a
    # fallback for that reason. Offering it would start a plan the host cannot finish.
    if (
        text_only
        and text_join_admitted
        and reason is not ReferenceRouteReasonV1.CONTINUATION_UNAVAILABLE
    ):
        return ReferenceRouteDecisionV1(ReferenceRouteV1.TEXT_JOIN, reason)
    return ReferenceRouteDecisionV1(ReferenceRouteV1.BASELINE, reason)


__all__ = [
    "ReferenceRouteDecisionV1",
    "ReferenceRouteFactsV1",
    "ReferenceRouteReasonV1",
    "ReferenceRouteV1",
    "decide_reference_route",
]
