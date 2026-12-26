"""The user's opening video, read on the host's qualified tools while it is the claimed file.

The one place that joins the identity registry, the media runtime and the excerpt module: the
planning action reads a video's facts here, and each prepare of segment 1 reads its last frames.
Nothing here names a file in a log, an error or a result.
"""

from __future__ import annotations

import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import TYPE_CHECKING

from ..core.sequence_continuation import CONTEXT_CANVAS_HEIGHT, CONTEXT_CANVAS_WIDTH
from .comfyui_input_geometry import (
    GeometryPreflightError,
    InputVideoIdentityReceipt,
    claim_input_video_source,
    read_claimed_input_video,
)
from .comfyui_media_runtime import media_runtime_lease
from .managed_sequence_service import OpeningTailError, OpeningVideoSourceV1
from .media_runtime_manager import MediaRuntimeBusy, media_runtime_manager
from .production_planning_service import (
    OpeningVideoError,
    OpeningVideoFacts,
    opening_video_error,
)

if TYPE_CHECKING:
    from .boundary_excerpt_media import BoundaryExcerptReader, BoundaryFacts, BoundaryWindow

#: How long one request waits for a media runtime that another thread is activating. A request
#: that finds none activating runs the activation itself, to its end.
_ACTIVATION_SECONDS = 10.0


@contextmanager
def _excerpt_reader() -> Iterator[BoundaryExcerptReader | None]:
    """A reader on the active pair, held against a runtime change; ``None`` without one."""

    from .boundary_excerpt_media import BoundaryExcerptMediaError, BoundaryExcerptReader

    manager = media_runtime_manager()
    if manager.ensure(deadline=time.monotonic() + _ACTIVATION_SECONDS) is None:
        yield None
        return
    with media_runtime_lease():
        binding = manager.current()
        reader = None
        if binding is not None:
            try:
                reader = BoundaryExcerptReader(binding.ffmpeg_path, binding.ffprobe_path)
            except BoundaryExcerptMediaError:
                reader = None
        yield reader


def inspect_opening_video(identity: InputVideoIdentityReceipt, locator: str) -> OpeningVideoFacts:
    """Claim the selection's receipt and say what the video looks like."""

    from .boundary_excerpt_media import BoundaryExcerptMediaError

    read: list[BoundaryFacts] = []
    try:
        with _excerpt_reader() as reader:
            # IMPORTANT: decided before the claim. The receipt is one-shot.
            if reader is None:
                raise OpeningVideoError("media_tools_unavailable")
            claim_input_video_source(
                identity.to_wire(),
                locator=locator,
                read=lambda path: read.append(reader.inspect(path)),
            )
    except MediaRuntimeBusy:
        raise OpeningVideoError("media_tools_unavailable") from None
    except (GeometryPreflightError, BoundaryExcerptMediaError) as exc:
        raise opening_video_error(exc.code) from None
    shown = read[0]
    return OpeningVideoFacts(
        width=shown.width,
        height=shown.height,
        duration_milliseconds=round(shown.duration_seconds * 1000),
        has_sound=shown.has_sound,
    )


def read_opening_tail(
    source: OpeningVideoSourceV1, canvas: tuple[int, int] | None
) -> BoundaryWindow:
    """The last frames of the video, read while it is still the file that was claimed."""

    from .boundary_excerpt_media import BoundaryExcerptMediaError

    try:
        with _excerpt_reader() as reader:
            if reader is None:
                raise OpeningTailError("media_tools_unavailable")
            return read_claimed_input_video(
                source.source_identity.source_fingerprint,
                locator=source.locator,
                read=lambda path: reader.read_boundary_window(
                    path,
                    edge="end",
                    bound_width=CONTEXT_CANVAS_WIDTH,
                    bound_height=CONTEXT_CANVAS_HEIGHT,
                    canvas=canvas,
                ),
            )
    except MediaRuntimeBusy:
        raise OpeningTailError("media_runtime_busy") from None
    except BoundaryExcerptMediaError as exc:
        # A programming error is not a video that could not be read.
        if exc.code == "invalid_request":
            raise
        raise OpeningTailError(exc.code) from None


__all__ = ["inspect_opening_video", "read_opening_tail"]
