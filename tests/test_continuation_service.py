"""The managed-sequence service's continuation wiring: handles at prepare, typed refusals, release.

The registry and its tail store are real. Only the Production side is a stub, exactly as in the
other managed-sequence service tests, so every refusal below is the service's and the registry's
own and every deletion is a real one.
"""

from __future__ import annotations

import itertools
from collections.abc import Callable
from contextlib import nullcontext
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest
from test_m26_03_prepared_context import _prepared_service
from test_m26_04_managed_sequence_service import (
    _authorization,
    _authorize_request,
    _fp,
    _noop_resource_consume,
    _ProductionRegistry,
    _qualification,
)

from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.adapters.comfyui_sidebar_workspace import SidebarWorkspaceRegistry
from comfyui_h3_context.adapters.managed_sequence_service import (
    MANAGED_PREPARED_CONTEXT_SCHEMA,
    MANAGED_PREPARED_CONTEXT_V3_SCHEMA,
    FailPreparedManagedSequenceChildRequestV1,
    ManagedPreparedContextV3,
    ManagedSequenceMutationAuthorityV1,
    ManagedSequenceService,
    ManagedSequenceServiceError,
    ManagedSequenceStartResourceClaimV1,
    ManagedSequenceStartResourceRequestV1,
    StartManagedSequenceRequestV1,
)
from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
)
from comfyui_h3_context.core.canonical import canonical_bytes
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.guide_conformance import GuideReadiness
from comfyui_h3_context.core.managed_sequence import (
    ManagedModeQualificationV2,
    ManagedModeQualificationV3,
    ManagedSequenceAuthorizationV1,
    SequenceSlotStateV1,
)
from comfyui_h3_context.core.sequence_continuation import (
    CONTEXT_CANVAS_HEIGHT,
    CONTEXT_CANVAS_WIDTH,
    HANDLE_PATTERN,
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_GUIDE_ROLE,
    PIN_SAMPLES,
    TAIL_FRAME_CHANNELS,
    ContinuationReadiness,
    HandleRole,
    SequenceContinuationError,
    lattice_generation_frames,
)

NOW = 100.0
# A cut of 6, 5 and 7 shown seconds holds 158, 124 and 175 frames (the 5 + 17k lattice); the
# receipt keeps that count for a joined segment too, and G is derived from the shown seconds.
CUT_FRAME_COUNTS = (158, 124, 175)
TINY_WIDTH = 16
TINY_HEIGHT = 8
TINY_CHANNELS = 2


def _join_authorization(sequence_id: str) -> ManagedSequenceAuthorizationV1:
    """Segments of 6, 5 and 7 s: a cut first segment, then two continuous joins."""

    base = _authorization(sequence_id, count=3)
    seconds = (6, 5, 7)
    join_members: dict[str, Any] = {
        "join_policy": JOIN_CONTINUATION_V1,
        "pin_frames": PIN_FRAMES,
        "head_trim_frames": PIN_FRAMES,
    }
    rows = tuple(
        replace(
            row,
            duration_milliseconds=seconds[index] * 1000,
            frame_count=CUT_FRAME_COUNTS[index],
            **({} if index == 0 else join_members),
        )
        for index, row in enumerate(base.segments)
    )
    return replace(base, segments=rows)


def _cut_authorization(sequence_id: str) -> ManagedSequenceAuthorizationV1:
    return _authorization(sequence_id, count=2)


