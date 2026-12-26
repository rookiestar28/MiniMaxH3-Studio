"""The two continuation nodes on real tensors: exact trim, exact tail window, refusals first.

The decode is value-encoded: frame ``i`` holds the value ``i`` and sample ``k`` holds the value
``k``, so "which frames and samples survived" is read from content, not only from counts.
"""

from __future__ import annotations

import itertools
from collections.abc import Callable
from dataclasses import replace
from typing import Any

import pytest

torch = pytest.importorskip("torch")

from comfyui_h3_context import sequence_continuation_nodes as nodes  # noqa: E402
from comfyui_h3_context.adapters.sequence_continuation_registry import (  # noqa: E402
    SequenceContinuationRegistry,
    SlotHandles,
)
from comfyui_h3_context.adapters.sequence_continuation_store import TailPayload  # noqa: E402
from comfyui_h3_context.core.sequence_continuation import (  # noqa: E402
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    SAMPLE_RATE,
    TAIL_FRAME_CHANNELS,
    ContinuationShape,
    HandleRole,
    SequenceContinuationError,
    decoded_audio_steps,
)

FINGERPRINT = "sha256:" + "c" * 64
WIDTH = 16
HEIGHT = 8
CHANNELS = 2
HOP = 800
TTL = 900.0
#: The chain the supplied-host run uses: shown seconds 6, 5 and 7.
CHAIN = (6, 5, 7)


class _Clock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


def _registry() -> tuple[SequenceContinuationRegistry, _Clock]:
    clock = _Clock()
    counter = itertools.count(1)
    registry = SequenceContinuationRegistry(
        clock=clock, token_factory=lambda: "sch_" + format(next(counter), "022d")
    )
    return registry, clock


def _slot(
    registry: SequenceContinuationRegistry,
    clock: _Clock,
    *,
    ordinal: int,
    seconds: int,
    pinned: bool,
    record_tail: bool,
) -> SlotHandles:
    return registry.issue_slot_handles(
        sequence_id="sequence.1",
        ordinal=ordinal,
        attempt_epoch=1,
        predecessor_terminal_fingerprint=FINGERPRINT if pinned else None,
        shown_seconds=seconds,
        width=WIDTH,
        height=HEIGHT,
        pinned=pinned,
        record_tail=record_tail,
        expires_at=clock.now + TTL,
    )


def _seed_tail(registry: SequenceContinuationRegistry) -> None:
    """Segment 1's stored tail, so a pinned slot 2 can be prepared."""

    registry.store.commit(
        sequence_id="sequence.1",
        ordinal=1,
        frames=bytes(PIN_FRAMES * HEIGHT * WIDTH * 3),
        pcm=bytes(CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
        width=WIDTH,
        height=HEIGHT,
        channels=CHANNELS,
    )


def _decode(
    seconds: int, *, pinned: bool, hop: int = HOP, frames: int | None = None
) -> tuple[Any, dict[str, Any]]:
    """A value-encoded decode of the length the real graph produces for this segment."""

    shape = ContinuationShape.for_segment(seconds, pinned=pinned)
    count = shape.generated_frames if frames is None else frames
    samples = shape.decoded_steps * hop
    images = (
        (torch.arange(count) % 256)
        .float()
        .div(255.0)
        .view(count, 1, 1, 1)
        .expand(count, HEIGHT, WIDTH, TAIL_FRAME_CHANNELS)
        .clone()
    )
    waveform = torch.arange(samples, dtype=torch.float32).view(1, 1, samples).repeat(1, CHANNELS, 1)
    return images, {"waveform": waveform, "sample_rate": SAMPLE_RATE}


def _frame_values(images: Any) -> list[int]:
    return [int(round(float(value) * 255.0)) for value in images[:, 0, 0, 0]]


def _assert_trim_contract(
    original: tuple[Any, dict[str, Any]], result: tuple[Any, dict[str, Any]]
) -> None:
    """The oracle for 'exactly the pin was removed', written without the implementation's names."""

    images_in, audio_in = original
    images_out, audio_out = result
    assert images_out.shape[0] == images_in.shape[0] - 39
    assert audio_out["waveform"].shape[-1] == audio_in["waveform"].shape[-1] - 52_000
    assert _frame_values(images_out)[0] == 39
    assert _frame_values(images_out)[-1] == images_in.shape[0] - 1
    assert float(audio_out["waveform"][0, 0, 0]) == 52_000.0
    assert float(audio_out["waveform"][0, 0, -1]) == float(audio_in["waveform"].shape[-1] - 1)


def _refusal(call: Callable[[], object]) -> SequenceContinuationError:
    with pytest.raises(SequenceContinuationError) as caught:
        call()
    return caught.value


# --- The trim ------------------------------------------------------------------------------------


def test_a_pinned_segment_loses_exactly_thirty_nine_frames_and_fifty_two_thousand_samples() -> None:
    registry, clock = _registry()
    first = _slot(registry, clock, ordinal=1, seconds=6, pinned=False, record_tail=True)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False))
    second = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=False)
    original = _decode(5, pinned=True)

    result = nodes.finish_segment(registry, second.capture, *original)

    assert original[0].shape[0] == 175
    assert result[0].shape[0] == 136
    _assert_trim_contract(original, result)
    receipt = registry.trim_receipt("sequence.1", 2)
    assert receipt is not None
    assert (receipt.trim_frames, receipt.trim_samples, receipt.kept_frames) == (39, 52_000, 136)
    assert (receipt.generated_frames, receipt.decoded_samples, receipt.observed_hop) == (
        175,
        233_600,
        HOP,
    )


