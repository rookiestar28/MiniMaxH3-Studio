"""Prepare of segment 1 of a plan that continues a video: the video's end is read and pinned."""

from __future__ import annotations

import threading
from collections.abc import Callable
from dataclasses import dataclass, replace

import pytest
from test_m26_04_managed_sequence_service import _fp
from test_opening_video_start import (
    LOCATOR,
    _Claimant,
    _identity,
    _opening,
    _refusal,
    _service,
    _start,
)

from comfyui_h3_context.adapters.comfyui_input_geometry import GeometryPreflightError
from comfyui_h3_context.adapters.managed_sequence_service import (
    ManagedSegmentMaterializationClaimV1,
    ManagedSequenceMutationAuthorityV1,
    ManagedSequenceService,
    OpeningTailError,
    OpeningVideoSourceV1,
    PrepareManagedSequenceChildRequestV1,
)
from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
)
from comfyui_h3_context.adapters.sequence_continuation_store import PrivateContinuationFrameStore
from comfyui_h3_context.core.managed_sequence import CanvasParametersV1
from comfyui_h3_context.core.sequence_continuation import (
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    TAIL_FRAME_CHANNELS,
    HandleRole,
)


@dataclass(frozen=True)
class _Window:
    width: int = 16
    height: int = 8
    channels: int = 2

    @property
    def frames(self) -> bytes:
        return bytes([7]) * (PIN_FRAMES * self.height * self.width * TAIL_FRAME_CHANNELS)

    @property
    def pcm(self) -> bytes:
        return bytes(self.channels * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE)


def _now() -> float:
    """One clock for the service, the handles and the tails: their lifetimes are compared."""

    return 100.0


class _Reader:
    """The excerpt module's stand-in: records what was asked and answers, refuses or interrupts."""

    def __init__(self, window: _Window | None = None) -> None:
        self.window = _Window() if window is None else window
        self.refusal: Exception | None = None
        self.during: Callable[[], None] | None = None
        self.calls: list[tuple[OpeningVideoSourceV1, tuple[int, int] | None]] = []

    def __call__(self, source: OpeningVideoSourceV1, canvas: tuple[int, int] | None) -> _Window:
        self.calls.append((source, canvas))
        if self.during is not None:
            self.during()
        if self.refusal is not None:
            raise self.refusal
        return self.window


def _started(
    reader: _Reader | None,
    *,
    canvas: CanvasParametersV1 | None = None,
    registry: SequenceContinuationRegistry | None = None,
) -> tuple[
    ManagedSequenceService,
    SequenceContinuationRegistry,
    PrepareManagedSequenceChildRequestV1,
    list[str],
]:
    """A started one-segment sequence whose segment 1 continues the video, not yet prepared."""

    registry = SequenceContinuationRegistry(clock=_now) if registry is None else registry
    materialized: list[str] = []

    def materialize(_authority: object, segment_id: str) -> ManagedSegmentMaterializationClaimV1:
        materialized.append(segment_id)
        return ManagedSegmentMaterializationClaimV1(
            context_workspace_handle="ws_" + "c" * 40,
            segment_id=segment_id,
            materialization_receipt_fingerprint=_fp("materialization.1"),
            release=lambda: None,
        )

    service, authorized = _service(
        _opening,
        _Claimant(),
        registry=registry,
        materialize=materialize,
        read_opening_tail=reader,
        canvas=canvas,
    )
    started = _start(service, authorized, OpeningVideoSourceV1(LOCATOR, _identity()))
    request = PrepareManagedSequenceChildRequestV1(
        request_id="prepare.segment.1",
        parent_sequence_id=authorized.parent_sequence_id,
        expected_revision=started.revision,
        authorization_fingerprint=authorized.authorization_fingerprint,
        segment_id="segment.1",
        predecessor_terminal_fingerprint=None,
    )
    return service, registry, request, materialized


def test_prepare_keeps_the_end_of_the_video_as_tail_zero_for_segment_one() -> None:
    reader = _Reader()
    service, registry, request, _materialized = _started(reader)

    service.prepare_child(request)

    assert reader.calls == [(OpeningVideoSourceV1(LOCATOR, _identity()), None)]
    entry = service._entry
    assert entry is not None and entry.held_materialization is not None
    handles = entry.held_materialization.handles
    assert handles is not None and handles.consume is not None
    consume = registry.redeem(handles.consume, HandleRole.CONSUME)
    assert consume.opening and consume.tail_ordinal == 0
    tail = registry.store.read(request.parent_sequence_id, 0)
    assert (tail.width, tail.height, tail.channels) == (16, 8, 2)
    assert tail.frames == reader.window.frames


