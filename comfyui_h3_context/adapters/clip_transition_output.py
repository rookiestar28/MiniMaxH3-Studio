"""A transition try's saved video: read once under the folder rule, kept once it is placed.

Nothing in the browser's report is trusted: the backend names the try's folder itself and reads the
one plain file in it.
"""

from __future__ import annotations

import os
import re
import secrets
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Final

from ..core.canonical import canonical_fingerprint
from ..core.clip_transition import KEPT_FRAMES, ClipTransitionError
from ..core.clip_transition_protocol import SavedOutput
from ..core.safe_paths import UnsafePathError, validate_directory
from ..core.segment_artifacts import ArtifactLifecycleState, SegmentArtifactReceipt
from .segment_artifact_store import (
    ArtifactStoreError,
    PrivateSegmentArtifactStore,
    _read_regular_bytes,
)

#: One folder per try under the host's output root, which no other run shares.
_FOLDER: Final = "h3_clip_transition"
_STEM: Final = "transition"
# The host's video sink numbers its files: ``<stem>_00001_.mp4``.
_SAVED_NAME: Final = re.compile(rf"{_STEM}_[0-9]{{5}}_\.mp4\Z")
MAX_OUTPUT_BYTES: Final = 64 * 1024 * 1024
#: As long as a segment's artifact.
_KEPT_MILLISECONDS: Final = 604_800_000
_SCHEMA: Final = "h3.context.clip_transition_artifact.v1"


def output_prefix(operation_id: str, attempt: int) -> str:
    """The save prefix of one try."""

    return f"{_FOLDER}/{operation_id}-{attempt}/{_STEM}"


def read_saved_output(
    output_root: Path, operation_id: str, attempt: int, output: SavedOutput
) -> bytes:
    """The try's video, when the report names the only file of the try's own folder."""

    folder_parts = output_prefix(operation_id, attempt).split("/")[:-1]
    # A Windows host reports the folder with backslashes. The comparison is exact after that, so a
    # stale or another run's file never matches, however its path is spelled.
    if output.subfolder.replace("\\", "/") != "/".join(folder_parts) or not _SAVED_NAME.match(
        output.filename
    ):
        raise ClipTransitionError("transition_output_refused")
    try:
        folder = validate_directory(output_root).joinpath(*folder_parts)
        if os.listdir(validate_directory(folder)) != [output.filename]:
            raise ClipTransitionError("transition_output_refused")
        return _read_regular_bytes(folder / output.filename, maximum_bytes=MAX_OUTPUT_BYTES)
    except (UnsafePathError, ArtifactStoreError, OSError):
        raise ClipTransitionError("transition_output_refused") from None


def _open_managed_store() -> PrivateSegmentArtifactStore:
    from .managed_artifact_scopes import (
        _POLICY,
        open_managed_artifact_store,
        resolve_managed_artifact_root,
    )
    from .media_runtime_resolution import ComfyHostRootPort

    # CRITICAL: served temp is not private storage and is cleared by the host.
    root = resolve_managed_artifact_root(ComfyHostRootPort(), secrets.token_urlsafe(24))
    return open_managed_artifact_store(
        root, policy=_POLICY, clock_ms=lambda: int(time.time() * 1_000)
    )


class ClipTransitionStore:
    """The one store of placed transition videos, opened at first use."""

    def __init__(
        self,
        *,
        open_store: Callable[[], PrivateSegmentArtifactStore] = _open_managed_store,
        clock_ms: Callable[[], int] = lambda: int(time.time() * 1_000),
    ) -> None:
        self._open = open_store
        self._clock_ms = clock_ms
        self._store: PrivateSegmentArtifactStore | None = None
        self._lock = threading.Lock()

    def keep(
        self,
        payload: bytes,
        *,
        editor_handle: str,
        editor_revision: int,
        operation_id: str,
        width: int,
        height: int,
    ) -> tuple[SegmentArtifactReceipt, PrivateSegmentArtifactStore]:
        """Write the video that is going to be placed; its receipt says 80 pictures of this size.

        CRITICAL: a committed entry of the store cannot be deleted. Only the video that is placed
        is written here; a try that waits or loses stays in the caller's memory.
        """

        def bound(member: str) -> str:
            return canonical_fingerprint(
                {"schema": _SCHEMA, "operation": operation_id, "member": member}
            )

        with self._lock:
            if self._store is None:
                self._store = self._open()
            store = self._store
        now = self._clock_ms()
        receipt = SegmentArtifactReceipt(
            artifact_id="transition-" + secrets.token_hex(16),
            state=ArtifactLifecycleState.PARTIAL,
            workspace_id=editor_handle,
            workspace_revision=max(1, editor_revision),
            workspace_fingerprint=bound("workspace"),
            segment_id=operation_id,
            manifest_fingerprint=bound("manifest"),
            producer_fingerprint=bound("producer"),
            transaction_fingerprint=bound("transaction"),
            graph_fingerprint=bound("graph"),
            native_binding_fingerprint=bound("native_binding"),
            model_fingerprint=bound("model"),
            runtime_fingerprint=bound("runtime"),
            settings_fingerprint=bound("settings"),
            source_id=operation_id,
            predecessor_artifact_fingerprint=None,
            execution_fingerprint=bound("execution"),
            format_label="mp4",
            shape=(KEPT_FRAMES, height, width, 3),
            created_at_ms=now,
            expires_at_ms=now + _KEPT_MILLISECONDS,
        )
        store.begin(receipt)
        try:
            completed = store.commit(receipt, payload)
        except ArtifactStoreError:
            store.fail(receipt, failure_code="transition_write_failed")
            raise
        return completed, store


__all__ = ["MAX_OUTPUT_BYTES", "ClipTransitionStore", "output_prefix", "read_saved_output"]