@pytest.mark.parametrize(("frame_trim", "sample_trim"), [(38, 50_667), (40, 53_333), (39, 51_999)])
def test_the_oracle_catches_an_off_by_one_trim(
    monkeypatch: pytest.MonkeyPatch, frame_trim: int, sample_trim: int
) -> None:
    """Mutation proof: with the trim length perturbed, the extent oracle must fail."""

    real: Any = ContinuationShape.for_segment.__func__  # type: ignore[attr-defined]

    def mutant(cls: type[ContinuationShape], seconds: int, *, pinned: bool) -> ContinuationShape:
        shape: ContinuationShape = real(cls, seconds, pinned=pinned)
        if not pinned:
            return shape
        result: ContinuationShape = replace(
            shape,
            trim_frames=frame_trim,
            trim_samples=sample_trim,
            kept_frames=shape.generated_frames - frame_trim,
        )
        return result

    registry, clock = _registry()
    first = _slot(registry, clock, ordinal=1, seconds=6, pinned=False, record_tail=True)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False))
    second = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=False)
    original = _decode(5, pinned=True)

    with monkeypatch.context() as patch:
        patch.setattr(ContinuationShape, "for_segment", classmethod(mutant))
        result = nodes.finish_segment(registry, second.capture, *original)

    with pytest.raises(AssertionError):
        _assert_trim_contract(original, result)


def test_a_segment_with_no_predecessor_passes_through_bit_exact() -> None:
    registry, clock = _registry()
    handles = _slot(registry, clock, ordinal=1, seconds=6, pinned=False, record_tail=True)
    images, audio = _decode(6, pinned=False)

    out_images, out_audio = nodes.finish_segment(registry, handles.capture, images, audio)

    assert torch.equal(out_images, images)
    assert torch.equal(out_audio["waveform"], audio["waveform"])
    assert out_audio["sample_rate"] == SAMPLE_RATE
    receipt = registry.trim_receipt("sequence.1", 1)
    assert receipt is not None and (receipt.trim_frames, receipt.trim_samples) == (0, 0)
    assert receipt.kept_frames == 158


@pytest.mark.parametrize("hop", [800, 1024, 2048])
def test_the_extent_follows_the_observed_hop_not_a_fixed_samples_per_frame(hop: int) -> None:
    registry, clock = _registry()
    handles = _slot(registry, clock, ordinal=1, seconds=6, pinned=False, record_tail=True)

    nodes.finish_segment(registry, handles.capture, *_decode(6, pinned=False, hop=hop))

    receipt = registry.trim_receipt("sequence.1", 1)
    assert receipt is not None and receipt.observed_hop == hop
    assert receipt.decoded_samples == decoded_audio_steps(158) * hop


# --- The tail window and the chain ---------------------------------------------------------------


