"""The continuation handle authority: opaque, single-use, bound, short-lived and typed.

Every refusal is a closed ``SequenceContinuationError`` code, and no refusal reads a tail byte.
"""

from __future__ import annotations

import itertools
import time
from dataclasses import replace

import pytest

from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
    SlotHandles,
    build_sequence_continuation,
)
from comfyui_h3_context.adapters.sequence_continuation_store import (
    PrivateContinuationFrameStore,
)
from comfyui_h3_context.core.sequence_continuation import (
    CONTINUATION_ROUTE,
    HANDLE_PATTERN,
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    TAIL_FRAME_CHANNELS,
    ContinuationHandleBinding,
    ContinuationTrimReceipt,
    HandleRole,
    SequenceContinuationError,
)

FINGERPRINT = "sha256:" + "b" * 64
WIDTH = 16
HEIGHT = 8
CHANNELS = 2
TTL = 900.0


class _Clock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


class _Tokens:
    """A deterministic, pattern-valid handle source."""

    def __init__(self) -> None:
        self._counter = itertools.count(1)

    def __call__(self) -> str:
        return "sch_" + format(next(self._counter), "022d")


def _registry(
    clock: _Clock | None = None,
    tokens: object | None = None,
) -> tuple[SequenceContinuationRegistry, _Clock]:
    clock = clock or _Clock()
    registry = SequenceContinuationRegistry(
        clock=clock,
        token_factory=tokens or _Tokens(),  # type: ignore[arg-type]
    )
    return registry, clock


def _binding(
    clock: _Clock,
    *,
    role: HandleRole = HandleRole.CAPTURE,
    sequence: str = "sequence.1",
    ordinal: int = 2,
    epoch: int = 1,
    record_tail: bool = True,
    expires_in: float = TTL,
) -> ContinuationHandleBinding:
    return ContinuationHandleBinding(
        role=role,
        sequence_id=sequence,
        ordinal=ordinal,
        attempt_epoch=epoch,
        predecessor_terminal_fingerprint=FINGERPRINT,
        shown_seconds=5,
        generated_frames=175,
        trim_frames=PIN_FRAMES,
        record_tail=record_tail and role is HandleRole.CAPTURE,
        width=WIDTH,
        height=HEIGHT,
        route=CONTINUATION_ROUTE,
        expires_at=clock.now + expires_in,
    )


