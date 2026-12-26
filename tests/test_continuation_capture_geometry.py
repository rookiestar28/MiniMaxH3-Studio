"""The capture geometry of a continuous join, from the managed prepare through the real nodes.

The handles carry only an upper bound by area. A chain's size is its first Finish's decode, which
the store records with the tail; every pinned successor must decode at exactly that recorded size,
or its Finish refuses ``continuation_geometry`` before anything is trimmed or committed. The served
template of the supplied host renders 864 x 480, so that is the chain the product really runs.

Each decode is a broadcast view (frame ``i`` holds ``i``), so a full-size chain costs only the
stored tail windows, never a copy of every frame.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

torch = pytest.importorskip("torch")

import test_selection_during_managed_sequence as selection  # noqa: E402
from test_continuation_service import (  # noqa: E402
    LONG_GENERATION,
    _authorized,
    _Clock,
    _issue,
    _join_authorization,
    _registry,
)
from test_m23_15_sequence_coordinator import _observation  # noqa: E402

from comfyui_h3_context import sequence_continuation_nodes as nodes  # noqa: E402
from comfyui_h3_context.adapters.managed_sequence_service import (  # noqa: E402
    ReadManagedPreparedContextRequestV1,
)
from comfyui_h3_context.adapters.sequence_continuation_registry import (  # noqa: E402
    SequenceContinuationRegistry,
)
from comfyui_h3_context.adapters.sequence_continuation_store import (  # noqa: E402
    PrivateContinuationFrameStore,
)
from comfyui_h3_context.core.sequence_continuation import (  # noqa: E402
    PIN_FRAMES,
    SAMPLE_RATE,
    TAIL_FRAME_CHANNELS,
    ContinuationShape,
    SequenceContinuationError,
)

HOP = 800
CHANNELS = 2
#: The size the supplied host's template renders (``ResolutionSelector`` 16:9 at 0.4 MP).
SERVED = (864, 480)
#: The capture bound itself, width x height.
BOUND = (1344, 768)


def _decode(seconds: int, *, pinned: bool, size: tuple[int, int]) -> tuple[Any, dict[str, Any]]:
    """A value-encoded decode of the real length at ``size`` (width, height), as a view."""

    width, height = size
    shape = ContinuationShape.for_segment(seconds, pinned=pinned)
    count = shape.generated_frames
    images = (
        (torch.arange(count) % 256)
        .float()
        .div(255.0)
        .view(count, 1, 1, 1)
        .expand(count, height, width, TAIL_FRAME_CHANNELS)
    )
    samples = shape.decoded_steps * HOP
    waveform = torch.zeros(1, CHANNELS, samples, dtype=torch.float32)
    return images, {"waveform": waveform, "sample_rate": SAMPLE_RATE}


def _joined(clock: _Clock | None = None) -> tuple[Any, Any, SequenceContinuationRegistry, str]:
    registry = _registry(clock)
    service, _, entry, sequence_id = _authorized(_join_authorization, registry=registry)
    return service, entry, registry, sequence_id


def _refusal(call: Any) -> str:
    with pytest.raises(SequenceContinuationError) as caught:
        call()
    return caught.value.code


def test_a_chain_at_the_served_templates_864_by_480_runs_from_prepare_to_the_last_finish() -> None:
    service, entry, registry, sequence_id = _joined()

    # Segment 1, 6 s: its decode sets the chain's size, and the tail keeps it.
    first = _issue(service, entry, 1)
    out_one = nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False, size=SERVED))
    assert tuple(out_one[0].shape) == (158, 480, 864, TAIL_FRAME_CHANNELS)
    assert registry.store.geometry(sequence_id, 1) == SERVED

    # Segment 2, 5 s: the Tail pins the recorded tail, and its Finish matches that size.
    second = _issue(service, entry, 2, predecessor=True)
    pin, _ = nodes.tail_segment(registry, second.consume)
    assert tuple(pin.shape) == (PIN_FRAMES, 480, 864, TAIL_FRAME_CHANNELS)
    out_two = nodes.finish_segment(registry, second.capture, *_decode(5, pinned=True, size=SERVED))
    assert tuple(out_two[0].shape) == (175 - PIN_FRAMES, 480, 864, TAIL_FRAME_CHANNELS)
    assert registry.store.geometry(sequence_id, 2) == SERVED
    assert registry.store.live_status(sequence_id, 1) == "tail_missing"

    # Segment 3, 7 s, the last: it trims against segment 2's recorded size and records nothing.
    third = _issue(service, entry, 3, predecessor=True)
    nodes.tail_segment(registry, third.consume)
    out_three = nodes.finish_segment(registry, third.capture, *_decode(7, pinned=True, size=SERVED))
    assert tuple(out_three[0].shape) == (209 - PIN_FRAMES, 480, 864, TAIL_FRAME_CHANNELS)
    assert registry.trim_receipt(sequence_id, 3) is not None


@pytest.mark.parametrize("successor", [(480, 864), (832, 480), BOUND])
def test_a_successor_at_another_size_than_its_predecessor_is_refused_and_nothing_is_kept(
    successor: tuple[int, int],
) -> None:
    service, entry, registry, sequence_id = _joined()
    first = _issue(service, entry, 1)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False, size=SERVED))
    second = _issue(service, entry, 2, predecessor=True)
    nodes.tail_segment(registry, second.consume)

    code = _refusal(
        lambda: nodes.finish_segment(
            registry, second.capture, *_decode(5, pinned=True, size=successor)
        )
    )

    # X-10 holds: a size change never joins. Nothing of segment 2 is kept, and segment 1's tail
    # stays for the retry with new handles.
    assert code == "continuation_geometry"
    assert registry.trim_receipt(sequence_id, 2) is None
    assert registry.store.live_status(sequence_id, 2) == "tail_missing"
    assert registry.store.geometry(sequence_id, 1) == SERVED


@pytest.mark.parametrize("first_size", [(1344, 769), (1345, 768), (8_193, 1)])
def test_a_first_decode_above_the_capture_bound_is_refused_and_records_nothing(
    first_size: tuple[int, int],
) -> None:
    service, entry, registry, sequence_id = _joined()
    first = _issue(service, entry, 1)

    code = _refusal(
        lambda: nodes.finish_segment(
            registry, first.capture, *_decode(6, pinned=False, size=first_size)
        )
    )

    assert code == "continuation_geometry"
    assert registry.trim_receipt(sequence_id, 1) is None
    assert registry.store.live_status(sequence_id, 1) == "tail_missing"


def test_an_exact_1344_by_768_chain_still_passes() -> None:
    service, entry, registry, sequence_id = _joined()
    first = _issue(service, entry, 1)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False, size=BOUND))
    second = _issue(service, entry, 2, predecessor=True)
    pin, _ = nodes.tail_segment(registry, second.consume)
    assert tuple(pin.shape) == (PIN_FRAMES, 768, 1344, TAIL_FRAME_CHANNELS)
    nodes.finish_segment(registry, second.capture, *_decode(5, pinned=True, size=BOUND))
    assert registry.store.geometry(sequence_id, 2) == BOUND


def test_a_portrait_first_decode_within_the_area_is_accepted_and_recorded() -> None:
    service, entry, registry, sequence_id = _joined()
    first = _issue(service, entry, 1)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False, size=(768, 1344)))
    assert registry.store.geometry(sequence_id, 1) == (768, 1344)


# --- A whole film on a slow machine ---------------------------------------------------------------


def test_a_whole_film_on_a_slow_machine_finishes_every_joined_segment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each segment generates for the whole hour allowed, so its Finish comes that much later."""

    monkeypatch.setattr(
        "comfyui_h3_context.adapters.comfyui_media_preview.ensure_media_preview_route_registered",
        lambda: False,
    )
    timeout_ms = int(LONG_GENERATION * 1000)
    monkeypatch.setattr(
        selection, "_observation", lambda: {**_observation(), "timeout_ms": timeout_ms}
    )
    # Start only after the clocks below are in place: starting opens the artifact store, which keeps
    # the coordinator's clock of that moment for good.
    run = selection._ManagedRun(tmp_path, start=False)
    clock = run.clock
    started = clock.now
    # One clock for every owner, and the product's life for a stored tail (the harness shortens it).
    # setattr refuses a name that no longer exists, so a rename cannot leave a clock standing still.
    monkeypatch.setattr(run.coordinator, "_clock", clock)
    monkeypatch.setattr(run.coordinator, "_clock_ms", lambda: round(clock.now * 1000))
    monkeypatch.setattr(
        run.service, "_epoch_clock_ms", lambda: 1_000_000 + round((clock.now - started) * 1000)
    )
    monkeypatch.setattr(run.continuation, "store", PrivateContinuationFrameStore(clock=clock))
    # Nothing is planted: each segment pins what the Finish before it stored.
    monkeypatch.setattr(run, "joined", False)
    run.start()

    contexts: dict[str, Any] = {}
    trimmed: list[int] = []
    prepare = run.service.prepare_child
    submit = run.service.record_submission
    running = run.service.record_running

    def prepare_and_read(request: Any) -> Any:
        prepared = prepare(request)
        execution = prepared.execution
        assert execution is not None
        contexts[request.segment_id] = run.service.read_prepared_child_context(
            ReadManagedPreparedContextRequestV1(
                request_id=f"slow.read.{request.segment_id}",
                parent_sequence_id=prepared.parent_sequence_id,
                expected_revision=prepared.revision,
                authorization_fingerprint=prepared.authorization_fingerprint,
                segment_id=request.segment_id,
                eligible_execution_fingerprint=execution.fingerprint,
                materialization_receipt_fingerprint=execution.materialization_receipt_fingerprint,
                context_workspace_handle=str(prepared.context_workspace_handle),
            )
        )
        return prepared

    def generate(request: Any) -> Any:
        parent = running(request)
        context = contexts[request.segment_id]
        pinned = context.consume_handle is not None
        if pinned:
            nodes.tail_segment(run.continuation, context.consume_handle)
        images, audio = _decode(5, pinned=pinned, size=(64, 64))
        clock.now += LONG_GENERATION
        out_images, _ = nodes.finish_segment(
            run.continuation, context.capture_handle, images, audio
        )
        trimmed.append(int(images.shape[0]) - int(out_images.shape[0]))
        return parent

    monkeypatch.setattr(run.service, "prepare_child", prepare_and_read)
    monkeypatch.setattr(
        run.service,
        "record_submission",
        lambda request: submit(replace(request, timeout_ms=timeout_ms)),
    )
    monkeypatch.setattr(run.service, "record_running", generate)

    run.run_from(1)

    # Segments 2 and 3 found their predecessor's tail and stayed joined to it.
    assert trimmed == [0, PIN_FRAMES, PIN_FRAMES]
    assert run.parent_state() == "succeeded"


