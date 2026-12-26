"""The still of a text-only film when the user gave it a subject text (rule 3), and without one.

With a subject text the still's words are the user's own line plus one fixed instruction, and the
shot text is not read. Without one nothing changes: the same text, the same recipe key and the
same noise seed as before the field existed.
"""

from __future__ import annotations

import hashlib
from dataclasses import replace

import pytest
from test_reference_still_adoption import _approved, _receipt_for, _waiting_for
from test_reference_still_text import _proposal

from comfyui_h3_context.core.reference_still import (
    MAX_SUBJECT_TEXT_CODE_POINTS,
    STILL_COMPOSITION_SENTENCE,
    STILL_SUBJECT_INSTRUCTION,
    STILL_SUBJECT_TEXT_RULE,
    STILL_TEXT_RULE,
    ReferenceStillError,
    ReferenceStillRecipeV1,
    adopt_reference_still,
    derive_reference_still_text,
    require_adopted_still,
    require_current_still_text,
    require_subject_text,
)

_SUBJECT = "A tall woman with short grey hair, grey eyes and a long red coat."
_OTHER = "A small boy with round glasses and a yellow raincoat."
_SHOT = "A woman in a red coat walks away down a long street, seen from behind."
_BINDING = "sha256:" + "5" * 64


def _digest(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _recipe(proposal: object, subject_text: str | None = None) -> ReferenceStillRecipeV1:
    still = derive_reference_still_text(proposal, subject_text)  # type: ignore[arg-type]
    return ReferenceStillRecipeV1(
        still.text_digest, still.still_text_rule, _BINDING, steps=8, fast_generation=True
    )


def test_the_instruction_is_the_one_the_study_passed() -> None:
    # The study's arm B0 used exactly this sentence pair; a changed word is a different study.
    assert STILL_SUBJECT_TEXT_RULE == 3
    assert STILL_TEXT_RULE == 2
    assert len(STILL_SUBJECT_INSTRUCTION) == 273
    assert STILL_SUBJECT_INSTRUCTION.isascii()
    assert (
        hashlib.sha256(STILL_SUBJECT_INSTRUCTION.encode("ascii")).hexdigest().startswith("133031fd")
    )
    assert STILL_SUBJECT_INSTRUCTION.startswith(
        "Show the main subject described above as a portrait"
    )


def test_a_subject_text_gives_the_subject_a_blank_line_and_the_instruction() -> None:
    proposal = _proposal(_SHOT, edges=(0, 15_000))
    still = derive_reference_still_text(proposal, _SUBJECT)
    expected = f"{_SUBJECT}\n\n{STILL_SUBJECT_INSTRUCTION}"
    assert still.text == expected
    assert still.text_digest == _digest(expected)
    assert still.still_text_rule == STILL_SUBJECT_TEXT_RULE
    assert (still.proposal_id, still.proposal_revision) == (proposal.proposal_id, proposal.revision)
    # The shot's own words, its framing and its composition sentence never reach the still.
    assert "behind" not in still.text
    assert STILL_COMPOSITION_SENTENCE not in still.text


def test_without_a_subject_text_the_text_is_the_shot_text_under_rule_two() -> None:
    proposal = _proposal(_SHOT, edges=(0, 15_000))
    still = derive_reference_still_text(proposal)
    assert still.text == f"{_SHOT}\n\n{STILL_COMPOSITION_SENTENCE}"
    assert still.still_text_rule == STILL_TEXT_RULE
    assert derive_reference_still_text(proposal, None) == still


def test_the_key_and_the_seed_follow_the_text_and_the_rule() -> None:
    proposal = _proposal(_SHOT, edges=(0, 15_000))
    plain, first, second = (
        _recipe(proposal),
        _recipe(proposal, _SUBJECT),
        _recipe(proposal, _OTHER),
    )
    assert len({plain.key, first.key, second.key}) == 3
    assert len({plain.noise_seed, first.noise_seed, second.noise_seed}) == 3
    # The same text again is the same picture: an unchanged retry repeats it.
    assert _recipe(proposal, _SUBJECT).key == first.key
    assert _recipe(proposal, _SUBJECT).noise_seed == first.noise_seed


def test_a_plan_without_a_subject_text_keeps_the_key_and_the_seed_it_had_before() -> None:
    # Values computed with the module as it stood before the field existed (`dev` 1f047e793).
    proposal = _proposal("A red car follows the coast road.", edges=(0, 15_000))
    still = derive_reference_still_text(proposal)
    recipe = ReferenceStillRecipeV1(
        still.text_digest, still.still_text_rule, _BINDING, steps=8, fast_generation=True
    )
    assert proposal.proposal_id == "proposal_06f36d4f06bb48d4e6af0b58"
    assert still.text_digest == (
        "sha256:c2acf1272b4ec7a8fd26cd2bbbd1ddd776b79316e976c3cd20aa336317f4b98e"
    )
    assert still.still_text_rule == 2
    assert recipe.key == "sha256:8b55d597c51e432bc0a75fda61cb9f410d9bd23898b245d9bb952f91dc60cba7"
    assert recipe.noise_seed == 1833638289497043


@pytest.mark.parametrize(
    "value",
    [
        "",
        " leading",
        "trailing ",
        "\u00a0nbsp",
        "two\nlines",
        "tab\there",
        "nul\x00char",
        "zero\u200bwidth",
        "line\u2028separator",
        "paragraph\u2029separator",
        "x" * (MAX_SUBJECT_TEXT_CODE_POINTS + 1),
        "\U0001f600" * (MAX_SUBJECT_TEXT_CODE_POINTS + 1),
    ],
    ids=repr,
)
def test_a_subject_text_that_is_not_one_plain_line_is_refused(value: str) -> None:
    with pytest.raises(ReferenceStillError) as refused:
        require_subject_text(value)
    assert refused.value.code == "reference_still_subject_text"
    # The message is the closed code and nothing else, so no word of the text can be in it.
    assert str(refused.value) == "reference_still_subject_text"
    with pytest.raises(ReferenceStillError, match="reference_still_subject_text"):
        derive_reference_still_text(_approved(), value)


@pytest.mark.parametrize("value", [None, 7, b"bytes", ["list"]], ids=repr)
def test_a_subject_text_of_another_type_is_refused(value: object) -> None:
    with pytest.raises(ReferenceStillError, match="reference_still_subject_text"):
        require_subject_text(value)


@pytest.mark.parametrize(
    "value",
    ["x", "a b", "x" * 400, "\U0001f600" * 400, "\u4e00\u4e8c\u4e09", "\u00e9\u00e8"],
    ids=repr,
)
def test_one_to_four_hundred_code_points_are_accepted(value: str) -> None:
    assert require_subject_text(value) == value
    assert derive_reference_still_text(_approved(), value).text.startswith(value + "\n\n")


def test_the_longest_text_keeps_the_whole_still_far_under_the_codec_bound() -> None:
    longest = derive_reference_still_text(_approved(), "x" * 400).text
    assert len(longest) == 400 + 2 + 273
    assert len(longest) < 65_536


def test_the_text_never_enters_the_repr_or_the_record() -> None:
    still = derive_reference_still_text(_approved(), _SUBJECT)
    assert _SUBJECT not in repr(still)
    assert _SUBJECT not in str(still.to_record())
    assert still.to_record()["still_text_rule"] == STILL_SUBJECT_TEXT_RULE


def test_the_current_text_check_reads_the_subject_text_too() -> None:
    proposal = _approved()
    still = derive_reference_still_text(proposal, _SUBJECT)
    assert require_current_still_text(still, proposal, _SUBJECT) is still
    for other in (None, _OTHER):
        with pytest.raises(ReferenceStillError, match="reference_still_source_changed"):
            require_current_still_text(still, proposal, other)
    with pytest.raises(ReferenceStillError, match="reference_still_source_changed"):
        require_current_still_text(derive_reference_still_text(proposal), proposal, _SUBJECT)


def test_the_picture_of_the_subject_text_makes_the_card_ready() -> None:
    proposal = _approved()
    recipe = _recipe(proposal, _SUBJECT)
    receipt = _receipt_for(proposal, recipe)
    adopted = adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt, _SUBJECT)
    card = adopted.execution.card
    assert card is not None
    assert card.receipt_fingerprint == receipt.fingerprint
    assert adopted.revision == proposal.revision + 1


