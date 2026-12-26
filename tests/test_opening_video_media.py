"""The joint between the identity registry, the media runtime and the excerpt module."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.adapters import opening_video_media
from comfyui_h3_context.adapters.boundary_excerpt_media import (
    BoundaryExcerptMediaError,
    BoundaryFacts,
)
from comfyui_h3_context.adapters.comfyui_input_geometry import (
    GeometryPreflightError,
    InputVideoIdentityReceipt,
)
from comfyui_h3_context.adapters.managed_sequence_service import (
    OpeningTailError,
    OpeningVideoSourceV1,
)
from comfyui_h3_context.adapters.media_runtime_manager import MediaRuntimeBusy
from comfyui_h3_context.adapters.production_planning_service import OpeningVideoError

FINGERPRINT = "sha256:" + "7" * 64
LOCATOR = "uploads/opening.mp4"
CLAIMED = Path("claimed.mp4")


def _identity() -> InputVideoIdentityReceipt:
    return InputVideoIdentityReceipt(
        receipt_handle="ig_" + "r" * 40, source_fingerprint=FINGERPRINT
    )


class _Reader:
    def __init__(self, failure: str | None = None) -> None:
        self.failure = failure
        self.inspected: list[Path] = []
        self.windows: list[tuple[Path, dict[str, Any]]] = []

    def inspect(self, source: Path) -> BoundaryFacts:
        self.inspected.append(source)
        if self.failure is not None:
            raise BoundaryExcerptMediaError(self.failure)
        return BoundaryFacts(width=1920, height=1080, duration_seconds=12.3456, has_sound=True)

    def read_boundary_window(self, source: Path, **options: Any) -> str:
        self.windows.append((source, options))
        if self.failure is not None:
            raise BoundaryExcerptMediaError(self.failure)
        return "window"


def _use(monkeypatch: pytest.MonkeyPatch, reader: _Reader | None) -> None:
    @contextmanager
    def excerpt_reader() -> Iterator[_Reader | None]:
        yield reader

    monkeypatch.setattr(opening_video_media, "_excerpt_reader", excerpt_reader)


def _claims(
    monkeypatch: pytest.MonkeyPatch, refusal: str | None = None
) -> list[tuple[object, str]]:
    calls: list[tuple[object, str]] = []

    def claim(
        value: object, *, locator: str, read: Callable[[Path], object] | None = None
    ) -> InputVideoIdentityReceipt:
        calls.append((value, locator))
        if refusal is not None:
            raise GeometryPreflightError(refusal, 409)
        assert read is not None
        read(CLAIMED)
        return InputVideoIdentityReceipt.from_wire(value)

    monkeypatch.setattr(opening_video_media, "claim_input_video_source", claim)
    return calls


def test_the_facts_are_read_from_the_claimed_file(monkeypatch: pytest.MonkeyPatch) -> None:
    reader = _Reader()
    _use(monkeypatch, reader)
    claims = _claims(monkeypatch)

    facts = opening_video_media.inspect_opening_video(_identity(), LOCATOR)

    assert claims == [(_identity().to_wire(), LOCATOR)]
    assert reader.inspected == [CLAIMED]
    assert (facts.width, facts.height, facts.duration_milliseconds, facts.has_sound) == (
        1920,
        1080,
        12346,
        True,
    )


def test_without_media_tools_the_receipt_is_not_spent(monkeypatch: pytest.MonkeyPatch) -> None:
    _use(monkeypatch, None)
    claims = _claims(monkeypatch)

    with pytest.raises(OpeningVideoError) as caught:
        opening_video_media.inspect_opening_video(_identity(), LOCATOR)

    assert caught.value.code == "media_tools_unavailable"
    assert claims == []


@pytest.mark.parametrize(
    ("claim_refusal", "read_failure", "code"),
    [
        ("input_changed", None, "input_changed"),
        ("input_locator_unsafe", None, "input_unsafe"),
        (None, "source_unavailable", "input_unavailable"),
        (None, "decode_failed", "opening_source_unreadable"),
        (None, "opening_source_too_short", "opening_source_too_short"),
    ],
)
def test_a_refused_video_answers_one_planning_code(
    monkeypatch: pytest.MonkeyPatch,
    claim_refusal: str | None,
    read_failure: str | None,
    code: str,
) -> None:
    _use(monkeypatch, _Reader(read_failure))
    _claims(monkeypatch, claim_refusal)

    with pytest.raises(OpeningVideoError) as caught:
        opening_video_media.inspect_opening_video(_identity(), LOCATOR)

    assert caught.value.code == code


def test_a_media_runtime_in_transition_is_media_tools_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def busy() -> Any:
        raise MediaRuntimeBusy()

    monkeypatch.setattr(opening_video_media, "_excerpt_reader", busy)

    with pytest.raises(OpeningVideoError) as caught:
        opening_video_media.inspect_opening_video(_identity(), LOCATOR)
    assert caught.value.code == "media_tools_unavailable"

    with pytest.raises(OpeningTailError):
        opening_video_media.read_opening_tail(OpeningVideoSourceV1(LOCATOR, _identity()), None)


@pytest.mark.parametrize("canvas", [None, (864, 480)])
def test_the_tail_is_the_end_window_of_the_file_that_was_claimed(
    monkeypatch: pytest.MonkeyPatch, canvas: tuple[int, int] | None
) -> None:
    reader = _Reader()
    _use(monkeypatch, reader)
    proofs: list[tuple[str, object]] = []

    def read_claimed(
        source_fingerprint: str, *, locator: object, read: Callable[[Path], object]
    ) -> object:
        proofs.append((source_fingerprint, locator))
        return read(CLAIMED)

    monkeypatch.setattr(opening_video_media, "read_claimed_input_video", read_claimed)

    window: object = opening_video_media.read_opening_tail(
        OpeningVideoSourceV1(LOCATOR, _identity()), canvas
    )

    assert window == "window"
    assert proofs == [(FINGERPRINT, LOCATOR)]
    assert reader.windows == [
        (CLAIMED, {"edge": "end", "bound_width": 1344, "bound_height": 768, "canvas": canvas})
    ]


@pytest.mark.parametrize("failure", ["decode_failed", "source_unavailable", None])
def test_an_unreadable_tail_is_one_retryable_failure(
    monkeypatch: pytest.MonkeyPatch, failure: str | None
) -> None:
    _use(monkeypatch, None if failure is None else _Reader(failure))
    monkeypatch.setattr(
        opening_video_media,
        "read_claimed_input_video",
        lambda _fingerprint, *, locator, read: read(CLAIMED),
    )

    with pytest.raises(OpeningTailError):
        opening_video_media.read_opening_tail(OpeningVideoSourceV1(LOCATOR, _identity()), None)


def test_a_programming_error_is_not_reported_as_an_unreadable_video(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _use(monkeypatch, _Reader("invalid_request"))
    monkeypatch.setattr(
        opening_video_media,
        "read_claimed_input_video",
        lambda _fingerprint, *, locator, read: read(CLAIMED),
    )

    with pytest.raises(BoundaryExcerptMediaError):
        opening_video_media.read_opening_tail(OpeningVideoSourceV1(LOCATOR, _identity()), None)


def test_no_binding_gives_no_reader_and_takes_no_lease(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Manager:
        def ensure(self, *, deadline: float) -> None:
            return None

    leases: list[str] = []

    def lease() -> nullcontext[None]:
        leases.append("lease")
        return nullcontext()

    monkeypatch.setattr(opening_video_media, "media_runtime_manager", _Manager)
    monkeypatch.setattr(opening_video_media, "media_runtime_lease", lease)

    with opening_video_media._excerpt_reader() as reader:
        assert reader is None
    assert leases == []
