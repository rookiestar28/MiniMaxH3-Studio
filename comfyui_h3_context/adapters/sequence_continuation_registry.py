"""Opaque, bound, single-use, TTL-limited handles for continuous joins ( section 3.2).

A handle is the only thing a graph carries across the process boundary of a prompt: a STRING widget
value holding a random 128-bit identifier. It names no path, URL, receipt body or media. Everything
it stands for lives here, server-side, as a :class:`ContinuationHandleBinding`.

A saved workflow with a spent, superseded or expired handle grants nothing: every refusal below is a
typed :class:`SequenceContinuationError`, and none of them reads a byte of a tail.

CRITICAL: one live continuation sequence per host process. Issuing for a different sequence retires
every handle and every tail of the previous one; otherwise a leaked sequence would leave a graph
that can still redeem against another sequence's slot.
"""

from __future__ import annotations

import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from ..core.sequence_continuation import (
    CONTINUATION_ROUTE,
    HANDLE_PATTERN,
    PIN_FRAMES,
    ContinuationHandleBinding,
    ContinuationShape,
    ContinuationTrimReceipt,
    HandleRole,
    SequenceContinuationError,
)
from .sequence_continuation_store import PrivateContinuationFrameStore

_MAX_TOMBSTONES = 64
_MAX_LIVE_HANDLES = 16
_MAX_RECEIPTS = 32


def _new_handle() -> str:
    return "sch_" + secrets.token_urlsafe(16)


@dataclass(frozen=True, slots=True)
class SlotHandles:
    """The handles issued for one prepared slot. ``None`` means the slot needs no such handle."""

    capture: str | None
    consume: str | None