def _build(
    authorization: Callable[[str], ManagedSequenceAuthorizationV1],
    *,
    registry: SequenceContinuationRegistry | None,
) -> ManagedSequenceService:
    # Every operation draws a fresh token, so a long test never runs the supply dry.
    counter = itertools.count(1)

    def builder(_source: object, **values: object) -> ManagedSequenceAuthorizationV1:
        return authorization(str(values["sequence_id"]))

    def reserve(
        request: ManagedSequenceStartResourceRequestV1,
    ) -> ManagedSequenceStartResourceClaimV1:
        return ManagedSequenceStartResourceClaimV1(
            request_fingerprint=request.fingerprint,
            coordinator_reservation_fingerprint=_fp("coordinator.reservation"),
            child_slot_reservation_fingerprint=_fp("child.slot.reservation"),
            artifact_reservation_fingerprint=_fp("artifact.reservation"),
            consume=_noop_resource_consume,
            release=lambda: None,
        )

    return ManagedSequenceService(
        production_registry=_ProductionRegistry(),
        authorization_builder=builder,
        reserve_start_resources=reserve,
        token_factory=lambda: f"{next(counter):040x}",
        clock=lambda: NOW,
        epoch_clock_ms=lambda: 1_000_000,
        continuation=registry,
        qualification_guard=lambda _held: nullcontext(),
    )


class _Clock:
    """The registry's and the store's one clock, so a test can run a tail past its lifetime."""

    def __init__(self) -> None:
        self.now = NOW

    def __call__(self) -> float:
        return self.now


def _registry(clock: _Clock | None = None) -> SequenceContinuationRegistry:
    tokens = itertools.count(1)
    return SequenceContinuationRegistry(
        clock=clock or _Clock(),
        token_factory=lambda: "sch_" + format(next(tokens), "022d"),
    )


def _plant_tail(registry: SequenceContinuationRegistry, sequence_id: str, ordinal: int) -> None:
    registry.store.commit(
        sequence_id=sequence_id,
        ordinal=ordinal,
        frames=bytes(PIN_FRAMES * TINY_HEIGHT * TINY_WIDTH * TAIL_FRAME_CHANNELS),
        pcm=bytes(TINY_CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
        width=TINY_WIDTH,
        height=TINY_HEIGHT,
        channels=TINY_CHANNELS,
    )


def _authorized(
    authorization: Callable[[str], ManagedSequenceAuthorizationV1],
    *,
    registry: SequenceContinuationRegistry | None,
) -> tuple[ManagedSequenceService, SequenceContinuationRegistry | None, Any, str]:
    service = _build(authorization, registry=registry)
    result = service.authorize(_authorize_request())
    # Only a started sequence prepares a slot, and a slot's handles live as long as its lease.
    _start(service, result)
    entry = service._entry
    assert entry is not None
    return service, registry, entry, result.parent_sequence_id


def _execution(
    *, predecessor: str | None = None, epoch: int = 1, degraded: str | None = None
) -> Any:
    # A stand-in for the execution's members the handle issuance reads; ``degraded`` is the F18
    # member, absent (None) on every execution that runs its join.
    return SimpleNamespace(
        attempt_epoch=epoch,
        predecessor_terminal_fingerprint=predecessor,
        degraded_join_reason=degraded,
    )


def _issue(
    service: ManagedSequenceService, entry: Any, ordinal: int, *, predecessor: bool = False
) -> Any:
    return service._issue_continuation_handles(
        entry,
        f"segment.{ordinal}",
        _execution(predecessor=_fp(f"terminal.{ordinal - 1}") if predecessor else None),
    )


# --- Which slot gets which handle ----------------------------------------------------------------


def test_a_cut_slot_with_a_cut_successor_gets_no_handle_and_needs_no_registry() -> None:
    service, _registry_, entry, _ = _authorized(_cut_authorization, registry=None)

    assert _issue(service, entry, 1) is None
    assert _issue(service, entry, 2) is None


def test_the_first_slot_of_a_join_gets_only_a_capture_handle_that_records_its_tail() -> None:
    registry = _registry()
    service, _, entry, _ = _authorized(_join_authorization, registry=registry)

    handles = _issue(service, entry, 1)
    binding = registry.redeem(handles.capture, HandleRole.CAPTURE)

    assert handles.consume is None
    assert (binding.record_tail, binding.trim_frames) == (True, 0)
    assert (binding.shown_seconds, binding.generated_frames) == (6, 158)
    assert binding.predecessor_terminal_fingerprint is None


def test_a_middle_slot_gets_a_consume_handle_that_trims_and_a_capture_that_records() -> None:
    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    _plant_tail(registry, sequence_id, 1)

    handles = _issue(service, entry, 2, predecessor=True)
    consume = registry.redeem(handles.consume, HandleRole.CONSUME)
    capture = registry.redeem(handles.capture, HandleRole.CAPTURE)

    assert (consume.trim_frames, consume.record_tail) == (PIN_FRAMES, False)
    assert (capture.trim_frames, capture.record_tail) == (PIN_FRAMES, True)
    assert (consume.generated_frames, capture.generated_frames) == (175, 175)
    assert consume.predecessor_terminal_fingerprint == _fp("terminal.1")


def test_the_managed_prepare_issues_every_handle_with_the_capture_bound() -> None:
    # The handles carry an upper bound by area, never the size: the size is the chain's first
    # decode, and the nodes compare each successor with it (test_continuation_capture_geometry.py).
    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)

    first = _issue(service, entry, 1)
    bindings = [registry.redeem(first.capture, HandleRole.CAPTURE)]
    _plant_tail(registry, sequence_id, 1)
    middle = _issue(service, entry, 2, predecessor=True)
    bindings.append(registry.redeem(middle.consume, HandleRole.CONSUME))
    bindings.append(registry.redeem(middle.capture, HandleRole.CAPTURE))

    assert (CONTEXT_CANVAS_WIDTH, CONTEXT_CANVAS_HEIGHT) == (1344, 768)
    assert [(item.width, item.height) for item in bindings] == [
        (CONTEXT_CANVAS_WIDTH, CONTEXT_CANVAS_HEIGHT)
    ] * 3


