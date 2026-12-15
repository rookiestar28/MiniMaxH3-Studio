"""The text of a text-only film's reference still: segment 1's approved shot text and nothing else.

The still is generated before segment 1 and is the one reference every segment carries, so its text
must be exactly the words segment 1 itself runs, plus the one built-in composition sentence, and it
must stay bound to the proposal revision the user approved.
"""

from __future__ import annotations

import hashlib
from dataclasses import replace
from itertools import pairwise

import pytest
from test_production_storyboard import _admit_rows, _context

from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_storyboard import (
    ProductionStoryboardAdmissionV2,
    SegmentationProposalV2,
    StoryboardShotV1,
    build_segmentation_proposal,
)
from comfyui_h3_context.core.reference_still import (
    STILL_COMPOSITION_SENTENCE,
    STILL_TEXT_RULE,
    ReferenceStillError,
    ReferenceStillRecipeV1,
    derive_reference_still_text,
    require_current_still_text,
)

_SENTENCE = (
    "Show the main subject described above, large, in a three-quarter view on a plain background."
)


def _shot(ordinal: int, start: int, end: int, text: str, **extra: object) -> StoryboardShotV1:
    return StoryboardShotV1(
        shot_id=f"shot_{ordinal}",
        ordinal=ordinal,
        start_milliseconds=start,
        end_milliseconds=end,
        text=text,
        **extra,  # type: ignore[arg-type]
    )


def _proposal(*texts: str, edges: tuple[int, ...], **extra: object) -> SegmentationProposalV2:
    rows = tuple(
        _shot(index + 1, start, end, text, **(extra if index == 0 else {}))
        for index, ((start, end), text) in enumerate(zip(pairwise(edges), texts, strict=True))
    )
    context = _context(target=15, policy=SegmentationPolicyV1.FIXED_5, task_mode=TaskMode.T2VA)
    admission = _admit_rows(context, rows)
    assert isinstance(admission, ProductionStoryboardAdmissionV2), admission
    proposal = build_segmentation_proposal(context, admission)
    assert isinstance(proposal, SegmentationProposalV2), proposal
    return proposal


