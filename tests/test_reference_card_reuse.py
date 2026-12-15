"""What makes a ready card current, and what leaves it alone.

A film's card is made from segment 1's own words, one model binding and the still's settings. Every
segment of the film carries the card, so a card that changes must make every consumer of it stale,
while an edit that cannot change the picture must not throw the picture away. The keys and the
fingerprints are the whole mechanism; these tests hold each side of it.
"""

from __future__ import annotations

from dataclasses import replace

import pytest
from test_reference_still_adoption import _IMAGE, _receipt_for, _recipe_for, _waiting_for
from test_reference_still_text import _proposal

from comfyui_h3_context.core.production_storyboard import SegmentationProposalV2
from comfyui_h3_context.core.reference_still import (
    ReferenceStillError,
    adopt_reference_still,
    derive_reference_still_text,
)

_EDGES = (0, 2_000, 5_000, 15_000)


def _film(
    first: str = "A red car follows the coast road.", third: str = "A tunnel mouth appears."
) -> SegmentationProposalV2:
    # Segment 1 holds shots 1 and 2; shot 3 belongs to segment 2.
    return _proposal(first, "The driver glances at the sea.", third, edges=_EDGES)


def test_an_edit_of_a_later_segment_leaves_the_card_alone() -> None:
    before, after = _film(), _film(third="A bridge appears instead.")
    assert after.segments[1] != before.segments[1]
    assert derive_reference_still_text(after).text_digest == (
        derive_reference_still_text(before).text_digest
    )
    assert _recipe_for(after).key == _recipe_for(before).key


def test_an_edit_of_the_first_segment_moves_the_card() -> None:
    before, after = _film(), _film(first="A blue van follows the coast road.")
    assert _recipe_for(after).key != _recipe_for(before).key


def test_a_retry_with_the_same_picture_is_the_same_ready_plan() -> None:
    proposal = _film()
    recipe = _recipe_for(proposal)
    receipt = _receipt_for(proposal, recipe)
    first = adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt)
    again = adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt)
    assert again.fingerprint == first.fingerprint


def test_another_picture_makes_the_plan_every_segment_carries_another_plan() -> None:
    # The proposal fingerprint is what every segment's receipt and reuse key bind. A different
    # picture for the same text is a different plan, so no segment made on the old one is reused.
    proposal = _film()
    recipe = _recipe_for(proposal)
    receipt = _receipt_for(proposal, recipe)
    other = replace(receipt, image_digest="sha256:" + "f" * 64)
    assert other.image_digest != _IMAGE
    ready = adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt)
    changed = adopt_reference_still(_waiting_for(proposal, recipe), recipe, other)
    assert changed.fingerprint != ready.fingerprint


def test_another_model_binding_is_another_card_and_cannot_adopt_the_old_picture() -> None:
    proposal = _film()
    old, new = _recipe_for(proposal, binding="a"), _recipe_for(proposal, binding="b")
    assert old.key != new.key
    with pytest.raises(ReferenceStillError):
        adopt_reference_still(_waiting_for(proposal, new), new, _receipt_for(proposal, old))


def test_other_settings_are_another_card() -> None:
    proposal = _film()
    recipe = _recipe_for(proposal)
    assert replace(recipe, steps=recipe.steps + 1).key != recipe.key
    assert replace(recipe, fast_generation=not recipe.fast_generation).key != recipe.key
