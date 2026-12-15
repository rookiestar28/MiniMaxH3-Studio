"""A finished still becomes the film's reference only if it is the one this plan asked for.

The picture takes time to make. Meanwhile the user can edit the plan or choose another model, and
another plan's picture can be on disk. Adoption compares what the plan derives now, what the pending
card recorded, and what the finished run left.
"""

from __future__ import annotations

from dataclasses import replace

import pytest
from test_reference_still_text import _proposal
from test_segmentation_proposal_execution import _proposal as _planned_as

from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.production_storyboard import (
    SegmentationProposalV2,
    SegmentationProposalV3,
)
from comfyui_h3_context.core.reference_still import (
    MAX_REFERENCE_STILL_BYTES,
    ReferenceStillError,
    ReferenceStillReceiptV1,
    ReferenceStillRecipeV1,
    adopt_reference_still,
    derive_reference_still_text,
)
from comfyui_h3_context.core.sequence_execution import (
    CardStateV1,
    SequenceExecutionDescriptorV1,
    SequenceExecutionError,
)

_IMAGE = "sha256:" + "e" * 64


def _approved(text: str = "A red car follows the coast road.") -> SegmentationProposalV2:
    return _proposal(text, edges=(0, 15_000))


def _recipe_for(proposal: SegmentationProposalV2, *, binding: str = "a") -> ReferenceStillRecipeV1:
    still = derive_reference_still_text(proposal)
    return ReferenceStillRecipeV1(
        still_text_digest=still.text_digest,
        still_text_rule=still.still_text_rule,
        asset_binding_fingerprint="sha256:" + binding * 64,
        steps=4,
        fast_generation=True,
    )


def _receipt_for(
    proposal: SegmentationProposalV2, recipe: ReferenceStillRecipeV1
) -> ReferenceStillReceiptV1:
    return ReferenceStillReceiptV1(
        proposal_id=proposal.proposal_id,
        proposal_revision=proposal.revision,
        still_text_digest=recipe.still_text_digest,
        recipe_key=recipe.key,
        image_digest=_IMAGE,
        byte_length=512_000,
        width=864,
        height=480,
    )


def _waiting_for(
    proposal: SegmentationProposalV2, recipe: ReferenceStillRecipeV1
) -> SegmentationProposalV3:
    return SegmentationProposalV3.over(
        proposal, SequenceExecutionDescriptorV1.pending_text_only(recipe.key)
    )


def test_the_picture_the_plan_asked_for_makes_the_card_ready() -> None:
    proposal = _approved()
    recipe = _recipe_for(proposal)
    receipt = _receipt_for(proposal, recipe)
    waiting = _waiting_for(proposal, recipe)
    adopted = adopt_reference_still(waiting, recipe, receipt)
    card = adopted.execution.card
    assert card is not None
    assert card.state is CardStateV1.READY
    assert card.recipe_key == recipe.key
    assert card.receipt_fingerprint == receipt.fingerprint
    assert adopted.execution.require_authorizable() is adopted.execution
    # One new revision of the same plan; what the user approved is untouched.
    assert adopted.revision == waiting.revision + 1
    assert (adopted.proposal_id, adopted.segments) == (waiting.proposal_id, waiting.segments)


def test_another_picture_is_another_receipt() -> None:
    proposal = _approved()
    receipt = _receipt_for(proposal, _recipe_for(proposal))
    assert replace(receipt, image_digest="sha256:" + "f" * 64).fingerprint != receipt.fingerprint


@pytest.mark.parametrize(
    "change", [{"proposal_id": "another_plan"}, {"proposal_revision": 2}], ids=repr
)
def test_a_picture_made_for_another_plan_or_revision_is_refused(change: dict[str, object]) -> None:
    proposal = _approved()
    recipe = _recipe_for(proposal)
    receipt = replace(_receipt_for(proposal, recipe), **change)  # type: ignore[arg-type]
    with pytest.raises(ReferenceStillError, match="reference_still_other_plan"):
        adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt)


def test_a_picture_of_words_the_plan_no_longer_says_is_refused() -> None:
    before = _approved("A red car follows the coast road.")
    after = _approved("A blue car follows the coast road.")
    recipe = _recipe_for(before)
    # The same identity pair, so only the words differ.
    receipt = replace(
        _receipt_for(before, recipe),
        proposal_id=after.proposal_id,
        proposal_revision=after.revision,
    )
    with pytest.raises(ReferenceStillError, match="reference_still_source_changed"):
        adopt_reference_still(_waiting_for(after, recipe), recipe, receipt)


def test_a_picture_made_with_another_model_is_refused() -> None:
    proposal = _approved()
    asked = _recipe_for(proposal, binding="a")
    ran = _recipe_for(proposal, binding="b")
    waiting = _waiting_for(proposal, asked)
    # The run reports the other recipe honestly.
    with pytest.raises(ReferenceStillError, match="reference_still_recipe_changed"):
        adopt_reference_still(waiting, ran, _receipt_for(proposal, ran))
    # The receipt names another recipe than the one it is presented with.
    with pytest.raises(ReferenceStillError, match="reference_still_recipe_changed"):
        adopt_reference_still(waiting, asked, _receipt_for(proposal, ran))


def test_a_card_is_adopted_once() -> None:
    proposal = _approved()
    recipe = _recipe_for(proposal)
    receipt = _receipt_for(proposal, recipe)
    adopted = adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt)
    # The same picture again belongs to the revision before.
    with pytest.raises(ReferenceStillError, match="reference_still_other_plan"):
        adopt_reference_still(adopted, recipe, receipt)
    # Even one that names the new revision finds no card waiting.
    with pytest.raises(SequenceExecutionError, match="execution_card_not_pending"):
        adopt_reference_still(adopted, recipe, _receipt_for(adopted, recipe))


def test_a_plan_with_the_users_references_adopts_no_picture() -> None:
    proposal = _approved()
    recipe = _recipe_for(proposal)
    theirs = SegmentationProposalV3.over(
        _planned_as(TaskMode.REF2VA), SequenceExecutionDescriptorV1.user_references()
    )
    with pytest.raises(SequenceExecutionError, match="execution_card_not_pending"):
        adopt_reference_still(theirs, recipe, _receipt_for(proposal, recipe))


def test_a_plan_without_a_descriptor_adopts_no_picture() -> None:
    proposal = _approved()
    recipe = _recipe_for(proposal)
    with pytest.raises(ReferenceStillError, match="reference_still_adoption"):
        adopt_reference_still(
            proposal,  # type: ignore[arg-type]
            recipe,
            _receipt_for(proposal, recipe),
        )


@pytest.mark.parametrize(
    "change",
    [
        {"width": 480},
        {"height": 864},
        {"byte_length": 0},
        {"byte_length": MAX_REFERENCE_STILL_BYTES + 1},
        {"byte_length": True},
        {"image_digest": "e" * 64},
        {"recipe_key": "sha256:short"},
        {"still_text_digest": None},
        {"proposal_id": ""},
        {"proposal_revision": 0},
    ],
    ids=repr,
)
def test_a_malformed_or_wrongly_sized_picture_has_no_receipt(change: dict[str, object]) -> None:
    proposal = _approved()
    receipt = _receipt_for(proposal, _recipe_for(proposal))
    with pytest.raises(ReferenceStillError, match="reference_still_receipt"):
        replace(receipt, **change)  # type: ignore[arg-type]


def test_the_receipt_carries_none_of_the_users_words() -> None:
    proposal = _approved("A secret red car.")
    receipt = _receipt_for(proposal, _recipe_for(proposal))
    assert "secret" not in str(receipt.to_wire())
