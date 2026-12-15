"""What each segment of a text-only long film runs once its reference still has been adopted.

The proposal stays the user's text-only plan. This derives, from it once its card is ready,
the facts of the Ref2VA run for each segment: its prompt in the full-reference layout,
whether the segment continues from its predecessor's tail, and whether it must keep its own. Pure.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from typing import Final

from .contracts import (
    CURRENT_PROFILE_VERSION,
    AssetRole,
    MediaKind,
    ProfileIdentity,
    PromptProfile,
    TaskMode,
)
from .production_storyboard import (
    ProposalSegmentV1,
    SegmentationProposalV2,
    SegmentationProposalV3,
)
from .registry import ReferenceAsset
from .sequence_continuation import JOIN_CONTINUATION_V1
from .sequence_execution import CardStateV1, ExecutionOriginV1

#: Tells the model what the one reference picture is. The wording the study ran, byte for byte.
REFERENCE_BINDING_SENTENCE: Final = "<Picture 1> shows the subject of the film."
#: The still as each child holds it: its one asset, in the Registry node's first picture slot.
REFERENCE_CARD_ASSET: Final = ReferenceAsset("image_1", MediaKind.IMAGE, AssetRole.REFERENCE, 1)
#: The prompt profile of a child that carries it.
REFERENCE_CHILD_PROFILE: Final = ProfileIdentity(
    PromptProfile.FULL_REFERENCE, CURRENT_PROFILE_VERSION
)

_TEXT_DESCRIPTION_HEADING: Final = "integrated_multimodal_description: "
_LAYOUT_HEAD: Final = (
    f"subject_definitions: {REFERENCE_BINDING_SENTENCE}\n\n"
    "summary: N/A\n\n"
    "retention_analysis: N/A\n\n"
    "detailed_description: "
)


class ReferenceSegmentExecutionError(ValueError):
    """A closed refusal about a segment's execution. The message never carries any prompt text."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True, slots=True)
class ReferenceSegmentExecutionV1:
    """One segment of the run: every one carries the still; the two flags describe its tail."""

    segment_id: str
    ordinal: int
    carries_pin: bool
    captures_tail: bool
    # IMPORTANT: the prompt holds the user's words and stays out of ``repr``.
    prompt: str = field(repr=False)


def reference_prompt(local_prompt: str) -> str:
    """The exact string the reference route submits for a segment of a text-only film.

    ``local_prompt`` is the segment's text-only render. Its description and sound sections come
    through byte for byte.
    """

    # CRITICAL: a Ref2VA child must pass the full-reference validator, which refuses the text-only
    # render with the sentence added after it (four sections missing, wrong order). Do not go back
    # to appending: the film would make its still and then fail at its first segment.
    if not local_prompt.startswith(_TEXT_DESCRIPTION_HEADING):
        raise ReferenceSegmentExecutionError("reference_execution_prompt_shape")
    return _LAYOUT_HEAD + local_prompt.removeprefix(_TEXT_DESCRIPTION_HEADING)


def runs_on_the_card(proposal: object) -> bool:
    """Whether ``proposal`` is a text-only film whose still has been adopted."""

    if not isinstance(proposal, SegmentationProposalV3):
        return False
    card = proposal.execution.card
    return card is not None and card.state is CardStateV1.READY


def executed_segment(proposal: object, segment: ProposalSegmentV1) -> ProposalSegmentV1:
    """``segment`` as it runs: itself, except in a text-only film whose still has been adopted.

    Everything the planner decided stays: identity, span, shots and join. ``segment`` may be a
    degraded cut; the caller has already established that it comes from ``proposal``.
    """

    # CRITICAL: whoever builds a child and whoever checks what was built must both come through
    # here. The proposal keeps the text-only segment, so comparing a child against it directly
    # refuses every child of a ready film.
    if not runs_on_the_card(proposal):
        return segment
    return replace(
        segment,
        task_mode=TaskMode.REF2VA,
        asset_ids=(REFERENCE_CARD_ASSET.asset_id,),
        local_prompt=reference_prompt(segment.local_prompt),
    )


def reference_prompts_fit(proposal: SegmentationProposalV2, *, max_prompt_length: int) -> bool:
    """Whether every segment fits in the layout. One that does not rules out the whole film.

    ``max_prompt_length`` is the canonical lowering's bound, counted as the lowering counts it:
    in code points, so a browser that shows this must not use its own UTF-16 length.
    """

    return all(
        len(reference_prompt(segment.local_prompt)) <= max_prompt_length
        for segment in proposal.segments
    )


def derive_reference_segment_executions(
    proposal: SegmentationProposalV3, *, max_prompt_length: int
) -> tuple[ReferenceSegmentExecutionV1, ...]:
    """The segments of an adopted text-only film, in order.

    ``max_prompt_length`` is the caller's own prompt bound, held against the complete layout.
    """

    if type(proposal) is not SegmentationProposalV3:
        raise ReferenceSegmentExecutionError("reference_execution_proposal")
    if proposal.execution.origin is not ExecutionOriginV1.TEXT_ONLY:
        raise ReferenceSegmentExecutionError("reference_execution_origin")
    proposal.execution.require_authorizable()
    # CRITICAL: refuse, never trim. Cutting would drop the user's words or the section that tells
    # the model what the picture is, and the film would run without saying so.
    if not reference_prompts_fit(proposal, max_prompt_length=max_prompt_length):
        raise ReferenceSegmentExecutionError("reference_execution_prompt_too_long")
    # The planner's boundaries are read, never judged again: a joined segment lies inside one shot,
    # so it gets the predecessor's tail; a segment after a shot change gets the still alone.
    joined = tuple(segment.join_policy == JOIN_CONTINUATION_V1 for segment in proposal.segments)
    return tuple(
        ReferenceSegmentExecutionV1(
            segment_id=segment.segment_id,
            ordinal=segment.ordinal,
            carries_pin=carries_pin,
            captures_tail=captures_tail,
            prompt=reference_prompt(segment.local_prompt),
        )
        for segment, carries_pin, captures_tail in zip(
            proposal.segments, joined, (*joined[1:], False), strict=True
        )
    )


__all__ = [
    "REFERENCE_BINDING_SENTENCE",
    "REFERENCE_CARD_ASSET",
    "REFERENCE_CHILD_PROFILE",
    "ReferenceSegmentExecutionError",
    "ReferenceSegmentExecutionV1",
    "derive_reference_segment_executions",
    "executed_segment",
    "reference_prompt",
    "reference_prompts_fit",
    "runs_on_the_card",
]
