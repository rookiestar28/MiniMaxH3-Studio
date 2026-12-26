"""Answer a chosen host class to tests whose subject is that class's behaviour."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from unittest.mock import patch

from comfyui_h3_context.core import media_host_class
from comfyui_h3_context.core.media_host_class import HostClass


@contextmanager
def answering_host_class(host: HostClass) -> Iterator[None]:
    """Make `running_host_class()` answer `host` until the block ends.

    A Windows test says nothing about which Windows it means: `os.name` is "nt" on ARM64 too. Use
    this where the subject is one class's pair, identity or qualification. Only the process-wide
    answer changes; `host_class_for` still classifies whatever facts it is given.
    """

    running = media_host_class.running_host_class
    running.cache_clear()
    try:
        with patch.object(media_host_class, "host_class_for", return_value=host):
            running()
        yield
    finally:
        running.cache_clear()