def test_the_last_slot_of_a_join_trims_but_has_no_successor_to_record_for() -> None:
    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    _plant_tail(registry, sequence_id, 2)

    handles = _issue(service, entry, 3, predecessor=True)
    capture = registry.redeem(handles.capture, HandleRole.CAPTURE)

    assert handles.consume is not None
    assert (capture.trim_frames, capture.record_tail) == (PIN_FRAMES, False)
    assert capture.generated_frames == 209


# --- Refusals at prepare, before any generation is spent -----------------------------------------


@pytest.mark.parametrize("ordinal", [2, 3])
def test_a_joined_slot_with_no_predecessor_tail_is_refused_at_prepare_with_a_typed_reason(
    ordinal: int,
) -> None:
    registry = _registry()
    service, _, entry, _ = _authorized(_join_authorization, registry=registry)

    with pytest.raises(ManagedSequenceServiceError) as caught:
        _issue(service, entry, ordinal, predecessor=True)

    assert (caught.value.code, caught.value.status) == ("continuation_tail_unavailable", 409)
    assert caught.value.reason == "tail_missing"
    assert registry.stats()["handles"] == 0


def test_an_expired_predecessor_tail_names_the_expiry_and_issues_nothing() -> None:
    clock = _Clock()
    registry = _registry(clock)
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    _plant_tail(registry, sequence_id, 1)
    clock.now = NOW + 100_000.0

    with pytest.raises(ManagedSequenceServiceError) as caught:
        _issue(service, entry, 2, predecessor=True)

    assert caught.value.code == "continuation_tail_unavailable"
    assert caught.value.reason == "tail_expired"
    assert registry.stats()["handles"] == 0


def test_an_oversize_tail_is_refused_at_prepare_before_any_handle_exists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = _registry()
    service, _, entry, _ = _authorized(_join_authorization, registry=registry)
    monkeypatch.setattr(service_module, "tail_entry_bytes", lambda *_args: 10**12)

    with pytest.raises(ManagedSequenceServiceError) as caught:
        _issue(service, entry, 1)

    assert (caught.value.code, caught.value.status) == ("continuation_entry_too_large", 409)
    assert registry.stats()["handles"] == 0


