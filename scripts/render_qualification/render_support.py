"""What several phases share: the deadline control, the pinned tools and the test helpers."""

from __future__ import annotations

import contextlib
import importlib
import json
import sys
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from comfyui_h3_context.adapters.authoring_render_process import (
    PinnedRenderExecutable,
    pin_render_executable,
)
from comfyui_h3_context.core.authoring_render_jobs import RenderJobLimits
from scripts.render_qualification.common import require
from scripts.render_qualification.settings import Settings


class Control:
    def __init__(self, seconds: float | None = None) -> None:
        budget = RenderJobLimits().deadline_ms / 1000 if seconds is None else seconds
        self.deadline = time.monotonic() + budget

    def is_cancelled(self) -> bool:
        return False


@contextlib.contextmanager
def pinned_renderer(settings: Settings, control: Control) -> Iterator[PinnedRenderExecutable]:
    with pin_render_executable(
        settings.ffmpeg, settings.ffmpeg_fingerprint, control=control
    ) as renderer:
        yield renderer


@contextlib.contextmanager
def pinned_tools(
    settings: Settings, control: Control
) -> Iterator[tuple[PinnedRenderExecutable, PinnedRenderExecutable]]:
    with (
        pinned_renderer(settings, control) as renderer,
        pin_render_executable(
            settings.ffprobe, settings.ffprobe_fingerprint, control=control
        ) as probe,
    ):
        yield renderer, probe


def load_helper(path: Path) -> Any:
    """Import a tracked test module by its own name, so that its sibling imports resolve."""
    directory = str(path.parent)
    if directory not in sys.path:
        sys.path.insert(0, directory)
    module = importlib.import_module(path.stem)
    origin = module.__file__
    require(origin and Path(origin).resolve() == path.resolve(), "helper_module_shadowed")
    return module


def corpus_snapshot(settings: Settings) -> Any:
    """A fresh copy of the corpus fixture's snapshot wire."""
    return json.loads(settings.corpus.read_text(encoding="utf-8"))["snapshot"]


@contextlib.contextmanager
def bound_image_plan(settings: Settings) -> Iterator[Any]:
    """The lease helpers' bound single-image plan, torn down as their fixture tears it down."""
    fixture = load_helper(settings.lease_helpers).image_bound.__wrapped__()
    bundle = next(fixture)
    try:
        yield bundle[5]
    finally:
        with contextlib.suppress(StopIteration):
            next(fixture)
