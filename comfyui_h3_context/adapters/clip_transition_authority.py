"""The one-use handles of a clip transition's tries, and the check each try's Finish records.

A try's graph needs two consume handles, one per window, and one capture handle. A handle names
nothing and grants only what was bound to it here.

CRITICAL: the longer video's registry is not used for these. Issuing there retires every other
sequence, and its store drops a lower ordinal when a higher one is kept, so a transition would take
a running film's tail or lose its own first window.
"""

from __future__ import annotations

import secrets
import threading
import time
from collections.abc import Callable, Container
from dataclasses import dataclass

from ..core.clip_transition import CheckResult
from ..core.sequence_continuation import HANDLE_PATTERN, SequenceContinuationError
from .sequence_continuation_store import TailPayload

_MAX_TOMBSTONES = 64


@dataclass(frozen=True, slots=True, repr=False)
class TryHandles:
    left: str
    right: str
    capture: str


@dataclass(frozen=True, slots=True, repr=False)
class CaptureGrant:
    """What a try's Finish is held to: the size of ``begin`` and both windows."""

    width: int
    height: int
    left: TailPayload
    right: TailPayload


def _new_handle() -> str:
    return "sch_" + secrets.token_urlsafe(16)


class ClipTransitionAuthority:
    """The process's transition handles. It holds window bytes only while a handle can use them."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] = time.monotonic,
        token_factory: Callable[[], str] = _new_handle,
    ) -> None:
        self._clock = clock
        self._token = token_factory
        self._lock = threading.Lock()
        self._windows: dict[str, tuple[TailPayload, float]] = {}
        self._captures: dict[str, tuple[CaptureGrant, float]] = {}
        # Captures already redeemed whose try is still open: only these may record a check.
        self._open: dict[str, float] = {}
        self._checks: dict[str, CheckResult] = {}
        self._retired: dict[str, str] = {}

    def _tombstone(self, handle: str, code: str) -> None:
        self._retired[handle] = code
        while len(self._retired) > _MAX_TOMBSTONES:
            del self._retired[next(iter(self._retired))]

    def _prune(self) -> None:
        now = self._clock()
        for live in (self._windows, self._captures):
            for handle, (_, expires_at) in list(live.items()):
                if expires_at <= now:
                    del live[handle]
                    self._tombstone(handle, "handle_expired")
        for handle, expires_at in list(self._open.items()):
            if expires_at <= now:
                del self._open[handle]
                self._checks.pop(handle, None)

    def _mint(self) -> str:
        for _ in range(4):
            handle = self._token()
            if (
                type(handle) is str
                and HANDLE_PATTERN.fullmatch(handle) is not None
                and handle not in self._windows
                and handle not in self._captures
                and handle not in self._open
                and handle not in self._retired
            ):
                return handle
        raise SequenceContinuationError("handle_capacity")

    def issue(
        self,
        *,
        left: TailPayload,
        right: TailPayload,
        width: int,
        height: int,
        expires_at: float,
    ) -> TryHandles:
        """The three handles of one try, all living until ``expires_at`` on this clock."""

        with self._lock:
            self._prune()
            if expires_at <= self._clock():
                raise SequenceContinuationError("handle_expired")
            first = self._mint()
            self._windows[first] = (left, expires_at)
            second = self._mint()
            self._windows[second] = (right, expires_at)
            capture = self._mint()
            self._captures[capture] = (CaptureGrant(width, height, left, right), expires_at)
            return TryHandles(first, second, capture)

    def owns(self, handle: object) -> bool:
        """Whether a node's handle is one of these, spent or not, so its refusal names why."""

        if type(handle) is not str:
            return False
        with self._lock:
            self._prune()
            return handle in self._windows or handle in self._captures or handle in self._retired

    def redeem_window(self, handle: str) -> TailPayload:
        """Spend a consume handle. A capture handle here is refused and stays unspent."""

        with self._lock:
            self._prune()
            held = self._windows.pop(handle, None)
            if held is None:
                raise SequenceContinuationError(self._refusal(handle, self._captures))
            self._tombstone(handle, "handle_redeemed")
            return held[0]

    def redeem_capture(self, handle: str) -> CaptureGrant:
        """Spend a capture handle, once, whatever the Finish then finds."""

        with self._lock:
            self._prune()
            held = self._captures.pop(handle, None)
            if held is None:
                raise SequenceContinuationError(self._refusal(handle, self._windows))
            self._tombstone(handle, "handle_redeemed")
            self._open[handle] = held[1]
            return held[0]

    def _refusal(self, handle: str, other_role: Container[str]) -> str:
        if handle in other_role:
            return "handle_role"
        return self._retired.get(handle, "handle_unknown")

    def record_check(self, capture: str, check: CheckResult) -> None:
        """Keep the verdict of a Finish. A try released in the meantime records nothing."""

        with self._lock:
            self._prune()
            if capture in self._open:
                self._checks[capture] = check

    def check_of(self, capture: str) -> CheckResult | None:
        with self._lock:
            self._prune()
            return self._checks.get(capture)

    def retire(self, handles: TryHandles) -> None:
        """End a try: unspent handles are refused from now on and its windows are dropped."""

        with self._lock:
            for handle in (handles.left, handles.right, handles.capture):
                if (
                    self._windows.pop(handle, None) is not None
                    or self._captures.pop(handle, None) is not None
                ):
                    self._tombstone(handle, "handle_released")
                self._open.pop(handle, None)
                self._checks.pop(handle, None)


def build_clip_transition_authority() -> ClipTransitionAuthority:
    """The composition root's one construction site for the transition handles."""

    return ClipTransitionAuthority()


__all__ = [
    "CaptureGrant",
    "ClipTransitionAuthority",
    "TryHandles",
    "build_clip_transition_authority",
]