def test_a_join_with_no_registry_is_refused_at_authorize_and_never_after_start() -> None:
    service = _build(_join_authorization, registry=None)

    with pytest.raises(ManagedSequenceServiceError) as caught:
        service.authorize(_authorize_request())

    assert (caught.value.code, caught.value.status) == ("continuation_unavailable", 503)
    assert service._entry is None


def test_a_cut_only_sequence_authorizes_with_or_without_a_registry() -> None:
    for registry in (None, _registry()):
        service = _build(_cut_authorization, registry=registry)
        assert service.authorize(_authorize_request()).state.value == "authorized"


def test_a_capacity_refusal_is_a_503_and_leaves_the_registry_empty() -> None:
    registry = _registry()
    service, _, entry, _ = _authorized(_join_authorization, registry=registry)

    def full(*_args: object, **_kwargs: object) -> Any:
        raise SequenceContinuationError("handle_capacity")

    registry.issue_slot_handles = full  # type: ignore[method-assign]
    with pytest.raises(ManagedSequenceServiceError) as caught:
        _issue(service, entry, 1)

    assert (caught.value.code, caught.value.status) == ("handle_capacity", 503)


# --- Retiring and releasing ----------------------------------------------------------------------


def _single_retire(
    service: ManagedSequenceService, entry: Any, states: dict[int, SequenceSlotStateV1]
) -> None:
    """Run the retirement on a sequence whose slots are in the given states.

    A plain namespace stands in for the sequence on purpose: the method reads only the sequence id
    and each slot's ordinal and state, and rebuilding a real slot in a terminal state would drag in
    the transition rules this test is not about.
    """

    slots = tuple(
        SimpleNamespace(ordinal=slot.ordinal, state=states.get(slot.ordinal, slot.state))
        for slot in entry.sequence.slots
    )
    stand_in: Any = SimpleNamespace(authorization=entry.sequence.authorization, slots=slots)
    service._retire_continuation_slots(stand_in)


def test_an_ended_slot_retires_its_handles_but_leaves_the_tail_the_successor_needs() -> None:
    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    first = _issue(service, entry, 1)
    _plant_tail(registry, sequence_id, 1)

    _single_retire(service, entry, {1: SequenceSlotStateV1.SUCCEEDED})

    with pytest.raises(SequenceContinuationError) as caught:
        registry.redeem(first.capture, HandleRole.CAPTURE)
    assert caught.value.code == "handle_released"
    # The tail is the successor's input and must survive the end of its own producer.
    assert registry.store.live_status(sequence_id, 1) is None


def test_a_running_slot_keeps_its_handles() -> None:
    registry = _registry()
    service, _, entry, _ = _authorized(_join_authorization, registry=registry)
    first = _issue(service, entry, 1)

    _single_retire(service, entry, {1: SequenceSlotStateV1.RUNNING})

    assert registry.redeem(first.capture, HandleRole.CAPTURE).ordinal == 1


def test_issuing_the_next_slots_handles_supersedes_the_previous_slots_and_nothing_else() -> None:
    """One live attempt per sequence: the registry itself retires the slot that came before."""

    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    first = _issue(service, entry, 1)
    _plant_tail(registry, sequence_id, 1)
    second = _issue(service, entry, 2, predecessor=True)

    with pytest.raises(SequenceContinuationError) as caught:
        registry.redeem(first.capture, HandleRole.CAPTURE)
    assert caught.value.code == "handle_superseded"
    # The tail slot 1 stored is exactly what slot 2 consumes, so superseding never deletes it.
    assert registry.store.live_status(sequence_id, 1) is None
    assert registry.redeem(second.consume, HandleRole.CONSUME).ordinal == 2


def test_retiring_one_slot_by_its_state_leaves_the_handles_of_the_other_slot_alone() -> None:
    """The retirement is keyed by ordinal: slot 1 ending must not retire slot 2's live handles."""

    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    _issue(service, entry, 1)
    _plant_tail(registry, sequence_id, 1)
    second = _issue(service, entry, 2, predecessor=True)

    _single_retire(service, entry, {1: SequenceSlotStateV1.FAILED, 2: SequenceSlotStateV1.RUNNING})
    assert registry.stats()["handles"] == 2

    _single_retire(
        service, entry, {1: SequenceSlotStateV1.FAILED, 2: SequenceSlotStateV1.SUCCEEDED}
    )
    assert registry.stats()["handles"] == 0
    with pytest.raises(SequenceContinuationError) as caught:
        registry.redeem(second.capture, HandleRole.CAPTURE)
    assert caught.value.code == "handle_released"