@pytest.mark.parametrize("current", [None, _OTHER], ids=["none", "another_text"])
def test_a_picture_of_a_subject_text_the_plan_no_longer_has_is_refused(
    current: str | None,
) -> None:
    proposal = _approved()
    recipe = _recipe(proposal, _SUBJECT)
    receipt = _receipt_for(proposal, recipe)
    with pytest.raises(ReferenceStillError, match="reference_still_source_changed"):
        adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt, current)


def test_a_picture_of_the_shot_text_is_refused_once_a_subject_text_is_given() -> None:
    proposal = _approved()
    recipe = _recipe(proposal)
    receipt = _receipt_for(proposal, recipe)
    with pytest.raises(ReferenceStillError, match="reference_still_source_changed"):
        adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt, _SUBJECT)


def _adopted_with(subject_text: str | None):  # type: ignore[no-untyped-def]
    proposal = _approved()
    recipe = _recipe(proposal, subject_text)
    receipt = _receipt_for(proposal, recipe)
    adopted = adopt_reference_still(_waiting_for(proposal, recipe), recipe, receipt, subject_text)
    return adopted, receipt, recipe


def test_the_adopted_receipt_is_rebuilt_from_the_digest_it_is_given() -> None:
    adopted, receipt, recipe = _adopted_with(_SUBJECT)
    measured = {"image_digest": receipt.image_digest, "byte_length": 512_000, "width": 864}
    measured["height"] = 480
    rebuilt = require_adopted_still(adopted, **measured, still_text_digest=recipe.still_text_digest)
    assert rebuilt == replace(receipt, proposal_revision=adopted.revision - 1)
    # Without the digest the proposal derives the shot-text digest, which is not this picture's.
    with pytest.raises(ReferenceStillError, match="reference_still_not_adopted"):
        require_adopted_still(adopted, **measured)
    # A wrong digest can only refuse: it is one input of the fingerprint comparison.
    with pytest.raises(ReferenceStillError, match="reference_still_not_adopted"):
        require_adopted_still(adopted, **measured, still_text_digest=_digest("another text"))


def test_a_plan_without_a_subject_text_is_checked_as_before() -> None:
    adopted, receipt, recipe = _adopted_with(None)
    measured = {"image_digest": receipt.image_digest, "byte_length": 512_000, "width": 864}
    measured["height"] = 480
    assert require_adopted_still(adopted, **measured) == require_adopted_still(
        adopted, **measured, still_text_digest=recipe.still_text_digest
    )