def test_the_chain_6_5_7_trims_each_segment_and_carries_the_exact_tail_across_each_join() -> None:
    registry, clock = _registry()

    # Segment 1: 6 s, no pin. Its tail is its last 39 shown frames and 52,000 shown samples.
    first = _slot(registry, clock, ordinal=1, seconds=6, pinned=False, record_tail=True)
    one = _decode(6, pinned=False)
    out_one = nodes.finish_segment(registry, first.capture, *one)
    assert out_one[0].shape[0] == 158
    tail_one_frames = list(range(24 * 6 - 39, 24 * 6))
    stored = registry.store.read("sequence.1", 1)
    assert stored.frames == bytes(
        value for frame in tail_one_frames for value in [frame] * (HEIGHT * WIDTH * 3)
    )

    # Segment 2: 5 s, pinned to segment 1's tail, which it also records.
    second = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
    pin_images, pin_audio = nodes.tail_segment(registry, second.consume)
    assert pin_images.shape == (PIN_FRAMES, HEIGHT, WIDTH, TAIL_FRAME_CHANNELS)
    assert _frame_values(pin_images) == tail_one_frames
    assert pin_audio is not None
    assert pin_audio["waveform"].shape == (1, CHANNELS, PIN_SAMPLES)
    assert float(pin_audio["waveform"][0, 0, 0]) == float(32_000 * 6 - 52_000)
    assert float(pin_audio["waveform"][0, 1, -1]) == float(32_000 * 6 - 1)

    two = _decode(5, pinned=True)
    out_two = nodes.finish_segment(registry, second.capture, *two)
    _assert_trim_contract(two, out_two)
    # The new tail ends on the last SHOWN frame of segment 2 (index 24*5-1 after the trim), which
    # is original frame 39 + 24*5 - 1, never at the end of the lattice-filled remainder.
    tail_two_frames = [39 + frame for frame in range(24 * 5 - 39, 24 * 5)]
    assert tail_two_frames[-1] == 158
    assert registry.store.live_status("sequence.1", 1) == "tail_missing"
    stored_two = registry.store.read("sequence.1", 2)
    assert stored_two.frames[:: HEIGHT * WIDTH * 3][:PIN_FRAMES] == bytes(tail_two_frames)

    # Segment 3: 7 s, the last one; it trims and records nothing.
    third = _slot(registry, clock, ordinal=3, seconds=7, pinned=True, record_tail=False)
    nodes.tail_segment(registry, third.consume)
    three = _decode(7, pinned=True)
    out_three = nodes.finish_segment(registry, third.capture, *three)
    _assert_trim_contract(three, out_three)
    assert (three[0].shape[0], out_three[0].shape[0]) == (209, 170)
    assert registry.store.live_status("sequence.1", 3) == "tail_missing"
    assert registry.trim_receipt("sequence.1", 3).tail_recorded is False  # type: ignore[union-attr]


def test_the_tail_window_ends_on_the_last_shown_frame_for_every_pinned_length() -> None:
    for seconds in range(4, 14):
        registry, clock = _registry()
        _slot(registry, clock, ordinal=1, seconds=4, pinned=False, record_tail=True)
        handles = registry.issue_slot_handles(
            sequence_id="sequence.1",
            ordinal=1,
            attempt_epoch=1,
            predecessor_terminal_fingerprint=None,
            shown_seconds=seconds,
            width=WIDTH,
            height=HEIGHT,
            pinned=False,
            record_tail=True,
            expires_at=clock.now + TTL,
        )
        images, audio = _decode(seconds, pinned=False)

        nodes.finish_segment(registry, handles.capture, images, audio)

        stored = registry.store.read("sequence.1", 1)
        last = stored.frames[-HEIGHT * WIDTH * 3]
        # The value encoding wraps at 256, so compare modulo 256.
        assert last == (24 * seconds - 1) % 256


# --- Refusals come first -------------------------------------------------------------------------


class _Untouchable:
    """Reports a shape and refuses to be sliced: proves no trim ran before a refusal."""

    def __init__(self, shape: tuple[int, ...]) -> None:
        self.shape = shape
        self.ndim = len(shape)

    def __getitem__(self, key: object) -> object:
        raise AssertionError("the node trimmed before it had checked the decode")


def test_a_wrong_decoded_frame_count_is_refused_before_any_trim_or_capture() -> None:
    """REPLY-1468: ``check_decoded`` raises ``continuation_extent_video`` ahead of the trim."""

    registry, clock = _registry()
    _seed_tail(registry)
    pinned = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
    shape = ContinuationShape.for_segment(5, pinned=True)
    # 174 frames where 175 were generated. Both stubs refuse slicing, so a trim that ran before
    # the check would surface as an AssertionError, not as the typed refusal asserted below.
    short = _Untouchable((shape.generated_frames - 1, HEIGHT, WIDTH, TAIL_FRAME_CHANNELS))
    audio = {
        "waveform": _Untouchable((1, CHANNELS, shape.decoded_steps * HOP)),
        "sample_rate": SAMPLE_RATE,
    }
    entries_before = registry.stats()["entries"]

    error = _refusal(lambda: nodes.finish_segment(registry, pinned.capture, short, audio))

    assert error.code == "continuation_extent_video"
    assert registry.stats()["entries"] == entries_before  # nothing was committed
    assert registry.trim_receipt("sequence.1", 2) is None
    assert _refusal(lambda: registry.redeem(pinned.capture, HandleRole.CAPTURE)).code == (
        "handle_redeemed"
    )


