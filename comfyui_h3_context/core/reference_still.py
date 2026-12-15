"""The reference still of a text-only long film: its text, recipe, receipt and adoption.

A text-only plan names no reference, so one picture is generated from the film's own words before
segment 1 and every segment then carries it as its one reference image. Pure; it reads an approved
proposal and writes nothing.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Final

from .canonical import canonical_fingerprint
from .contracts import TaskMode
from .production_storyboard import SegmentationProposalV2, SegmentationProposalV3
from .sequence_execution import SequenceExecutionError

#: The one composition rule the product carries: the source, a blank line, the sentence below.
#: The number is recorded with each still, so a later rule can never be mistaken for this one.
STILL_TEXT_RULE: Final = 2
#: Composition only. What the subject is comes wholly from the user's own shot text.
STILL_COMPOSITION_SENTENCE: Final = (
    "Show the main subject described above, large, in a three-quarter view on a plain background."
)
REFERENCE_STILL_RECIPE_SCHEMA: Final = "h3.context.reference_still_recipe.v1"
#: The settings every still runs with, as the study ran them. They are part of the recipe key, so a
#: build that changes one of them never reuses a picture made with the old value.
STILL_FROZEN_SETTINGS: Final = MappingProxyType(
    {
        "sampler_name": "euler",
        "scheduler": "simple",
        "denoise": 1,
        "shift_video": "12.0",
        "shift_audio": "3.0",
        "width": 864,
        "height": 480,
    }
)
REFERENCE_STILL_RECEIPT_SCHEMA: Final = "h3.context.reference_still_receipt.v1"
#: Far above any picture of the frozen size; it bounds what a reader will hash and keep.
MAX_REFERENCE_STILL_BYTES: Final = 16 * 1024 * 1024
_FINGERPRINT: Final = re.compile(r"sha256:[0-9a-f]{64}\Z")


class ReferenceStillError(ValueError):
    """A closed refusal about the reference still. The message never carries any of its text."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True, slots=True)
class ReferenceStillTextV1:
    """The still's text, bound to the proposal revision whose segment 1 it was read from."""

    proposal_id: str
    proposal_revision: int
    still_text_rule: int
    text_digest: str
    # IMPORTANT: the text is the user's. It stays out of ``repr`` and out of ``to_record``, so a
    # log line or a stored receipt can name this still without carrying a word of it.
    text: str = field(repr=False)

    def to_record(self) -> dict[str, object]:
        """The content-free identity a receipt or a log may keep."""

        return {
            "proposal_id": self.proposal_id,
            "proposal_revision": self.proposal_revision,
            "still_text_rule": self.still_text_rule,
            "still_text_digest": self.text_digest,
        }


@dataclass(frozen=True, slots=True)
class ReferenceStillRecipeV1:
    """Everything that decides which picture a still run samples."""

    still_text_digest: str
    still_text_rule: int
    asset_binding_fingerprint: str
    steps: int
    fast_generation: bool

    def __post_init__(self) -> None:
        fingerprints = (self.still_text_digest, self.asset_binding_fingerprint)
        if (
            any(type(item) is not str or not _FINGERPRINT.match(item) for item in fingerprints)
            or type(self.still_text_rule) is not int
            or self.still_text_rule < 1
            or type(self.steps) is not int
            or self.steps < 1
            or type(self.fast_generation) is not bool
        ):
            raise ReferenceStillError("reference_still_recipe")

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": REFERENCE_STILL_RECIPE_SCHEMA,
            "still_text_digest": self.still_text_digest,
            "still_text_rule": self.still_text_rule,
            "asset_binding_fingerprint": self.asset_binding_fingerprint,
            "steps": self.steps,
            "fast_generation": self.fast_generation,
            "frozen_settings": dict(STILL_FROZEN_SETTINGS),
        }

    @property
    def key(self) -> str:
        return canonical_fingerprint(self.to_wire())

    @property
    def noise_seed(self) -> int:
        """The leading 52 bits of the key's SHA-256, so an unchanged retry repeats its picture."""

        # The seed is derived from the key and is never part of it. 52 bits stay exact in the
        # browser's numbers, which a 64-bit seed would not.
        return int(hashlib.sha256(self.key.encode("ascii")).hexdigest()[:13], 16)


@dataclass(frozen=True, slots=True)
class ReferenceStillReceiptV1:
    """The one picture a completed still run left, as the reader of its file measured it."""

    proposal_id: str
    proposal_revision: int
    still_text_digest: str
    recipe_key: str
    image_digest: str
    byte_length: int
    width: int
    height: int

    def __post_init__(self) -> None:
        fingerprints = (self.still_text_digest, self.recipe_key, self.image_digest)
        if (
            type(self.proposal_id) is not str
            or not self.proposal_id
            or type(self.proposal_revision) is not int
            or self.proposal_revision < 1
            or any(type(item) is not str or not _FINGERPRINT.match(item) for item in fingerprints)
            or type(self.byte_length) is not int
            or not 1 <= self.byte_length <= MAX_REFERENCE_STILL_BYTES
            or (self.width, self.height)
            != (STILL_FROZEN_SETTINGS["width"], STILL_FROZEN_SETTINGS["height"])
        ):
            raise ReferenceStillError("reference_still_receipt")

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": REFERENCE_STILL_RECEIPT_SCHEMA,
            "proposal_id": self.proposal_id,
            "proposal_revision": self.proposal_revision,
            "still_text_digest": self.still_text_digest,
            "recipe_key": self.recipe_key,
            "image_digest": self.image_digest,
            "byte_length": self.byte_length,
            "width": self.width,
            "height": self.height,
        }

    @property
    def fingerprint(self) -> str:
        return canonical_fingerprint(self.to_wire())


