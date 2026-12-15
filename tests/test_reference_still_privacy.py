"""What a still leaves behind never contains the user's words.

The still is made from the first segment's own text, so the text must reach the browser once, in
the answer to beginning the run, and nowhere else: not in a log, not in the record of a refused
output, not in the receipt or the card. The card's picture is the only content kept, under a name
made of its own digest.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import pytest
from test_planning_reference_route import TEXT_ONLY
from test_planning_reference_still import _Film

from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.core.reference_still import derive_reference_still_text


@pytest.fixture()
def film(tmp_path: Path) -> _Film:
    return _Film(tmp_path, **TEXT_ONLY)


def _words(film: _Film) -> list[str]:
    proposal = film.service._entries[film.handle].proposal
    assert proposal is not None
    # Whole distinctive lines of the user's text, not the fixed sentence that follows it.
    lines = [line for line in derive_reference_still_text(proposal).text.split("\n") if line]
    assert lines
    return lines[:-1] or lines


def _keys(value: Any) -> set[str]:
    if isinstance(value, dict):
        return set(value) | {key for item in value.values() for key in _keys(item)}
    if isinstance(value, list):
        return {key for item in value for key in _keys(item)}
    return set()


def test_no_log_line_carries_the_text_of_any_step(
    film: _Film, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    run = film.begin()
    wrong = film.save(run, payload=b"not a picture")
    with pytest.raises(ProductionWorkbenchError):
        film.act("complete_reference_still", **wrong)
    film.act("complete_reference_still", **film.save(run))
    logged = "\n".join(record.getMessage() for record in caplog.records)
    for line in _words(film):
        assert line not in logged


def test_the_text_is_handed_over_only_with_the_run_and_leaves_with_it(film: _Film) -> None:
    # The plan's own segments hold the user's shot text anyway; what must not outlive the run is the
    # still's copy of it, the member the browser builds the graph from.
    run = film.begin()
    entry_proposal = film.service._entries[film.handle].proposal
    assert entry_proposal is not None
    assert run["text"] == derive_reference_still_text(entry_proposal).text
    proposal = film.act("complete_reference_still", **film.save(run))["proposal"]
    assert "still_run" not in proposal
    for member in ("execution", "card_file"):
        assert "text" not in _keys(proposal[member])


def test_the_card_names_its_file_by_digest_and_holds_no_words(film: _Film) -> None:
    words = _words(film)
    run = film.begin()
    card: dict[str, Any] = film.act("complete_reference_still", **film.save(run))["proposal"][
        "card_file"
    ]
    assert not any(line in json.dumps(card) for line in words)
    assert card["locator"] == f"h3-context/stills/{card['image_digest'][7:]}.png"
