"""Where a text-only plan could get a subject text of its own: nowhere but the user's field.

The still of a text-only film is made from words. A subject description inside the plan would be
a second source of those words, so the product reads the plan to see whether one exists, and a
description that a semantic enrichment adds to a subject must never reach the still's text.
"""

from __future__ import annotations

from dataclasses import replace
from itertools import pairwise

from test_production_storyboard import _admit_rows, _context

from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_semantics import (
    ProductionSemanticAuthorityV1,
    SubjectDefinitionV1,
)
from comfyui_h3_context.core.production_storyboard import (
    ProductionStoryboardAdmissionV2,
    SegmentationProposalV2,
    StoryboardShotV1,
    build_segmentation_proposal,
)
from comfyui_h3_context.core.reference_still import (
    STILL_COMPOSITION_SENTENCE,
    derive_reference_still_text,
)

_SHOT_TEXT = "A woman in a red coat walks away down a long street, seen from behind."


def _plan(*, authority: ProductionSemanticAuthorityV1 | None = None) -> SegmentationProposalV2:
    rows = tuple(
        StoryboardShotV1(
            shot_id=f"shot_{index}",
            ordinal=index,
            start_milliseconds=start,
            end_milliseconds=end,
            text=_SHOT_TEXT,
        )
        for index, (start, end) in enumerate(pairwise((0, 15_000)), 1)
    )
    context = _context(target=15, policy=SegmentationPolicyV1.FIXED_5, task_mode=TaskMode.T2VA)
    if authority is not None:
        context = replace(context, semantic_authority=authority)
    admission = _admit_rows(context, rows)
    assert isinstance(admission, ProductionStoryboardAdmissionV2), admission
    proposal = build_segmentation_proposal(context, admission)
    assert isinstance(proposal, SegmentationProposalV2), proposal
    return proposal


def test_a_plain_text_only_plan_has_no_subject_or_reference_definition() -> None:
    # Both producers of a subject (the manual and the reference timeline) set a label and source
    # assets and no description, and a text-only plan names no reference. So until the user types
    # a subject text the plan holds nothing to build a subject still from.
    proposal = _plan()
    assert proposal.semantic_authority.subject_definitions == ()
    assert proposal.semantic_authority.reference_definitions == ()
    assert derive_reference_still_text(proposal).text == (
        f"{_SHOT_TEXT}\n\n{STILL_COMPOSITION_SENTENCE}"
    )


def test_a_description_an_enrichment_added_is_not_read_into_the_still_text() -> None:
    plain = derive_reference_still_text(_plan())
    described = _plan(
        authority=ProductionSemanticAuthorityV1(
            subject_definitions=(
                SubjectDefinitionV1(
                    "subject_1",
                    "the woman",
                    1,
                    description="a tall woman with grey eyes and a scar on her chin",
                ),
            )
        )
    )
    assert described.semantic_authority.subject_definitions[0].description is not None
    still = derive_reference_still_text(described)
    assert still.text == plain.text
    assert still.text_digest == plain.text_digest
    assert "scar" not in still.text
