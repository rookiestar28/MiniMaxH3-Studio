"""Bounded in-process store for the pin window of a continuous join ( section 3.3).

The shown-end tail of segment N is captured inside the generation graph and read back by segment
N+1's graph in the same host process. The bytes therefore never need a file, a path, a route or a
receipt, and this store creates none of them: it holds two ``bytes`` objects per entry in process
memory.

Properties the rest of the item relies on, each with a test:

* **Exact extent, checked twice.** The byte counts must equal ``39 * H * W * 3`` and
  ``channels * 52,000 * 4`` before anything is kept, and a SHA-256 over both runs, taken at commit,
  is checked again at every read.
* **Bounded.** 128 MiB per entry, 2 live entries, 256 MiB per sequence and 256 MiB per process. The
  process bound equals the sequence bound because the managed sequence service holds one sole
  entry, so at most one continuation sequence is live in a host process; the store enforces the
  same number across all sequence ids as defence in depth.
* **Short-lived.** An entry expires ``ttl_seconds`` (the sequence idle lease, 900 s) after its
  commit and is never renewed. Its ``(width, height)`` alone outlives the bytes, because N+1's
  Finish compares it at the end of N+1's generation.
* **Deleted with its owner.** N's tail goes when N+1 commits; every entry of a sequence goes with
  ``release_sequence``; nothing survives the process, so "next start" has nothing to clean.

CRITICAL: do not give this store a directory. A tail directory inside a managed-artifact scope is
foreign to the scope sweeper and would make the whole scope unreapable ( finding F14).
"""

from __future__ import annotations

import hashlib
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from ..core.managed_sequence import MANAGED_SEQUENCE_IDLE_SECONDS
from ..core.sequence_continuation import (
    MAX_AUDIO_CHANNELS,
    MAX_FRAME_EDGE,
    MAX_TAIL_ENTRY_BYTES,
    MAX_TAIL_LIVE_ENTRIES,
    MAX_TAIL_PROCESS_BYTES,
    MAX_TAIL_SEQUENCE_BYTES,
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    TAIL_FRAME_CHANNELS,
    SequenceContinuationError,
)

_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z")
_MAX_EXPIRY_MARKERS = 16
#: The tail of the video a plan continues. Segment 1 reads it as segment N reads N-1's.
OPENING_TAIL_ORDINAL = 0


@dataclass(frozen=True, slots=True)
class TailReceipt:
    """Content-free proof of one commit: sizes, a digest and an expiry. No bytes, no locator."""

    sequence_id: str
    ordinal: int
    byte_length: int
    digest: str
    expires_at: float


@dataclass(frozen=True, slots=True)
class TailPayload:
    """One verified tail as read: uint8 RGB frames and fp32 PCM, with the geometry they have."""

    frames: bytes
    pcm: bytes
    width: int
    height: int
    channels: int


@dataclass(slots=True)
class _Entry:
    sequence_id: str
    ordinal: int
    frames: bytes
    pcm: bytes
    width: int
    height: int
    channels: int
    digest: str
    expires_at: float

    @property
    def size(self) -> int:
        return len(self.frames) + len(self.pcm)


def _digest(frames: bytes, pcm: bytes) -> str:
    hasher = hashlib.sha256()
    hasher.update(frames)
    hasher.update(pcm)
    return "sha256:" + hasher.hexdigest()


def _identifier(value: object) -> str:
    if type(value) is not str or _IDENTIFIER.fullmatch(value) is None:
        raise SequenceContinuationError("continuation_store_key")
    return value


def _ordinal(value: object) -> int:
    if type(value) is not int or not 1 <= value <= 15:
        raise SequenceContinuationError("continuation_store_key")
    return value


def _read_ordinal(value: object) -> int:
    """The ordinal of a tail to look up: a segment's, or 0 for the opening video's."""

    if type(value) is not int or not OPENING_TAIL_ORDINAL <= value <= 15:
        raise SequenceContinuationError("continuation_store_key")
    return value


def _edge(value: object) -> int:
    if type(value) is not int or not 1 <= value <= MAX_FRAME_EDGE:
        raise SequenceContinuationError("continuation_geometry")
    return value