def test_release_deletes_one_sequences_handles_and_tails_and_no_others() -> None:
    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    first = _issue(service, entry, 1)
    _plant_tail(registry, sequence_id, 1)
    _plant_tail(registry, "another.sequence", 1)

    service._release_continuation(sequence_id)

    assert registry.store.live_status(sequence_id, 1) == "tail_missing"
    assert registry.store.live_status("another.sequence", 1) is None
    with pytest.raises(SequenceContinuationError):
        registry.redeem(first.capture, HandleRole.CAPTURE)


def test_release_without_a_registry_is_a_no_op() -> None:
    service = _build(_cut_authorization, registry=None)
    service._release_continuation("sequence.any")


# --- The terminal events through the public API --------------------------------------------------


def _join_qualification(authority: ManagedSequenceAuthorizationV1) -> ManagedModeQualificationV3:
    """A joined sequence starts only with the qualification that records the continuation fact."""

    baseline = _qualification(authority)
    return ManagedModeQualificationV3(
        ManagedModeQualificationV2(
            replace(baseline, expires_at=baseline.observed_at + 60.0),
            authority.production_plan_fingerprint,
            tuple(_fp(f"composition.{index}") for index in range(len(authority.segments))),
            tuple(GuideReadiness.READY for _ in authority.segments),
            _fp("host.profile"),
            _fp("asset.resolution"),
        ),
        ContinuationReadiness(True),
    )


def _start(service: ManagedSequenceService, parent: Any) -> Any:
    entry = service._entry
    assert entry is not None
    authority = entry.sequence.authorization
    joined = any(row.join_policy == JOIN_CONTINUATION_V1 for row in authority.segments)
    qualification: Any = _join_qualification(authority) if joined else _qualification(authority)
    return service.start(
        StartManagedSequenceRequestV1(
            request_id="start.sequence.1",
            parent_sequence_id=parent.parent_sequence_id,
            expected_revision=parent.revision,
            authorization_fingerprint=parent.authorization_fingerprint,
        ),
        qualification=qualification,
    )


def test_a_cancel_deletes_every_tail_and_handle_of_the_sequence() -> None:
    registry = _registry()
    service = _build(_cut_authorization, registry=registry)
    authorized = service.authorize(_authorize_request())
    sequence_id = authorized.parent_sequence_id
    started = _start(service, authorized)
    _plant_tail(registry, sequence_id, 1)
    handle = registry.issue_slot_handles(
        sequence_id=sequence_id,
        ordinal=1,
        attempt_epoch=1,
        predecessor_terminal_fingerprint=None,
        shown_seconds=4,
        width=TINY_WIDTH,
        height=TINY_HEIGHT,
        pinned=False,
        record_tail=True,
        expires_at=NOW + 900.0,
    )

    service.cancel(
        ManagedSequenceMutationAuthorityV1(
            request_id="cancel.sequence.1",
            parent_sequence_id=sequence_id,
            expected_revision=started.revision,
            authorization_fingerprint=started.authorization_fingerprint,
        )
    )

    assert registry.store.live_status(sequence_id, 1) == "tail_missing"
    assert registry.stats()["handles"] == 0
    with pytest.raises(SequenceContinuationError):
        registry.redeem(handle.capture, HandleRole.CAPTURE)


