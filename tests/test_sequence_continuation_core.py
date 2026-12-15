"""Exact arithmetic, closed vocabulary and handle bindings of a continuous join.

The literals below were derived independently of the implementation (a brute-force search of the
``5 + 17k`` lattice and ``fractions.Fraction`` rounding), so a change to either side is caught.
"""

from __future__ import annotations

from dataclasses import replace
from fractions import Fraction

import pytest

from comfyui_h3_context.core.sequence_continuation import (
    CONTEXT_CANVAS_HEIGHT,
    CONTEXT_CANVAS_WIDTH,
    CONTINUATION_ROUTE,
    DECODE_HOP_SAMPLES,
    HANDLE_PATTERN,
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    MAX_TAIL_ENTRY_BYTES,
    MAX_TAIL_SEQUENCE_BYTES,
    PIN_FRAMES,
    PIN_SAMPLES,
    SAMPLE_RATE,
    ContinuationHandleBinding,
    ContinuationShape,
    ContinuationTrimReceipt,
    HandleRole,
    SequenceContinuationError,
    bounded_geometry,
    decoded_audio_steps,
    lattice_generation_frames,
    tail_entry_bytes,
    trim_contract_fingerprint,
    trim_sample_count,
)

#: ``G`` for a pinned segment showing S = 4..13 s: ``lattice_ceil(24 * S + 39)``.
PINNED_G = {4: 141, 5: 175, 6: 192, 7: 209, 8: 243, 9: 260, 10: 294, 11: 311, 12: 328, 13: 362}
#: ``G`` for a segment with no predecessor (no pin) at the seconds the chain study used.
UNPINNED_G = {4: 107, 5: 124, 6: 158, 7: 175, 8: 192, 15: 362}
FINGERPRINT = "sha256:" + "a" * 64
CLOCK_NOW = 1_000.0


def _binding(**overrides: object) -> ContinuationHandleBinding:
    base: dict[str, object] = {
        "role": HandleRole.CAPTURE,
        "sequence_id": "sequence.1",
        "ordinal": 2,
        "attempt_epoch": 1,
        "predecessor_terminal_fingerprint": FINGERPRINT,
        "shown_seconds": 5,
        "generated_frames": 175,
        "trim_frames": PIN_FRAMES,
        "record_tail": True,
        "width": 64,
        "height": 64,
        "route": CONTINUATION_ROUTE,
        "expires_at": CLOCK_NOW + 900.0,
    }
    base.update(overrides)
    return ContinuationHandleBinding(**base)  # type: ignore[arg-type]


# --- The lattice, the trim and the audio extent --------------------------------------------------


@pytest.mark.parametrize(("seconds", "frames"), sorted(PINNED_G.items()))
def test_a_pinned_segment_generates_the_lattice_length_of_its_shown_seconds_plus_the_pin(
    seconds: int, frames: int
) -> None:
    assert lattice_generation_frames(seconds, pinned=True) == frames
    assert (frames - 5) % 17 == 0


def test_the_pinned_range_covers_every_residue_of_g_modulo_three() -> None:
    assert {frames % 3 for frames in PINNED_G.values()} == {0, 1, 2}


@pytest.mark.parametrize(("seconds", "frames"), sorted(UNPINNED_G.items()))
def test_a_segment_with_no_predecessor_generates_what_a_cut_segment_does(
    seconds: int, frames: int
) -> None:
    assert lattice_generation_frames(seconds, pinned=False) == frames


@pytest.mark.parametrize("seconds", [3, 14, 0, -1, 99])
def test_a_pinned_segment_outside_four_to_thirteen_seconds_is_refused(seconds: int) -> None:
    """S = 14 asks for 375 frames, aligns to 379 and exceeds the trained 362."""

    with pytest.raises(SequenceContinuationError) as caught:
        lattice_generation_frames(seconds, pinned=True)
    assert caught.value.code == "continuation_shown_seconds"


@pytest.mark.parametrize("value", [True, 5.0, "5", None])
def test_shown_seconds_must_be_an_integer(value: object) -> None:
    with pytest.raises(SequenceContinuationError) as caught:
        lattice_generation_frames(value, pinned=True)  # type: ignore[arg-type]
    assert caught.value.code == "continuation_shown_seconds"


def test_the_pin_is_thirty_nine_frames_and_fifty_two_thousand_samples() -> None:
    assert PIN_FRAMES == 39
    assert PIN_SAMPLES == 52_000
    assert SAMPLE_RATE == 32_000
    assert trim_sample_count(PIN_FRAMES) == 52_000
    assert trim_sample_count(0) == 0