def test_after_an_hour_a_successor_at_another_size_is_still_refused() -> None:
    clock = _Clock()
    service, entry, registry, sequence_id = _joined(clock)
    first = _issue(service, entry, 1)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False, size=SERVED))
    second = _issue(service, entry, 2, predecessor=True)
    nodes.tail_segment(registry, second.consume)

    clock.now += LONG_GENERATION
    assert registry.store.live_status(sequence_id, 1) == "tail_expired"
    code = _refusal(
        lambda: nodes.finish_segment(
            registry, second.capture, *_decode(5, pinned=True, size=(832, 480))
        )
    )

    assert code == "continuation_geometry"
    assert registry.trim_receipt(sequence_id, 2) is None


@pytest.mark.parametrize("release", ["release_sequence", "release_other_sequences"])
def test_a_kept_size_goes_with_its_sequence(release: str) -> None:
    clock = _Clock()
    service, entry, registry, sequence_id = _joined(clock)
    first = _issue(service, entry, 1)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False, size=SERVED))
    clock.now += LONG_GENERATION
    assert registry.store.live_status(sequence_id, 1) == "tail_expired"
    assert registry.store.geometry(sequence_id, 1) == SERVED

    kept = sequence_id if release == "release_sequence" else "sequence.other"
    getattr(registry.store, release)(kept)

    code = _refusal(lambda: registry.store.geometry(sequence_id, 1))
    assert code == "continuation_tail_unavailable"


def test_a_later_tail_drops_the_size_of_an_older_one_that_had_expired() -> None:
    clock = _Clock()
    service, entry, registry, sequence_id = _joined(clock)
    first = _issue(service, entry, 1)
    nodes.finish_segment(registry, first.capture, *_decode(6, pinned=False, size=SERVED))
    second = _issue(service, entry, 2, predecessor=True)
    nodes.tail_segment(registry, second.consume)

    clock.now += LONG_GENERATION
    nodes.finish_segment(registry, second.capture, *_decode(5, pinned=True, size=SERVED))

    assert registry.store.geometry(sequence_id, 2) == SERVED
    code = _refusal(lambda: registry.store.geometry(sequence_id, 1))
    assert code == "continuation_tail_unavailable"