def derive_reference_still_text(proposal: SegmentationProposalV2) -> ReferenceStillTextV1:
    """The still's text for an approved text-only proposal.

    The source is the ``text`` of each shot segment 1 renders, in shot order, joined by one newline:
    no shot number, timecode, dialogue line or visible-text line, and none of the production header
    lines. A suggestion the user has not applied is in no proposal, so it can never be read here.
    """

    if type(proposal) not in (SegmentationProposalV2, SegmentationProposalV3):
        raise ReferenceStillError("reference_still_proposal")
    if proposal.semantic_authority.reference_definitions or any(
        segment.task_mode is not TaskMode.T2VA for segment in proposal.segments
    ):
        raise ReferenceStillError("reference_still_plan_mode")
    shots = {shot.shot_id: shot for shot in proposal.source_shots}
    source = "\n".join(shots[shot_id].text for shot_id in proposal.segments[0].assigned_shot_ids)
    text = f"{source}\n\n{STILL_COMPOSITION_SENTENCE}"
    return ReferenceStillTextV1(
        proposal_id=proposal.proposal_id,
        proposal_revision=proposal.revision,
        still_text_rule=STILL_TEXT_RULE,
        text_digest="sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest(),
        text=text,
    )


def require_current_still_text(
    still: ReferenceStillTextV1, proposal: SegmentationProposalV2
) -> ReferenceStillTextV1:
    """``still`` if it is what ``proposal`` derives today; otherwise refuse it."""

    if still != derive_reference_still_text(proposal):
        raise ReferenceStillError("reference_still_source_changed")
    return still


def adopt_reference_still(
    proposal: SegmentationProposalV3,
    recipe: ReferenceStillRecipeV1,
    receipt: ReferenceStillReceiptV1,
) -> SegmentationProposalV3:
    """The plan's next revision, its card ready, if ``receipt`` is the picture it asks for."""

    if (
        type(proposal) is not SegmentationProposalV3
        or type(recipe) is not ReferenceStillRecipeV1
        or type(receipt) is not ReferenceStillReceiptV1
    ):
        raise ReferenceStillError("reference_still_adoption")
    card = proposal.execution.card
    if card is None:
        raise SequenceExecutionError("execution_card_not_pending")
    still = derive_reference_still_text(proposal)
    if (receipt.proposal_id, receipt.proposal_revision) != (
        still.proposal_id,
        still.proposal_revision,
    ):
        raise ReferenceStillError("reference_still_other_plan")
    # CRITICAL: the picture takes time to make, so what the plan derives NOW is compared, never
    # only what the request carried. Trusting the request would adopt a picture of words the user
    # has since changed.
    if (recipe.still_text_digest, recipe.still_text_rule) != (
        still.text_digest,
        still.still_text_rule,
    ) or receipt.still_text_digest != still.text_digest:
        raise ReferenceStillError("reference_still_source_changed")
    # The key holds the model binding and the settings, so a changed model is a changed key.
    if not (recipe.key == receipt.recipe_key == card.recipe_key):
        raise ReferenceStillError("reference_still_recipe_changed")
    return replace(
        proposal,
        revision=proposal.revision + 1,
        execution=proposal.execution.adopt_card(receipt.fingerprint),
    )


def require_adopted_still(
    proposal: SegmentationProposalV3,
    *,
    image_digest: str,
    byte_length: int,
    width: int,
    height: int,
) -> ReferenceStillReceiptV1:
    """The receipt of ``proposal``'s ready card, if the measured file is the picture it adopted."""

    card = proposal.execution.card
    if card is None or card.receipt_fingerprint is None:
        raise ReferenceStillError("reference_still_not_adopted")
    # CRITICAL: adoption is exactly one revision, so the picture was made for the revision before
    # this one. The card keeps only the receipt's fingerprint, and a receipt rebuilt with any other
    # value, file or plan does not have it.
    receipt = ReferenceStillReceiptV1(
        proposal_id=proposal.proposal_id,
        proposal_revision=proposal.revision - 1,
        still_text_digest=derive_reference_still_text(proposal).text_digest,
        recipe_key=card.recipe_key,
        image_digest=image_digest,
        byte_length=byte_length,
        width=width,
        height=height,
    )
    if receipt.fingerprint != card.receipt_fingerprint:
        raise ReferenceStillError("reference_still_not_adopted")
    return receipt


__all__ = [
    "MAX_REFERENCE_STILL_BYTES",
    "REFERENCE_STILL_RECEIPT_SCHEMA",
    "REFERENCE_STILL_RECIPE_SCHEMA",
    "STILL_COMPOSITION_SENTENCE",
    "STILL_FROZEN_SETTINGS",
    "STILL_TEXT_RULE",
    "ReferenceStillError",
    "ReferenceStillReceiptV1",
    "ReferenceStillRecipeV1",
    "ReferenceStillTextV1",
    "adopt_reference_still",
    "derive_reference_still_text",
    "require_adopted_still",
    "require_current_still_text",
]