@pytest.mark.parametrize("frames", range(0, 41))
def test_trim_samples_are_the_rounded_value_of_four_thousand_thirds_per_frame(frames: int) -> None:
    assert trim_sample_count(frames) == round(Fraction(frames * 4000, 3))


@pytest.mark.parametrize("generated", sorted(set(PINNED_G.values()) | set(UNPINNED_G.values())))
def test_decoded_audio_steps_are_five_thirds_of_the_generated_frames_rounded(
    generated: int,
) -> None:
    assert decoded_audio_steps(generated) == round(Fraction(5 * generated, 3))


@pytest.mark.parametrize("seconds", sorted(PINNED_G))
def test_the_extent_rule_accepts_every_continuation_length_at_the_documented_hop(
    seconds: int,
) -> None:
    shape = ContinuationShape.for_segment(seconds, pinned=True)
    samples = shape.decoded_steps * DECODE_HOP_SAMPLES

    assert shape.generated_frames == PINNED_G[seconds]
    assert shape.check_decoded(shape.generated_frames, samples) == DECODE_HOP_SAMPLES
    assert shape.kept_frames == shape.generated_frames - PIN_FRAMES
    assert shape.trim_samples == 52_000
    # What remains after the trim still holds the whole shown window.
    assert samples - shape.trim_samples >= shape.shown_samples


@pytest.mark.parametrize("seconds", sorted(PINNED_G))
def test_the_extent_rule_refuses_an_off_by_one_step_count_and_an_off_by_one_frame_count(
    seconds: int,
) -> None:
    shape = ContinuationShape.for_segment(seconds, pinned=True)
    exact = shape.decoded_steps * DECODE_HOP_SAMPLES
    for samples in (exact - DECODE_HOP_SAMPLES, exact + DECODE_HOP_SAMPLES, exact - 1, exact + 1):
        with pytest.raises(SequenceContinuationError) as audio:
            shape.check_decoded(shape.generated_frames, samples)
        assert audio.value.code == "continuation_extent_audio"
    for frames in (shape.generated_frames - 1, shape.generated_frames + 1):
        with pytest.raises(SequenceContinuationError) as video:
            shape.check_decoded(frames, exact)
        assert video.value.code == "continuation_extent_video"


def test_the_naive_samples_formula_is_not_the_extent_rule() -> None:
    """``G * 32000 / 24`` disagrees with the decode for most lengths; the rule is steps * hop."""

    disagreements = [
        seconds
        for seconds, frames in PINNED_G.items()
        if frames * SAMPLE_RATE // 24 != decoded_audio_steps(frames) * DECODE_HOP_SAMPLES
    ]
    assert len(disagreements) >= 5


def test_the_tightest_continuation_keeps_only_sixteen_hundred_samples_of_margin() -> None:
    """S = 12 is why the hop is read from the decode and the shown window is checked against it."""

    shape = ContinuationShape.for_segment(12, pinned=True)
    samples = shape.decoded_steps * DECODE_HOP_SAMPLES
    assert samples - (shape.trim_samples + shape.shown_samples) == 1_600


def test_a_decode_shorter_than_the_trim_plus_the_shown_window_is_refused() -> None:
    shape = ContinuationShape.for_segment(12, pinned=True)
    needed = shape.trim_samples + shape.shown_samples
    # A whole number of steps at every hop, so only the window check can refuse the short one.
    assert shape.decoded_steps * 798 >= needed
    with pytest.raises(SequenceContinuationError) as caught:
        shape.observed_hop(shape.decoded_steps * 797)
    assert shape.decoded_steps * 797 < needed
    assert caught.value.code == "continuation_extent_audio"


@pytest.mark.parametrize("seconds", sorted(PINNED_G))
def test_the_tail_window_ends_on_the_last_shown_frame_and_sample(seconds: int) -> None:
    """D-05: the window ends at the shown end of the trimmed content, never at what is kept."""

    shape = ContinuationShape.for_segment(seconds, pinned=True)
    frame_start, frame_stop, sample_start, sample_stop = shape.tail_window()

    assert frame_stop - 1 == 24 * seconds - 1
    assert frame_stop - frame_start == PIN_FRAMES
    assert sample_stop == SAMPLE_RATE * seconds
    assert sample_stop - sample_start == PIN_SAMPLES
    # Frames that exist only to fill the lattice lie beyond the window.
    assert shape.kept_frames >= frame_stop