@pytest.mark.parametrize("delta_steps", [-1, 1])
def test_an_off_by_one_audio_step_count_is_refused_before_any_trim(delta_steps: int) -> None:
    registry, clock = _registry()
    _seed_tail(registry)
    pinned = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
    shape = ContinuationShape.for_segment(5, pinned=True)
    images = _Untouchable((shape.generated_frames, HEIGHT, WIDTH, TAIL_FRAME_CHANNELS))
    audio = {
        "waveform": _Untouchable((1, CHANNELS, (shape.decoded_steps + delta_steps) * HOP)),
        "sample_rate": SAMPLE_RATE,
    }

    error = _refusal(lambda: nodes.finish_segment(registry, pinned.capture, images, audio))

    assert error.code == "continuation_extent_audio"
    assert registry.trim_receipt("sequence.1", 2) is None


@pytest.mark.parametrize(
    ("images_shape", "audio", "code"),
    [
        ((175, HEIGHT, WIDTH), {"sample_rate": SAMPLE_RATE}, "continuation_geometry"),
        ((175, HEIGHT, WIDTH, 4), {"sample_rate": SAMPLE_RATE}, "continuation_geometry"),
        ((175, HEIGHT + 1, WIDTH, 3), {"sample_rate": SAMPLE_RATE}, "continuation_geometry"),
        ((175, HEIGHT, WIDTH + 1, 3), {"sample_rate": SAMPLE_RATE}, "continuation_geometry"),
        ((175, HEIGHT, WIDTH, 3), {"sample_rate": 16_000}, "continuation_extent_audio"),
        ((175, HEIGHT, WIDTH, 3), None, "continuation_extent_audio"),
    ],
)
def test_a_decode_of_the_wrong_shape_is_refused_by_closed_code(
    images_shape: tuple[int, ...], audio: Any, code: str
) -> None:
    registry, clock = _registry()
    _seed_tail(registry)
    pinned = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
    if isinstance(audio, dict):
        audio = {**audio, "waveform": _Untouchable((1, CHANNELS, 233_600))}

    error = _refusal(
        lambda: nodes.finish_segment(registry, pinned.capture, _Untouchable(images_shape), audio)
    )

    assert error.code == code


def test_a_batched_or_scalar_waveform_is_refused() -> None:
    registry, clock = _registry()
    _seed_tail(registry)
    images = _Untouchable((175, HEIGHT, WIDTH, 3))
    for shape in ((2, CHANNELS, 233_600), (CHANNELS, 233_600)):
        pinned = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
        assert pinned.capture is not None
        audio = {"waveform": _Untouchable(shape), "sample_rate": SAMPLE_RATE}
        error = _spent_finish(registry, pinned.capture, images, audio)
        assert error.code == "continuation_extent_audio"


def _spent_finish(
    registry: SequenceContinuationRegistry, handle: str, images: Any, audio: Any
) -> SequenceContinuationError:
    """The refusal ``finish_segment`` raises for this handle, with the arguments bound now."""

    return _refusal(lambda: nodes.finish_segment(registry, handle, images, audio))


# --- Roles ---------------------------------------------------------------------------------------


def test_a_swapped_role_is_refused_by_both_nodes_and_neither_commits_nor_reads() -> None:
    """Mutation proof for the roles: capture cannot drive Tail, nor consume drive Finish."""

    registry, clock = _registry()
    _seed_tail(registry)
    handles = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)

    assert _refusal(lambda: nodes.tail_segment(registry, handles.capture)).code == "handle_role"
    images, audio = _decode(5, pinned=True)
    assert (
        _refusal(lambda: nodes.finish_segment(registry, handles.consume, images, audio)).code
        == "handle_role"
    )
    assert registry.trim_receipt("sequence.1", 2) is None
    # The wrong node burned neither handle: each still works for the node it was minted for.
    assert nodes.tail_segment(registry, handles.consume)[0].shape[0] == PIN_FRAMES
    assert nodes.finish_segment(registry, handles.capture, images, audio)[0].shape[0] == 136


