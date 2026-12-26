"""What a transition reads of the editor's sources: shown sizes and a window's borrowed file."""

from __future__ import annotations

import time
from collections.abc import Callable
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from test_clip_transition_service import HEIGHT, WIDTH, Studio
from test_m25_render_source_currentness import _video_source
from test_project_document_relink import service_with_retained

from comfyui_h3_context.adapters.authoring_source_binding import (
    AuthoringSourceBindingError,
    AuthoringSourceBindingReceipt,
    claim_transferred_authoring_source,
)
from comfyui_h3_context.adapters.boundary_excerpt_media import BoundaryExcerptReader
from comfyui_h3_context.adapters.clip_transition_sources import (
    read_transition_window,
    shown_sizes,
)
from comfyui_h3_context.core.clip_transition import ClipSize, WindowPictures

# Named as the renderer's mapping names them: not the first or last pictures, one of them twice.
PICTURES = (7, 7, *range(8, 45))
SOUND = Fraction(7, 24)
BODY = b"0123456789abcdef"


class _Cancellation:
    def is_cancelled(self) -> bool:
        return False


CANCELLATION = _Cancellation()


class _Reader:
    def __init__(self, meanwhile: Callable[[Path], object] | None = None) -> None:
        self.calls: list[tuple[bytes, dict[str, Any]]] = []
        self.meanwhile = meanwhile

    def read_named_window(self, path: Path, **keywords: Any) -> Any:
        self.calls.append((path.read_bytes(), keywords))
        if self.meanwhile is not None:
            self.meanwhile(path)
        return SimpleNamespace(
            frames=b"frames",
            pcm=b"sound",
            width=keywords["width"],
            height=keywords["height"],
            channels=2,
        )


def _read(binding: AuthoringSourceBindingReceipt, asset_id: str, reader: _Reader) -> Any:
    return read_transition_window(
        binding,
        WindowPictures(asset_id, PICTURES, SOUND),
        cast(BoundaryExcerptReader, reader),
        width=64,
        height=32,
        deadline=123.0,
        cancellation=CANCELLATION,
    )


def test_the_named_pictures_and_limits_reach_the_reader_with_the_editors_own_file(
    tmp_path: Path,
) -> None:
    _path, receipt, _source, _verification = _video_source(tmp_path, BODY)
    try:
        reader = _Reader()
        payload = _read(receipt, "video_1", reader)

        assert (payload.frames, payload.pcm) == (b"frames", b"sound")
        assert (payload.width, payload.height, payload.channels) == (64, 32, 2)
        assert reader.calls == [
            (
                BODY,
                {
                    "pictures": PICTURES,
                    "sound_start": SOUND,
                    "width": 64,
                    "height": 32,
                    "deadline": 123.0,
                    "cancellation": CANCELLATION,
                },
            )
        ]
    finally:
        receipt.release()


def test_a_file_changed_under_the_read_is_refused(tmp_path: Path) -> None:
    path, receipt, _source, _verification = _video_source(tmp_path, BODY)
    try:
        reader = _Reader(lambda _: path.write_bytes(b"other bytes of another length"))
        with pytest.raises(AuthoringSourceBindingError, match="source_stale"):
            _read(receipt, "video_1", reader)
    finally:
        receipt.release()


def test_a_generated_source_is_borrowed_for_the_read_and_given_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    view = studio.authoring.transition_view(studio.handle)
    assert view.binding is not None
    reader = _Reader()

    _read(view.binding, studio.left_asset, reader)

    assert len(reader.calls) == 1
    source = cast(Any, claim_transferred_authoring_source(view.binding, studio.left_asset))
    assert source._borrowers == 0
    sizes = shown_sizes(view.prepared)
    for asset_id in (studio.left_asset, studio.right_asset):
        assert sizes[asset_id] == ClipSize(WIDTH, HEIGHT, True)


def test_a_retained_source_is_borrowed_for_the_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, wire, store, _port = service_with_retained(tmp_path, monkeypatch)
    try:
        opened = service.open_document(wire)
        service.relink_document(
            opened["owner"],
            "video.saved",
            wire["media"][0]["retained_id"],
            deadline=time.monotonic() + 10.0,
        )
        binding = service.authoring._entries[opened["owner"]["authoring_handle"]].source_binding
        assert binding is not None
        reader = _Reader()

        _read(binding, "video.saved", reader)

        assert len(reader.calls) == 1
        binding.release()
    finally:
        store.close()