def test_a_segment_with_no_predecessor_trims_nothing() -> None:
    shape = ContinuationShape.for_segment(6, pinned=False)
    assert (shape.trim_frames, shape.trim_samples) == (0, 0)
    assert shape.kept_frames == shape.generated_frames == 158


# --- Handle bindings -----------------------------------------------------------------------------


def test_a_well_formed_binding_is_accepted_and_names_the_tail_it_serves() -> None:
    capture = _binding()
    consume = _binding(role=HandleRole.CONSUME, record_tail=False)

    assert capture.tail_ordinal == 2
    assert consume.tail_ordinal == 1
    assert capture.shape.generated_frames == 175


@pytest.mark.parametrize(
    ("overrides", "code"),
    [
        ({"trim_frames": 38}, "continuation_trim"),
        ({"trim_frames": 40}, "continuation_trim"),
        ({"generated_frames": 174}, "handle_binding"),
        ({"route": "other"}, "handle_binding"),
        ({"ordinal": 0}, "handle_binding"),
        ({"attempt_epoch": 3}, "handle_binding"),
        ({"record_tail": 1}, "handle_binding"),
        ({"predecessor_terminal_fingerprint": None}, "handle_binding"),
        ({"predecessor_terminal_fingerprint": "sha256:xyz"}, "handle_binding"),
        ({"sequence_id": "has space"}, "handle_binding"),
        ({"width": 0}, "continuation_geometry"),
        ({"height": 8_193}, "continuation_geometry"),
        ({"shown_seconds": 14, "generated_frames": 379}, "continuation_shown_seconds"),
    ],
)
def test_a_malformed_binding_is_refused_with_its_closed_code(
    overrides: dict[str, object], code: str
) -> None:
    with pytest.raises(SequenceContinuationError) as caught:
        _binding(**overrides)
    assert caught.value.code == code


def test_a_consume_binding_exists_only_for_a_pinned_successor_and_never_captures() -> None:
    for overrides in (
        {"record_tail": True},
        {"trim_frames": 0, "generated_frames": 124, "predecessor_terminal_fingerprint": None},
        {"ordinal": 1},
        {"predecessor_terminal_fingerprint": None},
    ):
        values: dict[str, object] = {"role": HandleRole.CONSUME, "record_tail": False}
        values.update(overrides)
        with pytest.raises(SequenceContinuationError) as caught:
            _binding(**values)
        assert caught.value.code == "handle_binding"


def test_the_first_segment_has_no_pin_and_only_records_its_tail() -> None:
    first = _binding(
        ordinal=1,
        trim_frames=0,
        generated_frames=124,
        predecessor_terminal_fingerprint=None,
    )
    assert first.shape.trim_frames == 0

    with pytest.raises(SequenceContinuationError):
        # Nothing to trim and nothing to record: a Finish node here would have nothing to do.
        _binding(
            ordinal=1,
            trim_frames=0,
            generated_frames=124,
            predecessor_terminal_fingerprint=None,
            record_tail=False,
        )
    with pytest.raises(SequenceContinuationError):
        # A pinned segment must name the predecessor it was pinned to.
        _binding(predecessor_terminal_fingerprint=None)


def test_the_capture_bound_tail_fits_the_per_entry_bound_and_two_fit_the_sequence_bound() -> None:
    # The constants are the capture bound by area, not a canvas: a tail of any size within it
    # needs at most the bytes budgeted here, so the entry-size refusal at prepare stays sound.
    entry = tail_entry_bytes(CONTEXT_CANVAS_WIDTH, CONTEXT_CANVAS_HEIGHT)

    assert (CONTEXT_CANVAS_WIDTH, CONTEXT_CANVAS_HEIGHT) == (1344, 768)
    assert entry == 121_182_464
    assert entry <= MAX_TAIL_ENTRY_BYTES
    assert 2 * entry <= MAX_TAIL_SEQUENCE_BYTES < 3 * entry
    assert tail_entry_bytes(768, 1344) == entry
    assert tail_entry_bytes(864, 480) == 48_522_240 + 416_000 < entry
    _binding(width=CONTEXT_CANVAS_WIDTH, height=CONTEXT_CANVAS_HEIGHT)


