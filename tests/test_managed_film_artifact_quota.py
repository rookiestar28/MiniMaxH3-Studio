"""The private artifact store must hold the films one session ordinarily makes."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from test_m23_15_sequence_coordinator import (
    _coordinator,
    _managed_start_resource_request,
    _production_context,
)

from comfyui_h3_context.adapters.managed_sequence_service import ManagedSequenceServiceError
from comfyui_h3_context.adapters.segment_artifact_store import (
    ArtifactStoreError,
    PrivateSegmentArtifactStore,
)
from comfyui_h3_context.core.managed_sequence import ArtifactCapacityReservationV1

MIB = 1024 * 1024
# The largest artifact observed on the host used for the sizes below.
OBSERVED_ARTIFACT_BYTES = 4_073_008


def _start(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    segments: int,
    stored_entries: int,
    stored_bytes: int,
) -> Any:
    """The coordinator half of a Start, over a store that already holds earlier films."""

    production, _ = _production_context()
    coordinator = _coordinator(production, tmp_path / "output", tmp_path / "private")
    store = coordinator._store()
    # The inventory is the only synthetic part: it spares the test gigabytes of files, while the
    # product policy and the reservation arithmetic stay real.
    monkeypatch.setattr(store, "_inventory", lambda: (stored_entries, stored_bytes))
    request = replace(
        _managed_start_resource_request(segments),
        parent_sequence_id="managed.next",
    )
    return coordinator.reserve_managed_sequence_resources(request)


@pytest.mark.parametrize(
    ("segments", "stored_entries", "stored_bytes"),
    [
        (10, 1, OBSERVED_ARTIFACT_BYTES),
        (15, 15, 15 * OBSERVED_ARTIFACT_BYTES),
        (6, 40, 300 * MIB),
        (6, 60, 60 * MIB),
    ],
    ids=[
        "long-film-after-one-artifact",
        "second-longest-film",
        "six-segments-past-256-mib",
        "eleventh-six-segment-film",
    ],
)
def test_a_film_still_starts_after_earlier_films(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    segments: int,
    stored_entries: int,
    stored_bytes: int,
) -> None:
    claim = _start(
        tmp_path,
        monkeypatch,
        segments=segments,
        stored_entries=stored_entries,
        stored_bytes=stored_bytes,
    )

    claim.release()


@pytest.mark.parametrize(
    ("segments", "stored_entries", "stored_bytes", "store_code"),
    [
        (15, 100, 2176 * MIB + 1, "capacity_bytes_unavailable"),
        (6, 251, 251 * MIB, "capacity_entries_unavailable"),
    ],
    ids=["bytes", "entries"],
)
def test_the_store_stays_bounded_and_says_that_it_is_full(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    segments: int,
    stored_entries: int,
    stored_bytes: int,
    store_code: str,
) -> None:
    with pytest.raises(ManagedSequenceServiceError) as refusal:
        _start(
            tmp_path,
            monkeypatch,
            segments=segments,
            stored_entries=stored_entries,
            stored_bytes=stored_bytes,
        )

    assert refusal.value.code == "film_storage_full"
    cause = refusal.value.__cause__
    assert isinstance(cause, ArtifactStoreError) and cause.code == store_code


def test_another_store_failure_does_not_claim_that_the_store_is_full(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(*_args: object, **_kwargs: object) -> None:
        raise ArtifactStoreError("store_disabled")

    monkeypatch.setattr(PrivateSegmentArtifactStore, "reserve_capacity", fail)

    with pytest.raises(ManagedSequenceServiceError) as refusal:
        _start(tmp_path, monkeypatch, segments=6, stored_entries=0, stored_bytes=0)

    assert refusal.value.code == "artifact_capacity_unavailable"


@pytest.mark.parametrize("segments", range(1, 16))
def test_the_store_and_the_sequence_agree_on_every_plan_length(
    tmp_path: Path, segments: int
) -> None:
    production, _ = _production_context()
    store = _coordinator(production, tmp_path / "output", tmp_path / "private")._store()

    held = store.reserve_capacity(
        reservation_id="m26.artifact.every-length",
        parent_sequence_id="managed.every-length",
        parent_authorization_fingerprint="sha256:" + "1" * 64,
        segment_count=segments,
        expires_at_ms=150_000,
    )

    # The sequence's own record refuses any figure that differs from its formula.
    ArtifactCapacityReservationV1(
        parent_sequence_id="managed.every-length",
        parent_authorization_fingerprint="sha256:" + "1" * 64,
        segment_count=segments,
        reserved_entries=held.reserved_entries,
        per_artifact_bytes=held.per_artifact_max_bytes,
        reserved_bytes=held.reserved_bytes,
        consumed_entries=0,
        consumed_bytes=0,
        released=False,
        expires_at=150.0,
    )
    assert held.per_artifact_max_bytes == 128 * MIB