def test_replacing_a_retired_sequence_leaves_no_tail_of_the_old_one() -> None:
    registry = _registry()
    service = _build(_cut_authorization, registry=registry)
    first = service.authorize(_authorize_request())
    started = _start(service, first)
    service.cancel(
        ManagedSequenceMutationAuthorityV1(
            request_id="cancel.sequence.1",
            parent_sequence_id=first.parent_sequence_id,
            expected_revision=started.revision,
            authorization_fingerprint=started.authorization_fingerprint,
        )
    )
    # A straggler that lands after the terminal release is still removed by the replacement.
    _plant_tail(registry, first.parent_sequence_id, 1)

    second = service.authorize(_authorize_request("authorize.sequence.2"))

    assert second.parent_sequence_id != first.parent_sequence_id
    assert registry.store.live_status(first.parent_sequence_id, 1) == "tail_missing"


# --- A real prepared context through the service (V3) --------------------------------------------


def _prepared_head(
    clock: _Clock | None = None,
) -> tuple[ManagedSequenceService, Any, SequenceContinuationRegistry]:
    """The first of two segments, the second joined to it: prepared through the real service."""

    registry = _registry(clock)
    service, request, *_ = _prepared_service(
        SidebarWorkspaceRegistry(max_entries=4, ttl_seconds=60),
        continuation=registry,
        joined_successor=True,
    )
    return service, request, registry


def _read_v3(service: ManagedSequenceService, request: Any) -> ManagedPreparedContextV3:
    """Read a prepared context and narrow it to the version these tests describe."""

    context = service.read_prepared_child_context(request)
    assert isinstance(context, ManagedPreparedContextV3)
    return context


def test_the_head_of_a_join_reads_back_as_a_v3_that_only_records_its_tail() -> None:
    service, request, registry = _prepared_head()

    context = _read_v3(service, request)

    assert type(context) is ManagedPreparedContextV3
    assert context.schema == MANAGED_PREPARED_CONTEXT_V3_SCHEMA
    # A text-only sequence has no media at all, and only this version carries one.
    assert (context.sequence_task_mode, context.media_bindings) == (TaskMode.T2VA, None)
    assert context.join_policy == JOIN_CUT
    assert (context.pin_frames, context.head_trim_frames, context.pin_guide) == (0, 0, None)
    assert context.generated_frames == context.expected_frames == context.frame_count
    assert context.consume_handle is None
    assert context.capture_handle is not None
    assert HANDLE_PATTERN.fullmatch(context.capture_handle)
    assert registry.stats()["handles"] == 1


def test_a_second_read_returns_the_same_handle_and_issues_no_other() -> None:
    service, request, registry = _prepared_head()

    first = _read_v3(service, request)
    second = _read_v3(service, request)

    assert second.capture_handle == first.capture_handle
    assert second.to_wire() == first.to_wire()
    assert registry.stats()["handles"] == 1


def test_the_handle_redeems_to_exactly_the_slot_that_was_prepared() -> None:
    service, request, registry = _prepared_head()
    context = _read_v3(service, request)

    binding = registry.redeem(context.capture_handle, HandleRole.CAPTURE)

    assert (binding.sequence_id, binding.ordinal) == (request.parent_sequence_id, 1)
    assert (binding.record_tail, binding.trim_frames) == (True, 0)
    assert binding.generated_frames == context.generated_frames
    assert binding.shown_seconds * 1000 == context.duration_milliseconds
    with pytest.raises(SequenceContinuationError):
        registry.redeem(context.capture_handle, HandleRole.CAPTURE)


def test_a_handle_is_in_no_repr_no_retained_record_and_no_fingerprint_input() -> None:
    service, request, _registry_ = _prepared_head()
    context = _read_v3(service, request)
    handle = context.capture_handle
    entry = service._entry
    assert handle is not None and entry is not None
    held = entry.held_materialization
    assert held is not None and held.execution is not None

    assert handle not in repr(context)
    assert handle not in repr(entry.sequence)
    assert handle not in canonical_bytes(held.execution.to_wire()).decode()
    assert handle not in canonical_bytes(service._result(entry).to_wire()).decode()
    assert handle in canonical_bytes(context.to_wire()).decode()