@pytest.mark.parametrize(
    ("width", "height"), [(864, 480), (1344, 768), (768, 1344), (8_192, 126), (1, 1)]
)
def test_a_size_within_the_capture_bound_is_accepted(width: int, height: int) -> None:
    bounded_geometry(width, height, CONTEXT_CANVAS_WIDTH, CONTEXT_CANVAS_HEIGHT)


@pytest.mark.parametrize(
    ("width", "height"),
    [(1345, 768), (1344, 769), (8_192, 127), (8_193, 1), (0, 480), (864, -1), (864.0, 480)],
)
def test_a_size_above_the_capture_bound_or_not_a_size_is_refused(
    width: object, height: object
) -> None:
    with pytest.raises(SequenceContinuationError) as caught:
        bounded_geometry(width, height, CONTEXT_CANVAS_WIDTH, CONTEXT_CANVAS_HEIGHT)
    assert caught.value.code == "continuation_geometry"


def test_a_geometry_whose_tail_cannot_be_kept_is_refused_at_the_binding() -> None:
    assert tail_entry_bytes(2_048, 1_536) > MAX_TAIL_ENTRY_BYTES
    for role, record_tail in ((HandleRole.CAPTURE, True), (HandleRole.CONSUME, False)):
        with pytest.raises(SequenceContinuationError) as caught:
            _binding(role=role, record_tail=record_tail, width=2_048, height=1_536)
        assert caught.value.code == "continuation_entry_too_large"


def test_a_capture_that_neither_records_nor_is_oversized_still_accepts_a_large_canvas() -> None:
    """The entry bound guards a tail that would be stored; the last segment stores nothing."""

    _binding(role=HandleRole.CAPTURE, record_tail=False, width=2_048, height=1_536)


def test_the_handle_pattern_is_a_fixed_prefix_and_twenty_two_url_safe_characters() -> None:
    assert HANDLE_PATTERN.fullmatch("sch_" + "A" * 22)
    assert HANDLE_PATTERN.fullmatch("sch_" + "a_-" * 7 + "a")
    for bad in ("", "sch_", "sch_" + "A" * 21, "sch_" + "A" * 23, "SCH_" + "A" * 22, "x" * 26):
        assert HANDLE_PATTERN.fullmatch(bad) is None


# --- The trim receipt and the contract fingerprint -----------------------------------------------


def _receipt(**overrides: object) -> ContinuationTrimReceipt:
    values: dict[str, object] = {
        "sequence_id": "sequence.1",
        "ordinal": 2,
        "attempt_epoch": 1,
        "route": CONTINUATION_ROUTE,
        "shown_seconds": 5,
        "generated_frames": 175,
        "trim_frames": 39,
        "trim_samples": 52_000,
        "kept_frames": 136,
        "decoded_samples": 233_600,
        "observed_hop": 800,
        "tail_recorded": True,
    }
    values.update(overrides)
    return ContinuationTrimReceipt(**values)  # type: ignore[arg-type]


def test_a_trim_receipt_is_numbers_only() -> None:
    wire = _receipt().to_wire()

    assert set(wire) == {
        "schema",
        "sequence_id",
        "ordinal",
        "attempt_epoch",
        "route",
        "shown_seconds",
        "generated_frames",
        "trim_frames",
        "trim_samples",
        "kept_frames",
        "decoded_samples",
        "observed_hop",
        "tail_recorded",
    }
    forbidden = ("handle", "path", "url", "prompt", "media", "locator", "bytes")
    assert not any(token in key for key in wire for token in forbidden)


def test_a_trim_receipt_fingerprint_follows_every_number_it_records() -> None:
    base = _receipt().fingerprint

    assert base == _receipt().fingerprint
    receipt = _receipt()
    for changed in (
        replace(receipt, kept_frames=135),
        replace(receipt, observed_hop=799),
        replace(receipt, trim_samples=51_999),
        replace(receipt, tail_recorded=False),
    ):
        assert changed.fingerprint != base


def test_the_trim_contract_fingerprint_is_pinned() -> None:
    """A change to the route, the pin or the trim changes this value on purpose and on review."""

    assert trim_contract_fingerprint() == (
        "sha256:2b04f92a02d524766c9e8cbed2a6b1f9a29432b0434e27f5bf6316c6bd343a8a"
    )


def test_the_join_vocabulary_is_closed() -> None:
    assert (JOIN_CUT, JOIN_CONTINUATION_V1) == ("cut", "continuation_v1")
    assert CONTINUATION_ROUTE == "r_g_l"
