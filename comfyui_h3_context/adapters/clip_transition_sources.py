"""What a clip transition reads of the editor's own sources: shown sizes and the two windows.

The file is the one the editor itself reads, borrowed for the read and released after it. No path,
name or byte of it leaves this process.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from ..core.clip_transition import ClipSize, WindowPictures
from .authoring_generated_source import GeneratedAuthoringVideoSource
from .authoring_render_source import PreparedAuthoringHistory
from .authoring_source_binding import (
    AuthoringSourceBindingError,
    AuthoringSourceBindingReceipt,
    _PathBackedAuthoringVideoSource,
    claim_transferred_authoring_source,
)
from .boundary_excerpt_media import BoundaryExcerptReader
from .media_subprocess import CancellationProbe
from .retained_asset_use import RetainedVideoSource
from .sequence_continuation_store import TailPayload


def shown_sizes(prepared: PreparedAuthoringHistory) -> dict[str, ClipSize]:
    """Each video asset's shown picture size, from the facts the editor's own claims hold.

    The editor state has no sizes. A source without probed facts has no entry, so a transition on it
    is refused as unsupported.
    """

    sizes = {}
    for claim in prepared.sources:
        facts = claim._video_facts
        if claim.asset.kind == "video" and facts is not None:
            ratio = facts.pixel_aspect_ratio
            sizes[claim.asset.asset_id] = ClipSize(
                claim.width, claim.height, ratio is None or ratio.num == ratio.den
            )
    return sizes


@contextmanager
def _borrowed_path(binding: AuthoringSourceBindingReceipt, asset_id: str) -> Iterator[Path]:
    source = claim_transferred_authoring_source(binding, asset_id)
    if type(source) is _PathBackedAuthoringVideoSource:
        # The renderer's own way: a second verifier that keeps a converted copy until released.
        owned = source.duplicate(maximum_bytes=source._maximum_bytes)
        try:
            path = owned.media_path
            if path is None or not owned.current():
                raise AuthoringSourceBindingError("source_stale")
            yield path
            if not owned.current():
                raise AuthoringSourceBindingError("source_stale")
        finally:
            owned.release()
    elif type(source) in {GeneratedAuthoringVideoSource, RetainedVideoSource}:
        borrower = source.borrow_for_render()  # type: ignore[attr-defined]
        try:
            path = borrower.path
            if path is None:
                raise AuthoringSourceBindingError("source_stale")
            yield path
            if not borrower.current():
                raise AuthoringSourceBindingError("source_stale")
        finally:
            borrower.release()
    else:
        raise AuthoringSourceBindingError("source_unsupported")


def read_transition_window(
    binding: AuthoringSourceBindingReceipt,
    window: WindowPictures,
    reader: BoundaryExcerptReader,
    *,
    width: int,
    height: int,
    deadline: float,
    cancellation: CancellationProbe | None,
) -> TailPayload:
    """One window at the generation size, as the Tail node later hands it out."""

    with _borrowed_path(binding, window.asset_id) as path:
        read = reader.read_named_window(
            path,
            pictures=window.source_frames,
            sound_start=window.sound_start,
            width=width,
            height=height,
            deadline=deadline,
            cancellation=cancellation,
        )
    return TailPayload(
        frames=read.frames,
        pcm=read.pcm,
        width=read.width,
        height=read.height,
        channels=read.channels,
    )


__all__ = ["read_transition_window", "shown_sizes"]