def _digest(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def test_the_built_in_sentence_and_rule_are_the_selected_ones() -> None:
    assert STILL_TEXT_RULE == 2
    assert STILL_COMPOSITION_SENTENCE == _SENTENCE


def test_one_shot_gives_its_text_a_blank_line_and_the_sentence() -> None:
    proposal = _proposal("A red car follows the coast road.", edges=(0, 15_000))
    still = derive_reference_still_text(proposal)
    expected = "A red car follows the coast road.\n\n" + _SENTENCE
    assert still.text == expected
    assert still.text_digest == _digest(expected)
    assert still.still_text_rule == 2
    assert (still.proposal_id, still.proposal_revision) == (proposal.proposal_id, proposal.revision)


def test_only_the_shots_of_segment_one_are_read_in_shot_order() -> None:
    # Segment 1 spans 0 to 5 s: the first two shots are its own, the third starts in segment 2.
    proposal = _proposal(
        "A red car follows the coast road.",
        "The driver glances at the sea.",
        "A tunnel mouth comes into view.",
        edges=(0, 2_000, 5_000, 15_000),
    )
    assert proposal.segments[0].assigned_shot_ids == ("shot_1", "shot_2")
    assert derive_reference_still_text(proposal).text == (
        "A red car follows the coast road.\nThe driver glances at the sea.\n\n" + _SENTENCE
    )


def test_header_lines_dialogue_and_visible_text_never_enter() -> None:
    # A shot with dialogue is never split, so it fills segment 1 exactly.
    proposal = _proposal(
        "A woman speaks beside a sign.",
        "She walks to the water.",
        edges=(0, 5_000, 15_000),
        exact_dialogue=("We leave at dawn.",),
        visible_text=("HARBOUR",),
    )
    assert "We leave at dawn." in proposal.segments[0].local_prompt
    text = derive_reference_still_text(proposal).text
    assert text == "A woman speaks beside a sign.\n\n" + _SENTENCE


def test_the_record_names_no_words_of_the_text() -> None:
    still = derive_reference_still_text(_proposal("A secret red car.", edges=(0, 15_000)))
    assert "secret" not in repr(still)
    assert "secret" not in str(still.to_record())
    assert still.to_record() == {
        "proposal_id": still.proposal_id,
        "proposal_revision": still.proposal_revision,
        "still_text_rule": 2,
        "still_text_digest": still.text_digest,
    }


def test_text_from_another_proposal_revision_is_refused() -> None:
    approved = _proposal("A red car follows the coast road.", edges=(0, 15_000))
    still = derive_reference_still_text(approved)
    assert require_current_still_text(still, approved) is still
    edited = _proposal("A blue car follows the coast road.", edges=(0, 15_000))
    with pytest.raises(ReferenceStillError, match="reference_still_source_changed"):
        require_current_still_text(still, edited)
    with pytest.raises(ReferenceStillError, match="reference_still_source_changed"):
        stale = replace(still, proposal_revision=still.proposal_revision + 1)
        require_current_still_text(stale, approved)


def test_a_reference_plan_has_no_still() -> None:
    context = _context(target=15, policy=SegmentationPolicyV1.FIXED_5, task_mode=TaskMode.I2VA)
    admission = _admit_rows(context, (_shot(1, 0, 15_000, "A car."),))
    assert isinstance(admission, ProductionStoryboardAdmissionV2), admission
    proposal = build_segmentation_proposal(context, admission)
    assert isinstance(proposal, SegmentationProposalV2)
    with pytest.raises(ReferenceStillError, match="reference_still_plan_mode"):
        derive_reference_still_text(proposal)


# --- The still's recipe key and noise seed -------------------------------------------------------

_BINDING = "sha256:" + "a" * 64


def _recipe(**changes: object) -> ReferenceStillRecipeV1:
    values: dict[str, object] = {
        "still_text_digest": "sha256:" + "b" * 64,
        "still_text_rule": 2,
        "asset_binding_fingerprint": _BINDING,
        "steps": 4,
        "fast_generation": True,
    }
    values.update(changes)
    return ReferenceStillRecipeV1(**values)  # type: ignore[arg-type]


def test_the_frozen_settings_are_the_studied_ones() -> None:
    assert _recipe().to_wire()["frozen_settings"] == {
        "sampler_name": "euler",
        "scheduler": "simple",
        "denoise": 1,
        "shift_video": "12.0",
        "shift_audio": "3.0",
        "width": 864,
        "height": 480,
    }


def test_an_unchanged_recipe_has_the_same_key_and_samples_the_same_noise() -> None:
    assert _recipe().key == _recipe().key
    assert _recipe().noise_seed == _recipe().noise_seed
    # The leading 52 bits of the key's SHA-256: 13 hexadecimal digits.
    digest = hashlib.sha256(_recipe().key.encode("ascii")).hexdigest()
    assert _recipe().noise_seed == int(digest[:13], 16)
    assert 0 <= _recipe().noise_seed < 2**52
    assert "noise_seed" not in _recipe().to_wire()


@pytest.mark.parametrize(
    "change",
    [
        {"still_text_digest": "sha256:" + "c" * 64},
        {"still_text_rule": 1},
        {"asset_binding_fingerprint": "sha256:" + "d" * 64},
        {"steps": 8},
        {"fast_generation": False},
    ],
    ids=lambda change: next(iter(change)),
)
def test_every_ingredient_moves_the_key(change: dict[str, object]) -> None:
    assert _recipe(**change).key != _recipe().key


@pytest.mark.parametrize(
    "change",
    [
        {"still_text_digest": "b" * 64},
        {"still_text_rule": 0},
        {"asset_binding_fingerprint": "sha256:short"},
        {"steps": 0},
        {"steps": True},
        {"fast_generation": 1},
    ],
    ids=repr,
)
def test_a_malformed_recipe_is_refused(change: dict[str, object]) -> None:
    with pytest.raises(ReferenceStillError, match="reference_still_recipe"):
        _recipe(**change)