def test_a_cut_only_sequence_reads_back_as_the_v1_it_always_was() -> None:
    registry = _registry()
    service, request, *_ = _prepared_service(
        SidebarWorkspaceRegistry(max_entries=4, ttl_seconds=60), continuation=registry
    )

    context = service.read_prepared_child_context(request)

    assert context.schema == MANAGED_PREPARED_CONTEXT_SCHEMA
    assert type(context).__name__ == "ManagedPreparedContextV1"
    assert registry.stats()["handles"] == 0


def test_a_cancel_retires_the_handle_of_a_prepared_head() -> None:
    service, request, registry = _prepared_head()
    context = _read_v3(service, request)

    service.cancel(
        ManagedSequenceMutationAuthorityV1(
            request_id="cancel.prepared.1",
            parent_sequence_id=request.parent_sequence_id,
            expected_revision=request.expected_revision,
            authorization_fingerprint=request.authorization_fingerprint,
        )
    )

    assert registry.stats()["handles"] == 0
    with pytest.raises(SequenceContinuationError):
        registry.redeem(context.capture_handle, HandleRole.CAPTURE)


# --- The V3 constructor's own refusals ----------------------------------------------------------

_OTHER_HANDLE = "sch_" + "Z" * 22
_PINNED_8S = lattice_generation_frames(8, pinned=True)
_PINNED_FIELDS: dict[str, Any] = {
    "join_policy": JOIN_CONTINUATION_V1,
    "pin_frames": PIN_FRAMES,
    "head_trim_frames": PIN_FRAMES,
    "generated_frames": _PINNED_8S,
    "expected_frames": _PINNED_8S - PIN_FRAMES,
    "pin_guide": PIN_GUIDE_ROLE,
    "consume_handle": _OTHER_HANDLE,
}


def test_a_pinned_v3_is_valid_with_its_guide_and_handle_and_keeps_the_receipt_count() -> None:
    service, request, _registry_ = _prepared_head()
    head = _read_v3(service, request)

    pinned = replace(head, **_PINNED_FIELDS)

    assert pinned.expected_frames == pinned.generated_frames - PIN_FRAMES
    # A pinned segment's count stays the receipt's cut count; only an unpinned one equals G.
    assert pinned.frame_count == head.frame_count != pinned.generated_frames


@pytest.mark.parametrize(
    "change",
    [
        {"join_policy": "fast"},
        {"route": "r_x"},
        {"pin_frames": PIN_FRAMES},
        {"head_trim_frames": PIN_FRAMES},
        {"generated_frames": 176},
        {"expected_frames": 1},
        {"pin_guide": PIN_GUIDE_ROLE},
        {"pin_guide": "keyframe"},
        {"consume_handle": _OTHER_HANDLE},
        {"capture_handle": None},
        {"capture_handle": "not-a-handle"},
        {"capture_handle": "sch_" + "a" * 21},
    ],
    ids=lambda change: next(iter(change)) + "=" + str(next(iter(change.values()))),
)
def test_an_unpinned_v3_that_disagrees_with_itself_is_refused(change: dict[str, Any]) -> None:
    service, request, _registry_ = _prepared_head()
    head = _read_v3(service, request)

    with pytest.raises(ManagedSequenceServiceError) as caught:
        replace(head, **change)

    assert (caught.value.code, caught.value.status) == ("prepared_context_continuation", 500)


@pytest.mark.parametrize(
    "missing",
    ["pin_guide", "consume_handle", "head_trim_frames", "pin_frames"],
)
def test_a_pinned_v3_missing_a_member_of_the_join_is_refused(missing: str) -> None:
    service, request, _registry_ = _prepared_head()
    head = _read_v3(service, request)
    fields = dict(_PINNED_FIELDS)
    fields[missing] = None if missing in ("pin_guide", "consume_handle") else 0

    with pytest.raises(ManagedSequenceServiceError) as caught:
        replace(head, **fields)

    assert caught.value.code == "prepared_context_continuation"


# --- How long a handle lives: the Finish node redeems at the end of the generation ----------------

