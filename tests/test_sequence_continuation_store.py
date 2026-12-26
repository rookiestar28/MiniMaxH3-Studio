"""The in-process tail store: exact extents, hard bounds, deletion events and no file.

Small geometries keep the byte counts light; the 1344x768 arithmetic is pinned in the core tests.
"""

from __future__ import annotations

import ast
import builtins
import inspect
import os
import tempfile
from contextlib import AbstractContextManager
from pathlib import Path

import pytest

from comfyui_h3_context.adapters import sequence_continuation_store as store_module
from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
)
from comfyui_h3_context.adapters.sequence_continuation_store import (
    PrivateContinuationFrameStore,
)
from comfyui_h3_context.core.sequence_continuation import (
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    TAIL_FRAME_CHANNELS,
    SequenceContinuationError,
)

WIDTH = 16
HEIGHT = 8
CHANNELS = 2
FRAME_BYTES = PIN_FRAMES * HEIGHT * WIDTH * TAIL_FRAME_CHANNELS
PCM_BYTES = CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE
ENTRY_BYTES = FRAME_BYTES + PCM_BYTES


class _Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now


def _commit(
    store: PrivateContinuationFrameStore,
    *,
    sequence: str = "sequence.1",
    ordinal: int = 1,
    fill: int = 7,
    frames: bytes | None = None,
    pcm: bytes | None = None,
    width: int = WIDTH,
    height: int = HEIGHT,
    channels: int = CHANNELS,
) -> None:
    store.commit(
        sequence_id=sequence,
        ordinal=ordinal,
        frames=bytes([fill]) * FRAME_BYTES if frames is None else frames,
        pcm=bytes([fill]) * PCM_BYTES if pcm is None else pcm,
        width=width,
        height=height,
        channels=channels,
    )


def _refused(code: str) -> AbstractContextManager[pytest.ExceptionInfo[SequenceContinuationError]]:
    return pytest.raises(SequenceContinuationError, match=code)


# --- Exact extent and round trip -----------------------------------------------------------------


def test_a_committed_tail_reads_back_byte_for_byte() -> None:
    store = PrivateContinuationFrameStore()
    _commit(store, fill=9)

    payload = store.read("sequence.1", 1)

    assert payload.frames == bytes([9]) * FRAME_BYTES
    assert payload.pcm == bytes([9]) * PCM_BYTES
    assert (payload.width, payload.height, payload.channels) == (WIDTH, HEIGHT, CHANNELS)
    assert store.stats() == {"entries": 1, "bytes": ENTRY_BYTES}


@pytest.mark.parametrize(("frame_delta", "pcm_delta"), [(-1, 0), (1, 0), (0, -1), (0, 1)])
def test_a_wrong_sized_tail_is_a_wrong_object_and_is_refused_before_anything_is_kept(
    frame_delta: int, pcm_delta: int
) -> None:
    store = PrivateContinuationFrameStore()
    with _refused("continuation_store_extent"):
        _commit(store, frames=bytes(FRAME_BYTES + frame_delta), pcm=bytes(PCM_BYTES + pcm_delta))
    assert store.stats() == {"entries": 0, "bytes": 0}