class PrivateContinuationFrameStore:
    """One bounded in-process tail store. Thread safe; holds no file and no path."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] = time.monotonic,
        ttl_seconds: float = MANAGED_SEQUENCE_IDLE_SECONDS,
        max_entry_bytes: int = MAX_TAIL_ENTRY_BYTES,
        max_live_entries: int = MAX_TAIL_LIVE_ENTRIES,
        max_sequence_bytes: int = MAX_TAIL_SEQUENCE_BYTES,
        max_process_bytes: int = MAX_TAIL_PROCESS_BYTES,
    ) -> None:
        if not callable(clock) or ttl_seconds <= 0:
            raise SequenceContinuationError("continuation_store_configuration")
        for bound in (max_entry_bytes, max_live_entries, max_sequence_bytes, max_process_bytes):
            if type(bound) is not int or bound <= 0:
                raise SequenceContinuationError("continuation_store_configuration")
        self._clock = clock
        self._ttl = float(ttl_seconds)
        self._max_entry = max_entry_bytes
        self._max_live = max_live_entries
        self._max_sequence = max_sequence_bytes
        self._max_process = max_process_bytes
        self._lock = threading.RLock()
        self._entries: dict[tuple[str, int], _Entry] = {}
        # CRITICAL: the size outlives the bytes. The next segment's Finish asks for it after its
        # whole generation, which may take far longer than the bytes live; asking for a live tail
        # there throws away every result of a slow machine. Every path that deletes a tail on
        # purpose deletes its size; only expiry leaves it.
        self._sizes: dict[tuple[str, int], tuple[int, int]] = {}
        # Which (sequence, ordinal) expired, so the typed refusal can say "expired" and not
        # "missing". Bounded; cleared with the sequence.
        self._expired: dict[tuple[str, int], None] = {}

    # -- internal -----------------------------------------------------------------------------

    def _prune(self) -> None:
        now = self._clock()
        for key in [key for key, entry in self._entries.items() if entry.expires_at <= now]:
            del self._entries[key]
            self._expired[key] = None
        while len(self._expired) > _MAX_EXPIRY_MARKERS:
            del self._expired[next(iter(self._expired))]

    def _sequence_entries(self, sequence_id: str) -> list[_Entry]:
        return [entry for entry in self._entries.values() if entry.sequence_id == sequence_id]

    # -- commit and read ------------------------------------------------------------------------

    def commit(
        self,
        *,
        sequence_id: str,
        ordinal: int,
        frames: bytes,
        pcm: bytes,
        width: int,
        height: int,
        channels: int,
    ) -> TailReceipt:
        """Keep one tail, or refuse it. N's tail is deleted when N+1 commits."""

        return self._keep(
            _identifier(sequence_id), _ordinal(ordinal), frames, pcm, width, height, channels
        )

    def commit_opening(
        self,
        *,
        sequence_id: str,
        frames: bytes,
        pcm: bytes,
        width: int,
        height: int,
        channels: int,
    ) -> TailReceipt:
        """Keep the opening video's tail under ordinal 0, where segment 1 reads it.

        IMPORTANT: the only writer of ordinal 0. A segment's Finish node uses ``commit``, which
        refuses 0, so no generated tail can ever stand in for the user's video.
        """

        return self._keep(
            _identifier(sequence_id), OPENING_TAIL_ORDINAL, frames, pcm, width, height, channels
        )

    def _keep(
        self,
        key_sequence: str,
        key_ordinal: int,
        frames: bytes,
        pcm: bytes,
        width: int,
        height: int,
        channels: int,
    ) -> TailReceipt:
        edge_w, edge_h = _edge(width), _edge(height)
        # IMPORTANT: a tail with no sound exists only for the opening video, which may have no
        # sound track (pinned silence would make the model go on silently). A segment always
        # decodes sound, so a generated tail without it is a wrong capture, not a silent one.
        fewest = 0 if key_ordinal == OPENING_TAIL_ORDINAL else 1
        if type(channels) is not int or not fewest <= channels <= MAX_AUDIO_CHANNELS:
            raise SequenceContinuationError("continuation_geometry")
        if type(frames) is not bytes or type(pcm) is not bytes:
            raise SequenceContinuationError("continuation_store_extent")
        # Exact extent before anything else: a wrong-sized tail is a wrong object, not a big one.
        if (
            len(frames) != PIN_FRAMES * edge_h * edge_w * TAIL_FRAME_CHANNELS
            or len(pcm) != channels * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE
        ):
            raise SequenceContinuationError("continuation_store_extent")
        size = len(frames) + len(pcm)
        if size > self._max_entry:
            raise SequenceContinuationError("continuation_entry_too_large")
        digest = _digest(frames, pcm)
        with self._lock:
            self._prune()
            key = (key_sequence, key_ordinal)
            # A retry of the same segment replaces its own earlier capture, but only once the new
            # one has passed every bound: a refused capture leaves the old entry as it was.
            same = [e for e in self._sequence_entries(key_sequence) if e.ordinal != key_ordinal]
            held = sum(e.size for k, e in self._entries.items() if k != key)
            if (
                len(same) + 1 > self._max_live
                or sum(entry.size for entry in same) + size > self._max_sequence
                or held + size > self._max_process
            ):
                raise SequenceContinuationError("continuation_store_capacity")
            expires_at = self._clock() + self._ttl
            self._expired.pop(key, None)
            self._entries[key] = _Entry(
                key_sequence,
                key_ordinal,
                frames,
                pcm,
                edge_w,
                edge_h,
                channels,
                digest,
                expires_at,
            )
            # N+1's commit deletes N's tail (and anything older) once the new one is safely kept.
            for entry in same:
                if entry.ordinal < key_ordinal:
                    del self._entries[(entry.sequence_id, entry.ordinal)]
            # An older tail may have expired already, so its size is found by key, not by entry.
            for older in [k for k in self._sizes if k[0] == key_sequence and k[1] < key_ordinal]:
                del self._sizes[older]
            self._sizes[key] = (edge_w, edge_h)
            return TailReceipt(key_sequence, key_ordinal, size, digest, expires_at)

    def live_status(self, sequence_id: str, ordinal: int) -> str | None:
        """``None`` when a live tail exists, else the closed reason it does not."""

        key = (_identifier(sequence_id), _read_ordinal(ordinal))
        with self._lock:
            self._prune()
            if key in self._entries:
                return None
            return "tail_expired" if key in self._expired else "tail_missing"

    def require_live(self, sequence_id: str, ordinal: int) -> None:
        reason = self.live_status(sequence_id, ordinal)
        if reason is not None:
            raise SequenceContinuationError("continuation_tail_unavailable", reason)

    def read(self, sequence_id: str, ordinal: int) -> TailPayload:
        """One verified tail. The entry stays until N+1 commits, so a retry can pin it again."""

        key = (_identifier(sequence_id), _read_ordinal(ordinal))
        with self._lock:
            self.require_live(*key)
            entry = self._entries[key]
            if _digest(entry.frames, entry.pcm) != entry.digest:
                # A mismatch means the kept bytes are not what was committed: refuse and forget.
                del self._entries[key]
                self._sizes.pop(key, None)
                raise SequenceContinuationError("continuation_store_digest")
            return TailPayload(entry.frames, entry.pcm, entry.width, entry.height, entry.channels)

    def geometry(self, sequence_id: str, ordinal: int) -> tuple[int, int]:
        """The ``(width, height)`` a tail was committed at, also after its bytes have expired."""

        key = (_identifier(sequence_id), _read_ordinal(ordinal))
        with self._lock:
            size = self._sizes.get(key)
            if size is None:
                raise SequenceContinuationError("continuation_tail_unavailable", "tail_missing")
            return size

    # -- deletion -------------------------------------------------------------------------------

    def delete(self, sequence_id: str, ordinal: int) -> bool:
        key = (_identifier(sequence_id), _read_ordinal(ordinal))
        with self._lock:
            self._expired.pop(key, None)
            self._sizes.pop(key, None)
            return self._entries.pop(key, None) is not None

    def release_sequence(self, sequence_id: str) -> int:
        """Delete every tail and marker of one sequence (terminal, cancel, replacement)."""

        key_sequence = _identifier(sequence_id)
        with self._lock:
            removed = [key for key in self._entries if key[0] == key_sequence]
            for key in removed:
                del self._entries[key]
            for key in [key for key in self._expired if key[0] == key_sequence]:
                del self._expired[key]
            for key in [key for key in self._sizes if key[0] == key_sequence]:
                del self._sizes[key]
            return len(removed)

    def release_other_sequences(self, keep_sequence_id: str) -> int:
        """Delete every tail and marker that belongs to a sequence other than the one kept.

        The registry calls this when a new sequence issues its first handle. A sequence whose
        handles were all redeemed but that never reached a terminal state has no live handle left
        for the registry to find, yet its tail is still held; this reaches it by the store's own
        keys.
        """

        keep = _identifier(keep_sequence_id)
        with self._lock:
            removed = [key for key in self._entries if key[0] != keep]
            for key in removed:
                del self._entries[key]
            for key in [key for key in self._expired if key[0] != keep]:
                del self._expired[key]
            for key in [key for key in self._sizes if key[0] != keep]:
                del self._sizes[key]
            return len(removed)

    def release_all(self) -> int:
        with self._lock:
            count = len(self._entries)
            self._entries.clear()
            self._expired.clear()
            self._sizes.clear()
            return count

    def stats(self) -> dict[str, int]:
        """Content-free counters for tests and evidence: never a byte, a key or a digest."""

        with self._lock:
            self._prune()
            return {
                "entries": len(self._entries),
                "bytes": sum(entry.size for entry in self._entries.values()),
            }


__all__ = ["PrivateContinuationFrameStore", "TailPayload", "TailReceipt"]