@pytest.mark.parametrize("handle", [None, 7, "", "not-a-handle", "sch_short"])
def test_a_value_that_is_not_a_handle_is_refused_by_both_nodes(handle: object) -> None:
    registry, _ = _registry()
    images, audio = _decode(5, pinned=True)

    assert _refusal(lambda: nodes.tail_segment(registry, handle)).code == "handle_invalid"
    assert (
        _refusal(lambda: nodes.finish_segment(registry, handle, images, audio)).code
        == "handle_invalid"
    )


# --- The Tail node's own extent check ------------------------------------------------------------


def _forged(registry: SequenceContinuationRegistry, payload: TailPayload) -> None:
    registry.store.read = lambda sequence_id, ordinal: payload  # type: ignore[method-assign]


@pytest.mark.parametrize(
    ("frames", "pcm", "code"),
    [
        (PIN_FRAMES - 1, PIN_SAMPLES, "continuation_extent_video"),
        (PIN_FRAMES + 1, PIN_SAMPLES, "continuation_extent_video"),
        (PIN_FRAMES, PIN_SAMPLES - 1, "continuation_extent_audio"),
        (PIN_FRAMES, PIN_SAMPLES + 1, "continuation_extent_audio"),
    ],
)
def test_the_tail_node_refuses_a_tail_that_is_one_frame_or_one_sample_off(
    frames: int, pcm: int, code: str
) -> None:
    """Defence in depth: the store already refuses these at commit, so the read is forged."""

    registry, clock = _registry()
    _seed_tail(registry)
    handles = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
    _forged(
        registry,
        TailPayload(
            bytes(frames * HEIGHT * WIDTH * 3),
            bytes(CHANNELS * pcm * PCM_BYTES_PER_SAMPLE),
            WIDTH,
            HEIGHT,
            CHANNELS,
        ),
    )

    assert _refusal(lambda: nodes.tail_segment(registry, handles.consume)).code == code