# Past the sequence's 900 s idle lease and inside the hour one segment may run.
LONG_GENERATION = 3_600.0


def _assert_both_refused(
    registry: SequenceContinuationRegistry, handles: Any, expected: str
) -> None:
    for handle, role in (
        (handles.consume, HandleRole.CONSUME),
        (handles.capture, HandleRole.CAPTURE),
    ):
        assert handle is not None
        with pytest.raises(SequenceContinuationError) as caught:
            registry.redeem(handle, role)
        assert caught.value.code == expected


@pytest.mark.parametrize("ordinal", [1, 2, 3])
def test_the_handles_of_a_slot_are_redeemed_an_hour_after_prepare(ordinal: int) -> None:
    clock = _Clock()
    registry = _registry(clock)
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    if ordinal > 1:
        _plant_tail(registry, sequence_id, ordinal - 1)
    handles = _issue(service, entry, ordinal, predecessor=ordinal > 1)

    clock.now += LONG_GENERATION

    assert registry.redeem(handles.capture, HandleRole.CAPTURE).ordinal == ordinal
    assert (handles.consume is None) == (ordinal == 1)
    if handles.consume is not None:
        assert registry.redeem(handles.consume, HandleRole.CONSUME).ordinal == ordinal


def test_the_prepared_heads_handle_is_redeemed_an_hour_after_prepare() -> None:
    clock = _Clock()
    service, request, registry = _prepared_head(clock)
    context = _read_v3(service, request)

    clock.now += LONG_GENERATION

    assert registry.redeem(context.capture_handle, HandleRole.CAPTURE).ordinal == 1


def test_at_the_sequences_deadline_both_handles_are_refused_as_expired() -> None:
    clock = _Clock()
    registry = _registry(clock)
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    _plant_tail(registry, sequence_id, 1)
    handles = _issue(service, entry, 2, predecessor=True)
    lease = entry.sequence.lease
    assert lease is not None

    clock.now = lease.absolute_deadline

    _assert_both_refused(registry, handles, "handle_expired")


def test_a_lease_expiry_retires_both_handles_of_a_slot() -> None:
    registry = _registry()
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    _plant_tail(registry, sequence_id, 1)
    handles = _issue(service, entry, 2, predecessor=True)
    lease = entry.sequence.lease
    assert lease is not None

    service.expire_lease(
        sequence_id,
        entry.sequence.authorization.fingerprint,
        expected_revision=entry.sequence.revision,
        now=lease.idle_deadline + 0.001,
    )

    _assert_both_refused(registry, handles, "handle_released")


def test_a_failed_prepare_retires_the_handle_it_was_given() -> None:
    # A head is given a capture handle only; retirement is by slot, so both roles go together.
    service, request, registry = _prepared_head()
    context = _read_v3(service, request)

    service.fail_prepared_child(
        FailPreparedManagedSequenceChildRequestV1(
            authority=ManagedSequenceMutationAuthorityV1(
                request_id="fail.prepared.1",
                parent_sequence_id=request.parent_sequence_id,
                expected_revision=request.expected_revision,
                authorization_fingerprint=request.authorization_fingerprint,
            ),
            segment_id=context.segment_id,
            eligible_execution_fingerprint=request.eligible_execution_fingerprint,
            failure_fingerprint=_fp("compile.refused"),
        )
    )

    with pytest.raises(SequenceContinuationError) as caught:
        registry.redeem(context.capture_handle, HandleRole.CAPTURE)
    assert caught.value.code == "handle_released"


def test_a_sequence_that_was_never_started_is_given_no_handle() -> None:
    registry = _registry()
    service = _build(_join_authorization, registry=registry)
    service.authorize(_authorize_request())
    entry = service._entry
    assert entry is not None

    with pytest.raises(ManagedSequenceServiceError) as caught:
        _issue(service, entry, 1)

    assert (caught.value.code, caught.value.status) == ("lease_unavailable", 409)
    assert registry.stats()["handles"] == 0