class SequenceContinuationRegistry:
    """The process's one handle authority, owning the tail store beside it."""

    def __init__(
        self,
        *,
        store: PrivateContinuationFrameStore | None = None,
        clock: Callable[[], float] = time.monotonic,
        token_factory: Callable[[], str] = _new_handle,
    ) -> None:
        self._clock = clock
        self._token = token_factory
        self.store = PrivateContinuationFrameStore(clock=clock) if store is None else store
        self._lock = threading.RLock()
        self._live: dict[str, ContinuationHandleBinding] = {}
        # A spent handle keeps its closed reason, so the node can say *why* it was refused.
        self._retired: dict[str, str] = {}
        self._receipts: dict[tuple[str, int], ContinuationTrimReceipt] = {}

    # -- internal -----------------------------------------------------------------------------

    def _retire(self, handle: str, code: str) -> None:
        self._live.pop(handle, None)
        self._retired[handle] = code
        while len(self._retired) > _MAX_TOMBSTONES:
            del self._retired[next(iter(self._retired))]

    def _prune(self) -> None:
        now = self._clock()
        for handle, binding in list(self._live.items()):
            if binding.expires_at <= now:
                self._retire(handle, "handle_expired")

    # -- issuance -------------------------------------------------------------------------------

    def issue(self, binding: ContinuationHandleBinding) -> str:
        """Mint one opaque handle for ``binding``, retiring whatever it supersedes."""

        if type(binding) is not ContinuationHandleBinding:
            raise SequenceContinuationError("handle_binding")
        with self._lock:
            self._prune()
            if binding.expires_at <= self._clock():
                raise SequenceContinuationError("handle_expired")
            for handle, held in list(self._live.items()):
                if held.sequence_id != binding.sequence_id:
                    # Another sequence is live: it is retired whole, handles and tails together.
                    self._retire(handle, "handle_foreign_sequence")
                    self.store.release_sequence(held.sequence_id)
                elif (held.ordinal, held.attempt_epoch) != (binding.ordinal, binding.attempt_epoch):
                    self._retire(handle, "handle_superseded")
                elif held.role is binding.role:
                    self._retire(handle, "handle_superseded")
            # The loop above finds a foreign sequence only through a live handle. A sequence that
            # spent every handle without reaching a terminal state still holds its tail, so the
            # store drops whatever is not this sequence's by its own keys.
            self.store.release_other_sequences(binding.sequence_id)
            for key in [key for key in self._receipts if key[0] != binding.sequence_id]:
                del self._receipts[key]
            if len(self._live) >= _MAX_LIVE_HANDLES:
                raise SequenceContinuationError("handle_capacity")
            for _ in range(4):
                handle = self._token()
                if (
                    type(handle) is str
                    and HANDLE_PATTERN.fullmatch(handle) is not None
                    and handle not in self._live
                    and handle not in self._retired
                ):
                    self._live[handle] = binding
                    return handle
            raise SequenceContinuationError("handle_capacity")

    def issue_slot_handles(
        self,
        *,
        sequence_id: str,
        ordinal: int,
        attempt_epoch: int,
        predecessor_terminal_fingerprint: str | None,
        shown_seconds: int,
        width: int,
        height: int,
        pinned: bool,
        record_tail: bool,
        expires_at: float,
        opening: bool = False,
    ) -> SlotHandles:
        """The handles one prepared slot needs, or the typed refusal that says it cannot run.

        A pinned slot needs a live predecessor tail *now*, so the refusal comes at ``prepare`` and
        never after a generation has been spent. Which refusal reaches the user as a cut is
        ````'s rule; this method only refuses.
        """

        def binding(role: HandleRole) -> ContinuationHandleBinding:
            # CRITICAL: only the capture handle may record a tail. A consume handle that claimed it
            # would be refused by the binding itself, which refused every pinned middle slot at
            # prepare until a registry-level test showed it.
            return ContinuationHandleBinding(
                role=role,
                sequence_id=sequence_id,
                ordinal=ordinal,
                attempt_epoch=attempt_epoch,
                predecessor_terminal_fingerprint=(
                    predecessor_terminal_fingerprint if pinned else None
                ),
                shown_seconds=shown_seconds,
                generated_frames=ContinuationShape.for_segment(
                    shown_seconds, pinned=pinned
                ).generated_frames,
                trim_frames=PIN_FRAMES if pinned else 0,
                record_tail=record_tail and role is HandleRole.CAPTURE,
                width=width,
                height=height,
                route=CONTINUATION_ROUTE,
                expires_at=expires_at,
                opening=opening,
            )

        consume_binding = binding(HandleRole.CONSUME) if pinned else None
        capture_binding = binding(HandleRole.CAPTURE) if pinned or record_tail else None
        # Build both bindings first, so a refusal in either issues nothing.
        if pinned:
            self.store.require_live(sequence_id, ordinal - 1)
        consume = None if consume_binding is None else self.issue(consume_binding)
        try:
            capture = None if capture_binding is None else self.issue(capture_binding)
        except SequenceContinuationError:
            # A refused slot issues nothing: the consume handle just minted must not outlive it.
            if consume is not None:
                with self._lock:
                    self._retire(consume, "handle_released")
            raise
        return SlotHandles(capture=capture, consume=consume)

    # -- redemption -----------------------------------------------------------------------------

    def redeem(self, handle: object, role: HandleRole) -> ContinuationHandleBinding:
        """Spend one handle, once. Every refusal is typed and reads nothing."""

        if type(handle) is not str or HANDLE_PATTERN.fullmatch(handle) is None:
            raise SequenceContinuationError("handle_invalid")
        if type(role) is not HandleRole:
            raise SequenceContinuationError("handle_role")
        with self._lock:
            self._prune()
            binding = self._live.get(handle)
            if binding is None:
                raise SequenceContinuationError(self._retired.get(handle, "handle_unknown"))
            if binding.role is not role:
                # A wiring mistake must not burn the right node's handle.
                raise SequenceContinuationError("handle_role")
            self._retire(handle, "handle_redeemed")
            return binding

    # -- trim receipts --------------------------------------------------------------------------

    def record_trim(self, receipt: ContinuationTrimReceipt) -> str:
        """Keep one content-free trim receipt (newest per sequence and ordinal) and return its
        fingerprint, which a later boundary receipt cites."""

        if type(receipt) is not ContinuationTrimReceipt:
            raise SequenceContinuationError("trim_receipt")
        with self._lock:
            key = (receipt.sequence_id, receipt.ordinal)
            self._receipts.pop(key, None)
            self._receipts[key] = receipt
            while len(self._receipts) > _MAX_RECEIPTS:
                del self._receipts[next(iter(self._receipts))]
            return receipt.fingerprint

    def trim_receipt(self, sequence_id: str, ordinal: int) -> ContinuationTrimReceipt | None:
        with self._lock:
            return self._receipts.get((sequence_id, ordinal))

    # -- lifecycle ------------------------------------------------------------------------------

    def retire_slot(self, sequence_id: str, ordinal: int) -> int:
        """Retire the live handles of one slot, leaving every stored tail where it is.

        CRITICAL: this is the release a prepared slot owes when it ends (a failed or cancelled
        child, or the end of its run). It must not touch the tails: the tail slot N stored is
        exactly what slot N+1 consumes after N's prepared child has been released. Deleting tails
        is the store's own events (N+1's commit, terminal, cancel, expiry, replacement, exit).
        """

        retired = 0
        with self._lock:
            for handle, held in list(self._live.items()):
                if held.sequence_id == sequence_id and held.ordinal == ordinal:
                    self._retire(handle, "handle_released")
                    retired += 1
        return retired

    def release_sequence(self, sequence_id: str) -> int:
        """Retire every handle, receipt and tail of one sequence (terminal, cancel, replace)."""

        with self._lock:
            for handle, held in list(self._live.items()):
                if held.sequence_id == sequence_id:
                    self._retire(handle, "handle_released")
            for key in [key for key in self._receipts if key[0] == sequence_id]:
                del self._receipts[key]
            return self.store.release_sequence(sequence_id)

    def stats(self) -> dict[str, int]:
        """Content-free counters: never a handle, a key or a byte."""

        with self._lock:
            self._prune()
            return {"handles": len(self._live), **self.store.stats()}


def build_sequence_continuation() -> SequenceContinuationRegistry:
    """The composition root's one construction site for the continuation authority."""

    return SequenceContinuationRegistry()


__all__ = ["SequenceContinuationRegistry", "SlotHandles", "build_sequence_continuation"]