def _commit_tail(
    store: PrivateContinuationFrameStore, *, sequence: str = "sequence.1", ordinal: int = 1
) -> None:
    store.commit(
        sequence_id=sequence,
        ordinal=ordinal,
        frames=bytes(PIN_FRAMES * HEIGHT * WIDTH * TAIL_FRAME_CHANNELS),
        pcm=bytes(CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
        width=WIDTH,
        height=HEIGHT,
        channels=CHANNELS,
    )


def _redeem_refusal(
    registry: SequenceContinuationRegistry, handle: object, role: HandleRole
) -> str:
    with pytest.raises(SequenceContinuationError) as caught:
        registry.redeem(handle, role)
    return caught.value.code


# --- Issue and redeem ----------------------------------------------------------------------------


def test_a_real_handle_is_a_fixed_prefix_and_random_url_safe_text() -> None:
    """The production token source, on the production clock: no injected determinism."""

    registry = build_sequence_continuation()
    clock = _Clock()
    clock.now = time.monotonic()

    first = registry.issue(_binding(clock, role=HandleRole.CAPTURE))
    second = registry.issue(_binding(clock, role=HandleRole.CONSUME))

    assert HANDLE_PATTERN.fullmatch(first) and HANDLE_PATTERN.fullmatch(second)
    assert first != second
    assert len(first) == len("sch_") + 22


def test_a_handle_names_nothing_about_what_it_stands_for() -> None:
    registry, clock = _registry()
    handle = registry.issue(_binding(clock, sequence="sequence.secret-name"))

    for token in ("sequence", "secret", "sha256", "path", "/", "\\", "http"):
        assert token not in handle
    assert set(registry.stats()) == {"handles", "entries", "bytes"}


def test_a_handle_is_redeemed_once_and_returns_the_binding_it_was_issued_for() -> None:
    registry, clock = _registry()
    binding = _binding(clock)
    handle = registry.issue(binding)

    assert registry.redeem(handle, HandleRole.CAPTURE) is binding
    assert _redeem_refusal(registry, handle, HandleRole.CAPTURE) == "handle_redeemed"
    assert _redeem_refusal(registry, handle, HandleRole.CAPTURE) == "handle_redeemed"


@pytest.mark.parametrize(
    "handle", [None, 5, b"sch_" + b"a" * 22, "", "sch_", "sch_" + "a" * 21, "sch_" + "a" * 23]
)
def test_a_value_that_is_not_a_handle_is_invalid_before_the_registry_is_consulted(
    handle: object,
) -> None:
    registry, _ = _registry()
    assert _redeem_refusal(registry, handle, HandleRole.CAPTURE) == "handle_invalid"


def test_a_well_formed_handle_the_registry_never_issued_is_unknown() -> None:
    registry, _ = _registry()
    assert _redeem_refusal(registry, "sch_" + "z" * 22, HandleRole.CAPTURE) == "handle_unknown"


def test_a_role_that_is_not_a_role_is_refused() -> None:
    registry, clock = _registry()
    handle = registry.issue(_binding(clock))
    assert _redeem_refusal(registry, handle, "capture") == "handle_role"  # type: ignore[arg-type]


def test_a_swapped_role_is_refused_and_does_not_burn_the_right_nodes_handle() -> None:
    """Mutation proof: a Tail node and a Finish node must not redeem each other's handles."""

    registry, clock = _registry()
    capture = registry.issue(_binding(clock, role=HandleRole.CAPTURE))
    consume = registry.issue(_binding(clock, role=HandleRole.CONSUME))

    assert _redeem_refusal(registry, capture, HandleRole.CONSUME) == "handle_role"
    assert _redeem_refusal(registry, consume, HandleRole.CAPTURE) == "handle_role"
    # Both handles are still spendable by the node they were minted for.
    assert registry.redeem(capture, HandleRole.CAPTURE).role is HandleRole.CAPTURE
    assert registry.redeem(consume, HandleRole.CONSUME).role is HandleRole.CONSUME


def test_a_handle_expires_at_its_binding_time_and_says_expired() -> None:
    registry, clock = _registry()
    handle = registry.issue(_binding(clock, expires_in=TTL))

    clock.now += TTL - 1
    assert registry.stats()["handles"] == 1
    clock.now += 1
    assert _redeem_refusal(registry, handle, HandleRole.CAPTURE) == "handle_expired"
    assert registry.stats()["handles"] == 0


def test_a_binding_that_has_already_expired_is_not_issued() -> None:
    registry, clock = _registry()
    with pytest.raises(SequenceContinuationError) as caught:
        registry.issue(_binding(clock, expires_in=0.0))
    assert caught.value.code == "handle_expired"
    assert registry.stats()["handles"] == 0


@pytest.mark.parametrize("value", [None, "binding", {"role": "capture"}])
def test_only_a_binding_can_be_issued(value: object) -> None:
    registry, _ = _registry()
    with pytest.raises(SequenceContinuationError) as caught:
        registry.issue(value)  # type: ignore[arg-type]
    assert caught.value.code == "handle_binding"


def test_a_saved_workflow_with_a_spent_handle_grants_nothing() -> None:
    """The handle in a copied workflow is a STRING: once spent it only produces a typed refusal."""

    registry, clock = _registry()
    handle = registry.issue(_binding(clock))
    registry.redeem(handle, HandleRole.CAPTURE)

    other, _ = _registry(clock)
    assert _redeem_refusal(other, handle, HandleRole.CAPTURE) == "handle_unknown"
    assert _redeem_refusal(registry, handle, HandleRole.CAPTURE) == "handle_redeemed"


# --- Supersession and retirement -----------------------------------------------------------------


def test_the_capture_and_consume_handles_of_one_slot_coexist() -> None:
    registry, clock = _registry()
    capture = registry.issue(_binding(clock, role=HandleRole.CAPTURE))
    consume = registry.issue(_binding(clock, role=HandleRole.CONSUME))

    assert registry.stats()["handles"] == 2
    registry.redeem(capture, HandleRole.CAPTURE)
    registry.redeem(consume, HandleRole.CONSUME)


def test_a_newer_handle_for_the_same_slot_and_role_supersedes_the_older_one() -> None:
    registry, clock = _registry()
    older = registry.issue(_binding(clock))
    newer = registry.issue(_binding(clock))

    assert _redeem_refusal(registry, older, HandleRole.CAPTURE) == "handle_superseded"
    assert registry.redeem(newer, HandleRole.CAPTURE)


@pytest.mark.parametrize(("ordinal", "epoch"), [(3, 1), (2, 2), (4, 1)])
def test_a_handle_for_another_slot_or_attempt_supersedes_every_handle_of_the_old_one(
    ordinal: int, epoch: int
) -> None:
    registry, clock = _registry()
    capture = registry.issue(_binding(clock, role=HandleRole.CAPTURE))
    consume = registry.issue(_binding(clock, role=HandleRole.CONSUME))

    registry.issue(_binding(clock, ordinal=ordinal, epoch=epoch))

    assert _redeem_refusal(registry, capture, HandleRole.CAPTURE) == "handle_superseded"
    assert _redeem_refusal(registry, consume, HandleRole.CONSUME) == "handle_superseded"


def test_issuing_for_another_sequence_retires_its_handles_and_its_tail() -> None:
    registry, clock = _registry()
    old_capture = registry.issue(_binding(clock, sequence="sequence.old"))
    _commit_tail(registry.store, sequence="sequence.old")
    registry.record_trim(_trim("sequence.old"))

    new_capture = registry.issue(_binding(clock, sequence="sequence.new"))

    assert _redeem_refusal(registry, old_capture, HandleRole.CAPTURE) == "handle_foreign_sequence"
    assert registry.store.live_status("sequence.old", 1) == "tail_missing"
    assert registry.trim_receipt("sequence.old", 2) is None
    assert registry.redeem(new_capture, HandleRole.CAPTURE).sequence_id == "sequence.new"


def test_a_sequence_that_spent_every_handle_still_loses_its_tail_to_the_next_sequence() -> None:
    """Without this, a sequence that never reached terminal would keep its tail for 900 s."""

    registry, clock = _registry()
    handle = registry.issue(_binding(clock, sequence="sequence.old"))
    registry.redeem(handle, HandleRole.CAPTURE)
    _commit_tail(registry.store, sequence="sequence.old")
    assert registry.store.live_status("sequence.old", 1) is None

    registry.issue(_binding(clock, sequence="sequence.new"))

    assert registry.store.live_status("sequence.old", 1) == "tail_missing"
    assert registry.stats()["entries"] == 0


def test_retire_slot_retires_that_slots_handles_and_leaves_every_tail() -> None:
    """CRITICAL (registry): slot N's tail is what slot N+1 consumes after N's child is released."""

    registry, clock = _registry()
    capture = registry.issue(_binding(clock, role=HandleRole.CAPTURE))
    consume = registry.issue(_binding(clock, role=HandleRole.CONSUME))
    _commit_tail(registry.store, ordinal=1)

    assert registry.retire_slot("sequence.1", 2) == 2
    assert registry.retire_slot("sequence.1", 2) == 0
    assert _redeem_refusal(registry, capture, HandleRole.CAPTURE) == "handle_released"
    assert _redeem_refusal(registry, consume, HandleRole.CONSUME) == "handle_released"
    assert registry.store.live_status("sequence.1", 1) is None


def test_retire_slot_does_not_touch_another_slot_or_sequence() -> None:
    registry, clock = _registry()
    handle = registry.issue(_binding(clock, ordinal=2))

    assert registry.retire_slot("sequence.1", 3) == 0
    assert registry.retire_slot("sequence.other", 2) == 0
    assert registry.redeem(handle, HandleRole.CAPTURE)


def test_release_sequence_retires_handles_receipts_and_tails_together() -> None:
    registry, clock = _registry()
    handle = registry.issue(_binding(clock))
    _commit_tail(registry.store, ordinal=1)
    _commit_tail(registry.store, ordinal=2)
    registry.record_trim(_trim("sequence.1"))

    # Committing slot 2 deleted slot 1's tail, so one entry remains.
    assert registry.release_sequence("sequence.1") == 1

    assert _redeem_refusal(registry, handle, HandleRole.CAPTURE) == "handle_released"
    assert registry.trim_receipt("sequence.1", 2) is None
    assert registry.stats() == {"handles": 0, "entries": 0, "bytes": 0}


def test_the_live_handle_bound_and_a_token_source_that_cannot_make_a_new_handle_are_typed() -> None:
    registry, clock = _registry()
    for index in range(16):
        registry._live[f"sch_{index:022d}"] = _binding(clock)
    with pytest.raises(SequenceContinuationError) as full:
        registry.issue(_binding(clock, role=HandleRole.CONSUME))
    assert full.value.code == "handle_capacity"

    for bad in ("not-a-handle", "sch_" + "!" * 22, "sch_" + "a" * 21):
        broken, clock2 = _registry(tokens=lambda bad=bad: bad)
        with pytest.raises(SequenceContinuationError) as caught:
            broken.issue(_binding(clock2))
        assert caught.value.code == "handle_capacity"


def test_a_token_source_that_repeats_a_live_or_spent_handle_is_never_trusted() -> None:
    registry, clock = _registry(tokens=lambda: "sch_" + "a" * 22)
    registry.issue(_binding(clock, role=HandleRole.CAPTURE))

    with pytest.raises(SequenceContinuationError) as caught:
        registry.issue(_binding(clock, role=HandleRole.CONSUME))
    assert caught.value.code == "handle_capacity"


# --- Slot handles --------------------------------------------------------------------------------


def _slot(
    registry: SequenceContinuationRegistry,
    clock: _Clock,
    *,
    ordinal: int,
    pinned: bool,
    record_tail: bool,
    sequence: str = "sequence.1",
) -> SlotHandles:
    return registry.issue_slot_handles(
        sequence_id=sequence,
        ordinal=ordinal,
        attempt_epoch=1,
        predecessor_terminal_fingerprint=FINGERPRINT if pinned else None,
        shown_seconds=5,
        width=WIDTH,
        height=HEIGHT,
        pinned=pinned,
        record_tail=record_tail,
        expires_at=clock.now + TTL,
    )


def test_a_first_slot_with_a_successor_gets_a_capture_handle_and_no_consume_handle() -> None:
    registry, clock = _registry()
    handles = _slot(registry, clock, ordinal=1, pinned=False, record_tail=True)

    assert handles.consume is None and handles.capture is not None
    binding = registry.redeem(handles.capture, HandleRole.CAPTURE)
    assert (binding.trim_frames, binding.generated_frames, binding.record_tail) == (0, 124, True)


def test_a_lone_cut_slot_with_no_pin_and_no_tail_needs_no_handle_at_all() -> None:
    registry, clock = _registry()
    assert _slot(registry, clock, ordinal=1, pinned=False, record_tail=False) == SlotHandles(
        capture=None, consume=None
    )
    assert registry.stats()["handles"] == 0


def test_a_pinned_middle_slot_gets_both_handles_and_records_its_own_tail() -> None:
    registry, clock = _registry()
    _commit_tail(registry.store, ordinal=1)

    handles = _slot(registry, clock, ordinal=2, pinned=True, record_tail=True)

    assert handles.capture is not None and handles.consume is not None
    consume = registry.redeem(handles.consume, HandleRole.CONSUME)
    capture = registry.redeem(handles.capture, HandleRole.CAPTURE)
    assert (consume.tail_ordinal, capture.record_tail) == (1, True)
    assert (capture.trim_frames, capture.generated_frames) == (39, 175)


def test_a_pinned_last_slot_trims_but_records_nothing() -> None:
    registry, clock = _registry()
    _commit_tail(registry.store, ordinal=1)

    handles = _slot(registry, clock, ordinal=2, pinned=True, record_tail=False)

    assert handles.capture is not None and handles.consume is not None
    assert registry.redeem(handles.capture, HandleRole.CAPTURE).record_tail is False


@pytest.mark.parametrize("reason", ["tail_missing", "tail_expired"])
def test_a_pinned_slot_whose_predecessor_tail_is_not_live_is_refused_at_prepare(
    reason: str,
) -> None:
    registry, clock = _registry()
    if reason == "tail_expired":
        _commit_tail(registry.store, ordinal=1)
        clock.now += 901.0

    with pytest.raises(SequenceContinuationError) as caught:
        _slot(registry, clock, ordinal=2, pinned=True, record_tail=True)

    assert (caught.value.code, caught.value.reason) == ("continuation_tail_unavailable", reason)
    assert registry.stats()["handles"] == 0


def test_a_slot_whose_second_handle_is_refused_issues_no_handle_at_all() -> None:
    sequence = iter(["sch_" + "a" * 22, "!", "!", "!", "!"])
    registry, clock = _registry(tokens=lambda: next(sequence))
    _commit_tail(registry.store, ordinal=1)

    with pytest.raises(SequenceContinuationError) as caught:
        _slot(registry, clock, ordinal=2, pinned=True, record_tail=True)

    assert caught.value.code == "handle_capacity"
    assert registry.stats()["handles"] == 0
    assert _redeem_refusal(registry, "sch_" + "a" * 22, HandleRole.CONSUME) == "handle_released"


def test_a_binding_refused_at_construction_issues_nothing() -> None:
    registry, clock = _registry()
    _commit_tail(registry.store, ordinal=1)

    with pytest.raises(SequenceContinuationError) as caught:
        registry.issue_slot_handles(
            sequence_id="sequence.1",
            ordinal=2,
            attempt_epoch=1,
            predecessor_terminal_fingerprint=FINGERPRINT,
            shown_seconds=14,  # outside the pinned 4..13 range
            width=WIDTH,
            height=HEIGHT,
            pinned=True,
            record_tail=True,
            expires_at=clock.now + TTL,
        )
    assert caught.value.code == "continuation_shown_seconds"
    assert registry.stats()["handles"] == 0


# --- Trim receipts -------------------------------------------------------------------------------


def _trim(
    sequence: str, *, ordinal: int = 2, tail_recorded: bool = True
) -> ContinuationTrimReceipt:
    return ContinuationTrimReceipt(
        sequence_id=sequence,
        ordinal=ordinal,
        attempt_epoch=1,
        route=CONTINUATION_ROUTE,
        shown_seconds=5,
        generated_frames=175,
        trim_frames=39,
        trim_samples=52_000,
        kept_frames=136,
        decoded_samples=233_600,
        observed_hop=800,
        tail_recorded=tail_recorded,
    )


def test_a_recorded_trim_receipt_is_found_again_and_the_newest_wins() -> None:
    registry, _ = _registry()
    first = _trim("sequence.1")

    assert registry.record_trim(first) == first.fingerprint
    assert registry.trim_receipt("sequence.1", 2) is first
    newer = replace(first, tail_recorded=False)
    assert newer.fingerprint != first.fingerprint
    assert registry.record_trim(newer) == newer.fingerprint
    assert registry.trim_receipt("sequence.1", 2) is newer
    assert registry.trim_receipt("sequence.1", 3) is None


def test_only_a_trim_receipt_is_recorded() -> None:
    registry, _ = _registry()
    with pytest.raises(SequenceContinuationError) as caught:
        registry.record_trim({"kept_frames": 1})  # type: ignore[arg-type]
    assert caught.value.code == "trim_receipt"


def test_the_oldest_trim_receipt_goes_first_once_thirty_two_are_kept() -> None:
    registry, _ = _registry()
    for sequence in ("sequence.1", "sequence.2"):
        for ordinal in range(1, 16):
            registry.record_trim(_trim(sequence, ordinal=ordinal))
    registry.record_trim(_trim("sequence.3", ordinal=1))
    registry.record_trim(_trim("sequence.3", ordinal=2))
    assert len(registry._receipts) == 32

    registry.record_trim(_trim("sequence.3", ordinal=3))

    assert len(registry._receipts) == 32
    assert registry.trim_receipt("sequence.1", 1) is None
    assert registry.trim_receipt("sequence.3", 3) is not None