def test_a_tail_whose_bytes_are_not_a_whole_number_of_frames_is_refused_as_an_extent() -> None:
    registry, clock = _registry()
    _seed_tail(registry)
    handles = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
    _forged(
        registry,
        TailPayload(
            bytes(PIN_FRAMES * HEIGHT * WIDTH * 3 - 1),
            bytes(CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
            WIDTH,
            HEIGHT,
            CHANNELS,
        ),
    )

    assert (
        _refusal(lambda: nodes.tail_segment(registry, handles.consume)).code
        == "continuation_extent_video"
    )


def test_a_stored_tail_above_the_slots_capture_bound_is_refused() -> None:
    """The slot binds 16 x 8 as its bound by area; a stored 17 x 8 tail exceeds it."""

    registry, clock = _registry()
    _seed_tail(registry)
    handles = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=True)
    _forged(
        registry,
        TailPayload(
            bytes(PIN_FRAMES * HEIGHT * (WIDTH + 1) * 3),
            bytes(CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
            WIDTH + 1,
            HEIGHT,
            CHANNELS,
        ),
    )

    assert (
        _refusal(lambda: nodes.tail_segment(registry, handles.consume)).code
        == "continuation_geometry"
    )


# --- The node classes ----------------------------------------------------------------------------


def test_the_node_classes_declare_one_opaque_string_handle_and_two_outputs() -> None:
    for node in (nodes.H3SequenceContinuationTailNode, nodes.H3SequenceContinuationFinishNode):
        required = node.INPUT_TYPES()["required"]
        assert required["handle"][0] == "STRING"
        assert required["handle"][1]["multiline"] is False
        assert node.RETURN_TYPES == ("IMAGE", "AUDIO")
        assert node.FUNCTION == "execute"
        assert "OUTPUT_NODE" not in vars(node)
    tail_inputs = nodes.H3SequenceContinuationTailNode.INPUT_TYPES()["required"]
    finish_inputs = nodes.H3SequenceContinuationFinishNode.INPUT_TYPES()["required"]
    assert set(tail_inputs) == {"handle"}
    assert set(finish_inputs) == {"images", "audio", "handle"}


def test_validate_inputs_accepts_only_a_well_formed_handle_and_never_a_registry_state() -> None:
    for node in (nodes.H3SequenceContinuationTailNode, nodes.H3SequenceContinuationFinishNode):
        assert node.VALIDATE_INPUTS("sch_" + "A" * 22) is True
        for bad in ("", "sch_", "sch_" + "A" * 21, None, 3):
            assert node.VALIDATE_INPUTS(bad) == "handle_invalid"


def test_the_node_methods_reach_the_registry_the_composition_root_owns(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry, clock = _registry()
    handles = _slot(registry, clock, ordinal=1, seconds=6, pinned=False, record_tail=True)
    monkeypatch.setattr(nodes, "_registry", lambda: registry)
    images, audio = _decode(6, pinned=False)

    assert handles.capture is not None
    result = nodes.H3SequenceContinuationFinishNode().execute(images, audio, handles.capture)

    assert torch.equal(result[0], images)
    assert registry.store.live_status("sequence.1", 1) is None


# --- The opening video's tail ---------------------------------------------------------------------


def test_segment_one_pins_the_opening_tail_and_sets_the_size_of_the_chain() -> None:
    """The opening tail is kept under ordinal 0 and may have another size than segment 1 decodes."""

    registry, clock = _registry()
    registry.store.commit_opening(
        sequence_id="sequence.1",
        frames=bytes(PIN_FRAMES * (HEIGHT + 8) * (WIDTH + 16) * 3),
        pcm=bytes(CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
        width=WIDTH + 16,
        height=HEIGHT + 8,
        channels=CHANNELS,
    )
    handles = registry.issue_slot_handles(
        sequence_id="sequence.1",
        ordinal=1,
        attempt_epoch=1,
        predecessor_terminal_fingerprint=FINGERPRINT,
        shown_seconds=5,
        width=64,
        height=64,
        pinned=True,
        record_tail=True,
        expires_at=clock.now + TTL,
        opening=True,
    )
    assert handles.consume is not None and handles.capture is not None

    images, audio = nodes.tail_segment(registry, handles.consume)
    assert tuple(images.shape) == (PIN_FRAMES, HEIGHT + 8, WIDTH + 16, TAIL_FRAME_CHANNELS)
    assert audio is not None and audio["waveform"].shape[-1] == PIN_SAMPLES

    original = _decode(5, pinned=True)
    result = nodes.finish_segment(registry, handles.capture, *original)

    _assert_trim_contract(original, result)
    assert registry.store.live_status("sequence.1", 1) is None
    # N+1's commit deletes N's tail, the opening one included.
    assert registry.store.live_status("sequence.1", 0) == "tail_missing"


def test_a_later_segment_still_refuses_another_size_than_its_predecessor() -> None:
    registry, clock = _registry()
    registry.store.commit(
        sequence_id="sequence.1",
        ordinal=1,
        frames=bytes(PIN_FRAMES * (HEIGHT + 8) * (WIDTH + 16) * 3),
        pcm=bytes(CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
        width=WIDTH + 16,
        height=HEIGHT + 8,
        channels=CHANNELS,
    )
    handles = _slot(registry, clock, ordinal=2, seconds=5, pinned=True, record_tail=False)
    assert handles.capture is not None

    refusal = _refusal(
        lambda: nodes.finish_segment(registry, handles.capture, *_decode(5, pinned=True))
    )
    assert refusal.code == "continuation_geometry"


def test_an_opening_video_without_sound_pins_the_pictures_alone() -> None:
    registry, clock = _registry()
    registry.store.commit_opening(
        sequence_id="sequence.1",
        frames=bytes(PIN_FRAMES * HEIGHT * WIDTH * 3),
        pcm=b"",
        width=WIDTH,
        height=HEIGHT,
        channels=0,
    )
    handles = registry.issue_slot_handles(
        sequence_id="sequence.1",
        ordinal=1,
        attempt_epoch=1,
        predecessor_terminal_fingerprint=FINGERPRINT,
        shown_seconds=5,
        width=64,
        height=64,
        pinned=True,
        record_tail=False,
        expires_at=clock.now + TTL,
        opening=True,
    )
    assert handles.consume is not None

    images, audio = nodes.tail_segment(registry, handles.consume)
    assert images.shape[0] == PIN_FRAMES
    assert audio is None


def test_a_generated_tail_is_never_kept_without_sound() -> None:
    registry, _ = _registry()
    with pytest.raises(SequenceContinuationError):
        registry.store.commit(
            sequence_id="sequence.1",
            ordinal=1,
            frames=bytes(PIN_FRAMES * HEIGHT * WIDTH * 3),
            pcm=b"",
            width=WIDTH,
            height=HEIGHT,
            channels=0,
        )
    assert registry.store.stats()["entries"] == 0
