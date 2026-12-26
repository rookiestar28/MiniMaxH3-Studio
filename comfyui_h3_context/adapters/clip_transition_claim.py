"""The claim a clip transition's video is admitted under, and the editor's life it follows."""

from __future__ import annotations

import threading
from collections.abc import Callable
from dataclasses import dataclass, field

from ..core.segment_artifacts import SegmentArtifactReceipt
from .segment_artifact_store import PrivateSegmentArtifactStore


class EditorLife:
    """Alive until the editor registry ends the editor; every replacement of its entry keeps it."""

    __slots__ = ("alive", "_callbacks", "_lock")

    def __init__(self) -> None:
        self.alive = True
        self._callbacks: list[Callable[[], None]] = []
        self._lock = threading.Lock()

    def when_ended(self, callback: Callable[[], None]) -> None:
        """Run ``callback`` when the editor ends, or now if it has.

        It runs under the editor registry's lock, so it must take no lock a registry caller holds.
        """

        with self._lock:
            if self.alive:
                self._callbacks.append(callback)
                return
        callback()

    def end(self) -> None:
        with self._lock:
            self.alive = False
            callbacks, self._callbacks = self._callbacks, []
        for callback in callbacks:
            callback()


@dataclass(frozen=True, slots=True, repr=False)
class ClipTransitionOutputClaim:
    """True while the editor that holds the clip lives: exact receipt and store."""

    receipt: SegmentArtifactReceipt = field(repr=False)
    store: PrivateSegmentArtifactStore = field(repr=False)
    life: EditorLife = field(repr=False)

    def current(self) -> bool:
        # CRITICAL: a source asks this inside its own lock, and the editor registry asks a source
        # inside the registry's lock. Taking the registry lock here would deadlock a render thread
        # against an editor command; the flag is the whole answer.
        return self.life.alive


__all__ = ["ClipTransitionOutputClaim", "EditorLife"]
