"""Start of a film that runs on its card accepts the adopted picture and no other file.

Any readable input image would pass the ordinary source check, so the card is proved by its own
receipt: the file on disk and the plan must rebuild the fingerprint the card recorded.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from test_planning_reference_route import TEXT_ONLY, _authorize, _imported
from test_planning_reference_still import _Film
from test_reference_still_store import _chunk, _png
from test_visual_reference_start import visual_wire

from comfyui_h3_context.adapters import managed_sequence_service as service_module
from comfyui_h3_context.adapters.comfyui_input_geometry import InputGeometryReceipt
from comfyui_h3_context.adapters.sequence_media_bindings import SequenceMediaBindingSetV2


def _unused(*_args: Any, **_kwargs: Any) -> Any:
    raise AssertionError("the media check touches no coordinator operation")


class _Start:
    def __init__(self, root: Path) -> None:
        film = _Film(root, **TEXT_ONLY)
        film.act("complete_reference_still", **film.save(film.begin()))
        self.card: str = film.latest["proposal"]["card_file"]["locator"]
        self.input = film.input
        _wire, authority = _imported(film.service, film.production, film.handle, film.latest)
        coordinator = SimpleNamespace(
            bind_managed_sequence_child=_unused,
            reserve_managed_sequence_resources=_unused,
            publish_completed_managed_sequence=_unused,
            transition_managed_sequence_lease=_unused,
            bind_managed_sequence_lease_transition=lambda _callback: None,
        )
        self.service = service_module.build_managed_sequence_service(
            production_registry=film.production, coordinator=coordinator
        )
        self.service._stills = film.service._stills
        self.claimed: list[str] = []
        self.service._media_source_claimant = self._claim
        self.entry: Any = SimpleNamespace(
            sequence=SimpleNamespace(authorization=_authorize(authority)),
            source_authority=authority,
        )

    def _claim(self, value: object, *, locator: str) -> InputGeometryReceipt:
        self.claimed.append(locator)
        return InputGeometryReceipt.from_wire(value)

    def check(self, locator: str) -> Any:
        wire = visual_wire(1, 0)
        wire["entries"][0]["locator"] = locator
        return self.service._validate_start_media(
            self.entry, SequenceMediaBindingSetV2.from_wire(wire)
        )

    def refused(self, locator: str, code: str) -> None:
        with pytest.raises(service_module.ManagedSequenceServiceError) as raised:
            self.check(locator)
        assert (raised.value.code, raised.value.status) == (code, 409)
        # Refused before the one-shot receipt is spent, so the user can try again.
        assert self.claimed == []


@pytest.fixture()
def start(tmp_path: Path) -> _Start:
    return _Start(tmp_path)


@pytest.mark.parametrize("separator", ["/", "\\"])
def test_the_adopted_picture_is_accepted(start: _Start, separator: str) -> None:
    locator = start.card.replace("/", separator)
    assert start.check(locator).entries[0].locator == locator
    assert start.claimed == [locator]


def _other_picture() -> bytes:
    whole = _png()
    return whole[:-12] + _chunk(b"tEXt", b"other\x00picture") + whole[-12:]


def test_another_still_is_not_this_films_card(start: _Start) -> None:
    payload = _other_picture()
    locator = f"h3-context/stills/{hashlib.sha256(payload).hexdigest()}.png"
    (start.input / locator).write_bytes(payload)
    start.refused(locator, "sequence_media_changed")


@pytest.mark.parametrize("locator", ["photo.png", "h3-context/stills/photo.png"])
def test_a_users_own_file_is_not_the_card(start: _Start, locator: str) -> None:
    (start.input / "h3-context" / "stills" / "photo.png").write_bytes(_png())
    (start.input / "photo.png").write_bytes(_png())
    start.refused(locator, "sequence_media_changed")


@pytest.mark.parametrize("payload", [_other_picture(), b"overwritten"], ids=["picture", "text"])
def test_a_card_file_that_was_overwritten_is_refused(start: _Start, payload: bytes) -> None:
    (start.input / start.card).write_bytes(payload)
    start.refused(start.card, "sequence_media_changed")


def test_a_card_file_that_is_gone_is_unavailable(start: _Start) -> None:
    (start.input / start.card).unlink()
    start.refused(start.card, "sequence_media_unavailable")
