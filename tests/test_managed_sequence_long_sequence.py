"""A real managed sequence runs past the 900 s idle window and ends with everything released.

Real registries, coordinator and managed service; only the host and codec inspection are doubles
(the same harness as ``test_managed_film_coordinator_capacity.py``). The shared clock is moved
past Start + 900 s between segments, as a real film is: each child renders for minutes. No lease
state is touched by the test. Before the repair the second child's submission was refused
(``lease_active``), the runner paused the film with unknown ownership, and the film stopped.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from test_managed_film_coordinator_capacity import _Process
from test_managed_generation_publication_bridge import _PublicationBridge

from comfyui_h3_context.core.managed_sequence import (
    MANAGED_SEQUENCE_IDLE_SECONDS,
    ManagedSequenceStateV1,
)
from comfyui_h3_context.core.sequence_continuation import (
    JOIN_CONTINUATION_V1,
    lattice_generation_frames,
)

# Each child of a real film renders for minutes; this is a little longer than the idle window.
_SEGMENT_SECONDS = MANAGED_SEQUENCE_IDLE_SECONDS + 100.0
_PARTS = (15, 15, 15, 15)


def _film_with_gaps(
    process: _Process, parts: tuple[int, ...], gap_seconds: float
) -> tuple[_PublicationBridge, list[float]]:
    """Make one film like ``_Process.film``, moving the shared clock before every later child."""

    process.tag = f"film{process.films}"
    process.films += 1
    process.parts = parts
    process.frames = 362
    folder = process.tmp_path / process.tag
    folder.mkdir()
    film = _PublicationBridge(folder, process.monkeypatch)
    process.output = process.output or film.output
    film.output = process.output
    started = film.now[0]
    submitted_at: list[float] = []
    for index in range(len(parts)):
        manifest = film.manifests[index]
        segment = film.original.proposal.segments[index]
        seconds = manifest.duration.duration_milliseconds // 1000
        process.frames = (
            lattice_generation_frames(seconds, pinned=True) - segment.head_trim_frames
            if segment.join_policy == JOIN_CONTINUATION_V1
            else manifest.duration.frame_count
        )
        film.now[0] = started + gap_seconds * index
        submitted_at.append(film.now[0] - started)
        film.complete_child(index)
    return film, submitted_at


def test_a_four_segment_film_runs_past_the_idle_window_and_ends_released(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    process = _Process(tmp_path, monkeypatch)
    film, submitted_at = _film_with_gaps(process, _PARTS, _SEGMENT_SECONDS)

    # The premise: every child after the first was submitted past Start + 900 s.
    assert len(_PARTS) >= 3
    assert all(offset > MANAGED_SEQUENCE_IDLE_SECONDS for offset in submitted_at[1:])

    # Every segment completed and the parent finished: no refusal, no pause.
    assert film.parent.state is ManagedSequenceStateV1.SUCCEEDED
    projection = film.read()
    assert projection.run_state == "succeeded"
    assert tuple(row.segment_id for row in projection.outputs) == tuple(
        manifest.segment_id for manifest in film.manifests
    )
    assert len(film.receipts) == len(_PARTS)
    assert film.binding_failures == []

    # Lease, ledger and artifact reservation end released, in both owners.
    resource = film.coordinator._managed_start_resources[film.parent.parent_sequence_id]
    assert resource.first_submission_recorded
    assert resource.bound_child_run_handle is None
    assert not resource.expiry_pending
    assert resource.ledger_released
    assert resource.child_slot_released
    assert resource.artifact_capacity_released
    entry = film.service._entry
    if entry is not None:
        sequence = entry.sequence
        assert sequence.active_segment_id is None
        assert sequence.ledger_reservation is not None and sequence.ledger_reservation.released
        assert sequence.artifact_reservation is not None and sequence.artifact_reservation.released
    assert not film.service.workspace_holds_live_parent(film.handle)

    # The coordinator answers afterwards, and an identical terminal replay is still idempotent.
    replay = film.service.record_terminal(film.last_terminal)
    assert replay.replayed
    assert not film.coordinator._pending_managed_expiries()