@pytest.mark.parametrize(
    ("canvas", "size"),
    [
        (None, None),
        (CanvasParametersV1(width=864, height=480), (864, 480)),
        # A ratio becomes pixels on the host: the video keeps its shape and the guide node crops.
        (CanvasParametersV1(aspect_ratio="16:9 (Widescreen)"), None),
    ],
)
def test_the_window_is_read_at_the_canvas_size_when_the_canvas_names_one(
    canvas: CanvasParametersV1 | None, size: tuple[int, int] | None
) -> None:
    reader = _Reader()
    service, _registry, request, _materialized = _started(reader, canvas=canvas)

    service.prepare_child(request)

    assert [asked for _source, asked in reader.calls] == [size]


def test_a_replay_reads_the_video_only_once() -> None:
    reader = _Reader()
    service, _registry, request, materialized = _started(reader)

    first = service.prepare_child(request)
    replayed = service.prepare_child(request)

    assert replayed == replace(first, replayed=True)
    assert (len(reader.calls), materialized) == (1, ["segment.1"])


@pytest.mark.parametrize(
    ("failure", "code"),
    [
        (GeometryPreflightError("input_changed", 409), "sequence_media_changed"),
        (GeometryPreflightError("geometry_capacity", 429), "sequence_media_unavailable"),
        (OpeningTailError("media_tools_unavailable"), "sequence_media_unavailable"),
    ],
)
def test_a_video_that_cannot_be_read_refuses_and_a_later_prepare_still_runs(
    failure: Exception, code: str
) -> None:
    reader = _Reader()
    reader.refusal = failure
    service, registry, request, materialized = _started(reader)
    assert service._entry is not None
    before = service._entry.sequence

    assert _refusal(lambda: service.prepare_child(request)) == code

    # No generation is spent: nothing was materialized, issued or moved.
    assert service._entry.sequence == before
    assert (materialized, registry.stats()["handles"]) == ([], 0)
    reader.refusal = None
    assert service.prepare_child(request).execution is not None


def test_the_video_is_read_outside_the_service_lock() -> None:
    reader = _Reader()
    service, _registry, request, _materialized = _started(reader)
    free: list[bool] = []

    def another_request() -> None:
        acquired = service._lock.acquire(blocking=False)
        free.append(acquired)
        if acquired:
            service._lock.release()

    def probe() -> None:
        thread = threading.Thread(target=another_request)
        thread.start()
        thread.join(timeout=5)

    reader.during = probe
    service.prepare_child(request)

    assert free == [True]


def test_a_sequence_that_moved_while_the_video_was_read_commits_nothing() -> None:
    reader = _Reader()
    service, registry, request, materialized = _started(reader)

    def cancel() -> None:
        service.cancel(
            ManagedSequenceMutationAuthorityV1(
                request_id="cancel.sequence.1",
                parent_sequence_id=request.parent_sequence_id,
                expected_revision=request.expected_revision,
                authorization_fingerprint=request.authorization_fingerprint,
            )
        )

    reader.during = cancel

    _refusal(lambda: service.prepare_child(request))

    assert materialized == []
    assert registry.store.live_status(request.parent_sequence_id, 0) == "tail_missing"


def test_an_earlier_sequences_tail_is_released_before_the_video_tail_is_kept() -> None:
    reader = _Reader()
    # Room for one window only: the commit would fail while the earlier tail is still held.
    registry = SequenceContinuationRegistry(
        store=PrivateContinuationFrameStore(clock=_now, max_process_bytes=500_000), clock=_now
    )
    service, _registry, request, _materialized = _started(reader, registry=registry)
    registry.store.commit(
        sequence_id="managed.earlier",
        ordinal=1,
        frames=reader.window.frames,
        pcm=reader.window.pcm,
        width=reader.window.width,
        height=reader.window.height,
        channels=reader.window.channels,
    )

    service.prepare_child(request)

    assert registry.store.live_status("managed.earlier", 1) == "tail_missing"
    assert registry.store.live_status(request.parent_sequence_id, 0) is None


def test_the_end_of_the_sequence_drops_the_video_tail() -> None:
    service, registry, request, _materialized = _started(_Reader())
    prepared = service.prepare_child(request)

    service.cancel(
        ManagedSequenceMutationAuthorityV1(
            request_id="cancel.sequence.1",
            parent_sequence_id=request.parent_sequence_id,
            expected_revision=prepared.revision,
            authorization_fingerprint=request.authorization_fingerprint,
        )
    )

    assert registry.store.live_status(request.parent_sequence_id, 0) == "tail_missing"


def test_the_opening_join_is_never_observed_as_degraded() -> None:
    service, _registry, _request, _materialized = _started(_Reader())
    assert service._entry is not None

    # No tail exists yet. A later segment would run as its cut here; segment 1 never does.
    assert service._observe_degraded_join(service._entry, "segment.1") is None


def test_a_service_that_cannot_read_video_refuses_instead_of_dropping_the_join() -> None:
    service, _registry, request, materialized = _started(None)

    assert _refusal(lambda: service.prepare_child(request)) == "continuation_unavailable"
    assert materialized == []