def test_a_tail_one_frame_or_one_sample_short_is_refused() -> None:
    store = PrivateContinuationFrameStore()
    with _refused("continuation_store_extent"):
        _commit(store, frames=bytes(FRAME_BYTES - FRAME_BYTES // PIN_FRAMES))  # 38 frames
    with _refused("continuation_store_extent"):
        _commit(store, pcm=bytes(PCM_BYTES - CHANNELS * PCM_BYTES_PER_SAMPLE))  # 51,999 samples


@pytest.mark.parametrize(
    "overrides",
    [
        {"sequence": "has space"},
        {"sequence": ""},
        {"ordinal": 0},
        {"ordinal": 16},
        {"width": 0},
        {"height": 8_193},
        {"channels": 0},
        {"channels": 9},
    ],
)
def test_a_malformed_key_or_geometry_is_refused(overrides: dict[str, object]) -> None:
    store = PrivateContinuationFrameStore()
    with pytest.raises(SequenceContinuationError):
        _commit(store, **overrides)  # type: ignore[arg-type]
    assert store.stats()["entries"] == 0


def test_only_bytes_are_accepted() -> None:
    store = PrivateContinuationFrameStore()
    with _refused("continuation_store_extent"):
        _commit(store, frames=bytearray(FRAME_BYTES))  # type: ignore[arg-type]


def test_a_digest_mismatch_at_read_is_refused_and_the_entry_is_forgotten() -> None:
    store = PrivateContinuationFrameStore()
    _commit(store)
    # The kept bytes change behind the store's back, as memory corruption would change them.
    store._entries[("sequence.1", 1)].frames = bytes([8]) * FRAME_BYTES

    with _refused("continuation_store_digest"):
        store.read("sequence.1", 1)
    with _refused("continuation_tail_unavailable"):
        store.read("sequence.1", 1)
    # Its size goes with it: a forgotten tail answers no question about itself.
    with _refused("continuation_tail_unavailable"):
        store.geometry("sequence.1", 1)
    assert store.stats()["entries"] == 0


# --- Bounds --------------------------------------------------------------------------------------


def test_the_per_entry_bound_refuses_an_oversized_tail() -> None:
    store = PrivateContinuationFrameStore(max_entry_bytes=ENTRY_BYTES - 1)
    with _refused("continuation_entry_too_large"):
        _commit(store)
    assert store.stats()["entries"] == 0


def test_the_per_entry_bound_accepts_a_tail_of_exactly_that_size() -> None:
    store = PrivateContinuationFrameStore(max_entry_bytes=ENTRY_BYTES)
    _commit(store)
    assert store.stats()["entries"] == 1


def test_at_most_two_entries_of_one_sequence_are_live() -> None:
    """Lower ordinals do not delete higher ones, so only the live bound can refuse the third."""

    store = PrivateContinuationFrameStore()
    _commit(store, ordinal=3)
    _commit(store, ordinal=2)
    assert store.stats()["entries"] == 2
    with _refused("continuation_store_capacity"):
        _commit(store, ordinal=1)
    assert store.stats()["entries"] == 2

    tight = PrivateContinuationFrameStore(max_live_entries=1)
    _commit(tight, ordinal=3)
    with _refused("continuation_store_capacity"):
        _commit(tight, ordinal=2)


def test_the_per_sequence_byte_bound_refuses_a_second_entry_that_would_exceed_it() -> None:
    store = PrivateContinuationFrameStore(
        max_sequence_bytes=ENTRY_BYTES + ENTRY_BYTES // 2,
        max_process_bytes=10 * ENTRY_BYTES,
    )
    _commit(store, ordinal=2)
    with _refused("continuation_store_capacity"):
        _commit(store, ordinal=1)
    assert store.read("sequence.1", 2).frames  # the refused capture left the old entry alone


def test_a_second_sequence_id_beyond_the_process_bound_is_refused_with_a_typed_reason() -> None:
    store = PrivateContinuationFrameStore(
        max_sequence_bytes=2 * ENTRY_BYTES, max_process_bytes=2 * ENTRY_BYTES
    )
    _commit(store, sequence="sequence.a", ordinal=1)
    _commit(store, sequence="sequence.a", ordinal=2)  # deletes ordinal 1; one entry stays live

    _commit(store, sequence="sequence.b", ordinal=1)  # exactly at the process bound
    assert store.stats() == {"entries": 2, "bytes": 2 * ENTRY_BYTES}
    with _refused("continuation_store_capacity"):
        _commit(store, sequence="sequence.c", ordinal=1)
    assert store.stats()["entries"] == 2


def test_a_retry_replaces_its_own_capture_and_a_refused_retry_leaves_it_alone() -> None:
    store = PrivateContinuationFrameStore(
        max_sequence_bytes=ENTRY_BYTES, max_process_bytes=ENTRY_BYTES
    )
    _commit(store, ordinal=1, fill=1)
    _commit(store, ordinal=1, fill=2)  # the same segment retried replaces, never adds
    assert store.read("sequence.1", 1).frames == bytes([2]) * FRAME_BYTES
    assert store.stats()["entries"] == 1

    # A retry at a wider geometry is a valid object that no longer fits the process bound.
    wide = 2 * WIDTH
    with _refused("continuation_store_capacity"):
        _commit(
            store,
            ordinal=1,
            fill=3,
            width=wide,
            frames=bytes([3]) * (PIN_FRAMES * HEIGHT * wide * TAIL_FRAME_CHANNELS),
        )
    assert store.read("sequence.1", 1).frames == bytes([2]) * FRAME_BYTES


@pytest.mark.parametrize(
    "overrides",
    [
        {"max_entry_bytes": 0},
        {"max_live_entries": -1},
        {"max_sequence_bytes": True},
        {"ttl_seconds": 0},
    ],
)
def test_a_malformed_configuration_is_refused(overrides: dict[str, object]) -> None:
    with _refused("continuation_store_configuration"):
        PrivateContinuationFrameStore(**overrides)  # type: ignore[arg-type]


# --- Deletion events -----------------------------------------------------------------------------


def test_the_next_segments_commit_deletes_the_previous_tail() -> None:
    store = PrivateContinuationFrameStore()
    _commit(store, ordinal=1)
    _commit(store, ordinal=2)

    assert store.live_status("sequence.1", 1) == "tail_missing"
    assert store.live_status("sequence.1", 2) is None


def test_a_terminal_or_cancel_release_deletes_every_tail_of_that_sequence_only() -> None:
    store = PrivateContinuationFrameStore()
    _commit(store, sequence="sequence.a", ordinal=2)
    _commit(store, sequence="sequence.b", ordinal=1)

    assert store.release_sequence("sequence.a") == 1
    assert store.live_status("sequence.a", 2) == "tail_missing"
    assert store.live_status("sequence.b", 1) is None
    assert store.release_sequence("sequence.a") == 0


def test_release_all_empties_the_store() -> None:
    store = PrivateContinuationFrameStore()
    _commit(store, sequence="sequence.a")
    _commit(store, sequence="sequence.b")

    assert store.release_all() == 2
    assert store.stats() == {"entries": 0, "bytes": 0}


def test_an_entry_expires_after_its_ttl_and_the_reason_says_expired() -> None:
    clock = _Clock()
    store = PrivateContinuationFrameStore(clock=clock, ttl_seconds=900)
    _commit(store)

    clock.now += 899.0
    assert store.live_status("sequence.1", 1) is None
    clock.now += 1.0
    assert store.live_status("sequence.1", 1) == "tail_expired"
    with pytest.raises(SequenceContinuationError) as caught:
        store.require_live("sequence.1", 1)
    assert caught.value.code == "continuation_tail_unavailable"
    assert caught.value.reason == "tail_expired"
    assert store.stats()["entries"] == 0


def test_a_never_captured_tail_says_missing_and_a_read_never_renews_the_ttl() -> None:
    clock = _Clock()
    store = PrivateContinuationFrameStore(clock=clock, ttl_seconds=900)
    assert store.live_status("sequence.1", 1) == "tail_missing"

    _commit(store)
    clock.now += 600.0
    store.read("sequence.1", 1)
    clock.now += 301.0
    assert store.live_status("sequence.1", 1) == "tail_expired"


def test_a_recommit_after_expiry_clears_the_expired_marker() -> None:
    clock = _Clock()
    store = PrivateContinuationFrameStore(clock=clock, ttl_seconds=10)
    _commit(store)
    clock.now += 11.0
    assert store.live_status("sequence.1", 1) == "tail_expired"

    _commit(store)
    assert store.live_status("sequence.1", 1) is None


def test_delete_removes_one_entry_and_its_marker() -> None:
    store = PrivateContinuationFrameStore()
    _commit(store)

    assert store.delete("sequence.1", 1) is True
    assert store.delete("sequence.1", 1) is False
    assert store.live_status("sequence.1", 1) == "tail_missing"


def test_stats_are_counters_and_never_a_key_a_digest_or_a_byte() -> None:
    store = PrivateContinuationFrameStore()
    _commit(store)
    assert set(store.stats()) == {"entries", "bytes"}


# --- No file -------------------------------------------------------------------------------------


def _tree(root: Path) -> list[str]:
    return sorted(str(path.relative_to(root)) for path in root.rglob("*"))


def test_a_whole_chain_creates_no_file_and_opens_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "private").mkdir()
    before = _tree(tmp_path)
    attempts: list[str] = []

    def refuse(name: str) -> object:
        def raiser(*args: object, **kwargs: object) -> object:
            attempts.append(name)
            raise AssertionError(f"the continuation store must not call {name}")

        return raiser

    registry = SequenceContinuationRegistry()
    with monkeypatch.context() as patch:
        patch.setattr(builtins, "open", refuse("open"))
        patch.setattr(os, "open", refuse("os.open"))
        patch.setattr(tempfile, "mkstemp", refuse("tempfile.mkstemp"))
        patch.setattr(tempfile, "mkdtemp", refuse("tempfile.mkdtemp"))
        for ordinal in (1, 2, 3):
            _commit(registry.store, sequence="sequence.1", ordinal=ordinal, fill=ordinal)
            registry.store.read("sequence.1", ordinal)
        registry.store.release_sequence("sequence.1")

    assert attempts == []
    assert _tree(tmp_path) == before


def test_the_store_module_imports_no_file_api() -> None:
    source = inspect.getsource(store_module)
    tree = ast.parse(source)
    imported = {
        alias.name.split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.Import)
        for alias in node.names
    } | {
        node.module.split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom) and node.module and node.level == 0
    }

    assert imported.isdisjoint({"os", "shutil", "tempfile", "pathlib", "io", "mmap"})
    assert "open(" not in source
