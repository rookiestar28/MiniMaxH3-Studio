"""Start of a film whose still was made from the user's subject text.

The proposal never holds the subject text, so the check at Start cannot re-derive the digest of the
still's words from the plan. The still store remembers, per picture, the digest the picture was made
for. That memory is only a hint: the rebuilt receipt must still equal the fingerprint the adopted
card recorded, so a wrong or missing entry can only refuse.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
import test_reference_card_start as base
from test_planning_reference_route import TEXT_ONLY
from test_planning_reference_still import _Film
from test_reference_card_start import _other_picture, _Start
from test_reference_still_adoption import _approved, _recipe_for

from comfyui_h3_context.adapters import reference_still_store as store_module
from comfyui_h3_context.adapters.reference_still_store import (
    MAX_TEXT_DIGEST_HINTS,
    ReferenceStillStore,
)
from comfyui_h3_context.core.reference_still import (
    STILL_SUBJECT_INSTRUCTION,
    ReferenceStillError,
    derive_reference_still_text,
)

_SUBJECT = "A tall woman with short grey hair, grey eyes and a long red coat."


class _SubjectStart(_Start):
    """A started film whose managed service holds its own store, like the running host does."""

    def __init__(self, root: Path, subject_text: str | None) -> None:
        route = TEXT_ONLY if subject_text is None else {**TEXT_ONLY, "subject_text": subject_text}
        # The base class reads the route it is built with from its own module.
        with patch.object(base, "TEXT_ONLY", route):
            super().__init__(root)
        film_store = self.service._stills
        # Another instance over the same folders: nothing but the module-level registry is shared.
        self.service._stills = ReferenceStillStore(
            output_root_factory=film_store._output_root_factory,
            input_root_factory=film_store._input_root_factory,
        )
        assert self.service._stills is not film_store
        self.image_digest: str = "sha256:" + Path(self.card).stem


@pytest.fixture(autouse=True)
def _empty_registry() -> Any:
    store_module._TEXT_DIGEST_HINTS.clear()
    yield
    store_module._TEXT_DIGEST_HINTS.clear()


@pytest.fixture()
def start(tmp_path: Path) -> _SubjectStart:
    return _SubjectStart(tmp_path, _SUBJECT)


def test_the_adopted_picture_of_a_subject_text_is_accepted(start: _SubjectStart) -> None:
    assert start.check(start.card).entries[0].locator == start.card
    assert start.claimed == [start.card]


def test_another_file_is_not_the_card_of_a_subject_text(start: _SubjectStart) -> None:
    payload = _other_picture()
    locator = f"h3-context/stills/{hashlib.sha256(payload).hexdigest()}.png"
    (start.input / locator).write_bytes(payload)
    start.refused(locator, "sequence_media_changed")
    (start.input / start.card).write_bytes(payload)
    start.refused(start.card, "sequence_media_changed")


def test_an_entry_holding_another_text_digest_is_refused(start: _SubjectStart) -> None:
    store_module._remember_text_digest(start.image_digest, "sha256:" + "9" * 64)
    start.refused(start.card, "sequence_media_changed")


def test_a_missing_entry_refuses_the_card_of_a_subject_text(start: _SubjectStart) -> None:
    store_module._TEXT_DIGEST_HINTS.clear()
    start.refused(start.card, "sequence_media_changed")


def test_a_missing_entry_leaves_a_plan_without_a_subject_text_as_before(tmp_path: Path) -> None:
    plain = _SubjectStart(tmp_path, None)
    store_module._TEXT_DIGEST_HINTS.clear()
    assert plain.check(plain.card).entries[0].locator == plain.card


def test_a_plan_without_a_subject_text_passes_with_its_entry_too(tmp_path: Path) -> None:
    plain = _SubjectStart(tmp_path, None)
    assert store_module._text_digest_hint(plain.image_digest) is not None
    assert plain.check(plain.card).entries[0].locator == plain.card


def test_the_registry_keeps_the_newest_sixty_four_and_drops_the_oldest() -> None:
    for number in range(MAX_TEXT_DIGEST_HINTS + 6):
        store_module._remember_text_digest(f"sha256:{number:064x}", f"sha256:{number + 1:064x}")
    assert len(store_module._TEXT_DIGEST_HINTS) == MAX_TEXT_DIGEST_HINTS == 64
    assert store_module._text_digest_hint(f"sha256:{0:064x}") is None
    assert store_module._text_digest_hint(f"sha256:{5:064x}") is None
    assert store_module._text_digest_hint(f"sha256:{6:064x}") == f"sha256:{7:064x}"
    newest = MAX_TEXT_DIGEST_HINTS + 5
    assert store_module._text_digest_hint(f"sha256:{newest:064x}") == f"sha256:{newest + 1:064x}"
    # Taking the same picture again makes it the newest.
    store_module._remember_text_digest(f"sha256:{6:064x}", f"sha256:{7:064x}")
    store_module._remember_text_digest("sha256:" + "f" * 64, "sha256:" + "e" * 64)
    assert store_module._text_digest_hint(f"sha256:{6:064x}") is not None
    assert store_module._text_digest_hint(f"sha256:{7:064x}") is None


def test_the_registry_holds_digests_only(start: _SubjectStart) -> None:
    assert start.image_digest in store_module._TEXT_DIGEST_HINTS
    for key, value in store_module._TEXT_DIGEST_HINTS.items():
        assert key.startswith("sha256:") and value.startswith("sha256:")
        assert len(key) == len(value) == 71
    assert _SUBJECT not in repr(store_module._TEXT_DIGEST_HINTS)


def test_a_refused_file_leaves_no_hint(tmp_path: Path) -> None:
    store = ReferenceStillStore(
        output_root_factory=lambda: tmp_path, input_root_factory=lambda: tmp_path
    )
    proposal = _approved()
    with pytest.raises(ReferenceStillError, match="reference_still_output_foreign"):
        store.take(
            operation_id="still_" + "0" * 32,
            filename="not-a-saved-name.png",
            subfolder="elsewhere",
            still=derive_reference_still_text(proposal),
            recipe=_recipe_for(proposal),
        )
    assert not store_module._TEXT_DIGEST_HINTS


def test_the_still_run_carries_the_subject_text_and_completes_on_it(tmp_path: Path) -> None:
    film = _Film(tmp_path, **{**TEXT_ONLY, "subject_text": _SUBJECT})
    run = film.begin()
    assert run["text"] == f"{_SUBJECT}\n\n{STILL_SUBJECT_INSTRUCTION}"
    (tmp_path / "plain").mkdir()
    plain = _Film(tmp_path / "plain", **TEXT_ONLY)
    assert plain.begin()["noise_seed"] != run["noise_seed"]
    completed = film.act("complete_reference_still", **film.save(run))["proposal"]
    assert film.card_state() == "ready"
    assert _SUBJECT not in json.dumps(completed)


def test_a_state_whose_subject_text_changed_refuses_the_picture(tmp_path: Path) -> None:
    film = _Film(tmp_path, **{**TEXT_ONLY, "subject_text": _SUBJECT})
    run = film.begin()
    saved = film.save(run)
    entry = film.service._entries[film.handle]
    kept = entry.still
    assert kept is not None
    # The recipe of the card was made for the old words; adoption re-derives from what is kept now.
    for changed in ("A small boy with round glasses.", None):
        film.service._entries[film.handle] = replace(
            entry, still=replace(kept, subject_text=changed)
        )
        film.refused("complete_reference_still", "planning_reference_still_stale", 409, **saved)
