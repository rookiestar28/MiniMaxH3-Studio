"""The one picture a still run saved is taken only if it is that run's, whole, and a plain file.

The browser reports where the host saved the picture, so the report is checked, never trusted. What
is accepted is copied once under the host's input folder, where the segments load it from.
"""

from __future__ import annotations

import hashlib
import os
import zlib
from pathlib import Path
from typing import Any

import pytest
from test_reference_still_adoption import _approved, _recipe_for, _waiting_for

from comfyui_h3_context.adapters import reference_still_store as store_module
from comfyui_h3_context.adapters.reference_still_store import (
    ReferenceStillStore,
    reference_still_output_prefix,
)
from comfyui_h3_context.core.reference_still import (
    ReferenceStillError,
    adopt_reference_still,
    derive_reference_still_text,
)
from comfyui_h3_context.core.sequence_execution import CardStateV1

_OPERATION = "still_0123456789abcdef"
_SUBFOLDER = f"h3-context/stills/{_OPERATION}"
_NAME = "still_00001_.png"


def _chunk(kind: bytes, data: bytes) -> bytes:
    body = kind + data
    return len(data).to_bytes(4, "big") + body + zlib.crc32(body).to_bytes(4, "big")


def _png(width: int = 864, height: int = 480) -> bytes:
    header = width.to_bytes(4, "big") + height.to_bytes(4, "big") + bytes((8, 2, 0, 0, 0))
    rows = (b"\x00" + b"\x20" * (width * 3)) * height
    return b"".join(
        (
            b"\x89PNG\r\n\x1a\n",
            _chunk(b"IHDR", header),
            # The host writes its workflow into text chunks; they are part of the saved file.
            _chunk(b"tEXt", b"prompt\x00{}"),
            _chunk(b"IDAT", zlib.compress(rows)),
            _chunk(b"IEND", b""),
        )
    )


class _Host:
    def __init__(self, root: Path) -> None:
        self.output = root / "output"
        self.input = root / "input"
        self.output.mkdir()
        self.input.mkdir()
        self.store = ReferenceStillStore(
            output_root_factory=lambda: self.output, input_root_factory=lambda: self.input
        )
        self.proposal = _approved()
        self.still = derive_reference_still_text(self.proposal)
        self.recipe = _recipe_for(self.proposal)

    def save(self, payload: bytes, name: str = _NAME, subfolder: str = _SUBFOLDER) -> Path:
        folder = self.output.joinpath(*subfolder.split("/"))
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / name
        path.write_bytes(payload)
        return path

    def take(self, **changes: Any) -> Any:
        arguments: dict[str, Any] = {
            "operation_id": _OPERATION,
            "filename": _NAME,
            "subfolder": _SUBFOLDER,
            "still": self.still,
            "recipe": self.recipe,
        }
        arguments.update(changes)
        return self.store.take(**arguments)

    def input_files(self) -> list[Path]:
        return [path for path in self.input.rglob("*") if path.is_file()]


@pytest.fixture()
def host(tmp_path: Path) -> _Host:
    return _Host(tmp_path)


def _refused(host: _Host, code: str, **changes: Any) -> None:
    with pytest.raises(ReferenceStillError) as raised:
        host.take(**changes)
    assert str(raised.value) == raised.value.code == code
    assert host.input_files() == []


def test_the_prefix_the_run_saves_under_is_its_own() -> None:
    assert reference_still_output_prefix(_OPERATION) == f"{_SUBFOLDER}/still"


@pytest.mark.parametrize(
    "bad", ["", "short", "../0123456789abcdef", "a/0123456789abcdef", "A" * 20]
)
def test_an_operation_name_that_could_leave_its_folder_is_refused(bad: str) -> None:
    with pytest.raises(ReferenceStillError):
        reference_still_output_prefix(bad)


def test_a_saved_still_becomes_a_receipt_and_one_input_copy(host: _Host) -> None:
    payload = _png()
    saved = host.save(payload)
    taken = host.take()
    digest = hashlib.sha256(payload).hexdigest()
    assert taken.locator == f"h3-context/stills/{digest}.png"
    assert taken.receipt.image_digest == f"sha256:{digest}"
    assert (taken.receipt.byte_length, taken.receipt.width, taken.receipt.height) == (
        len(payload),
        864,
        480,
    )
    assert (taken.receipt.proposal_id, taken.receipt.recipe_key) == (
        host.proposal.proposal_id,
        host.recipe.key,
    )
    assert [path.read_bytes() for path in host.input_files()] == [payload]
    # The user's own output file is left where the host put it.
    assert saved.read_bytes() == payload


def test_the_receipt_is_the_one_adoption_accepts(host: _Host) -> None:
    host.save(_png())
    adopted = adopt_reference_still(
        _waiting_for(host.proposal, host.recipe), host.recipe, host.take().receipt
    )
    assert adopted.execution.card is not None
    assert adopted.execution.card.state is CardStateV1.READY


def test_taking_it_again_never_rewrites_the_input_copy(host: _Host) -> None:
    # A rewritten file is a new file to the Start check, even with the same bytes.
    host.save(_png())
    first = host.take()
    (copy,) = host.input_files()
    before = copy.stat()
    assert host.take() == first
    after = copy.stat()
    assert (after.st_ino, after.st_mtime_ns) == (before.st_ino, before.st_mtime_ns)


def test_the_subfolder_a_windows_host_reports_is_the_same_folder(host: _Host) -> None:
    host.save(_png())
    taken = host.take(subfolder=_SUBFOLDER.replace("/", "\\"))
    assert taken.receipt.width == 864


@pytest.mark.parametrize(
    "changes",
    [
        {"subfolder": "h3-context/stills/still_ffffffffffffffff"},
        {"subfolder": "h3-context/stills"},
        {"subfolder": f"{_SUBFOLDER}/../{_OPERATION}"},
        {"subfolder": ""},
        {"filename": "other_00001_.png"},
        {"filename": "still_00001_.webp"},
        {"filename": "../still_00001_.png"},
        {"filename": "still_00001_.png:stream"},
    ],
    ids=repr,
)
def test_a_file_this_run_did_not_save_is_refused(host: _Host, changes: dict[str, str]) -> None:
    host.save(_png())
    host.save(_png(), subfolder="h3-context/stills/still_ffffffffffffffff")
    _refused(host, "reference_still_output_foreign", **changes)


def test_a_second_output_in_the_run_folder_is_refused(host: _Host) -> None:
    host.save(_png())
    host.save(_png(), name="still_00002_.png")
    _refused(host, "reference_still_output_foreign")


def _corrupted_crc() -> bytes:
    payload = bytearray(_png())
    payload[-13] ^= 0xFF  # inside the last IDAT checksum
    return bytes(payload)


@pytest.mark.parametrize(
    "payload",
    [
        b"",
        b"not a picture",
        _png()[:-1],
        _png()[:60],
        _png() + b"extra",
        _corrupted_crc(),
        _png(480, 864),
        _png(864, 481),
        _png()[:33] + _chunk(b"IEND", b""),
    ],
    ids=[
        "empty",
        "text",
        "cut_by_one_byte",
        "cut_early",
        "trailing_bytes",
        "bad_checksum",
        "turned",
        "taller",
        "no_pixels",
    ],
)
def test_anything_but_one_whole_picture_of_the_frozen_size_is_refused(
    host: _Host, payload: bytes
) -> None:
    host.save(payload)
    _refused(host, "reference_still_output_invalid")


def test_an_oversized_file_is_refused(host: _Host, monkeypatch: pytest.MonkeyPatch) -> None:
    payload = _png()
    host.save(payload)
    monkeypatch.setattr(store_module, "MAX_REFERENCE_STILL_BYTES", len(payload) - 1)
    _refused(host, "reference_still_output_unsafe")


def test_a_missing_file_is_refused(host: _Host) -> None:
    _refused(host, "reference_still_output_unsafe")


def test_a_file_with_a_second_name_is_refused(host: _Host, tmp_path: Path) -> None:
    saved = host.save(_png())
    os.link(saved, tmp_path / "second_name.png")
    _refused(host, "reference_still_output_unsafe")


def test_a_linked_file_is_refused(host: _Host, tmp_path: Path) -> None:
    elsewhere = tmp_path / "elsewhere.png"
    elsewhere.write_bytes(_png())
    folder = host.output.joinpath(*_SUBFOLDER.split("/"))
    folder.mkdir(parents=True)
    try:
        (folder / _NAME).symlink_to(elsewhere)
    except OSError:
        pytest.skip("this account cannot create symbolic links")
    _refused(host, "reference_still_output_unsafe")


def test_an_input_copy_that_holds_other_bytes_is_refused_and_kept(host: _Host) -> None:
    payload = _png()
    host.save(payload)
    folder = host.input / "h3-context" / "stills"
    folder.mkdir(parents=True)
    occupied = folder / f"{hashlib.sha256(payload).hexdigest()}.png"
    occupied.write_bytes(b"someone else's file")
    with pytest.raises(ReferenceStillError) as raised:
        host.take()
    assert raised.value.code == "reference_still_card_unavailable"
    assert occupied.read_bytes() == b"someone else's file"


def test_a_recipe_for_other_words_is_refused(host: _Host) -> None:
    host.save(_png())
    other = _recipe_for(_approved("A blue boat leaves the harbour."))
    _refused(host, "reference_still_source_changed", recipe=other)


@pytest.mark.parametrize(
    ("side", "code"),
    [("output", "reference_still_output_unsafe"), ("input", "reference_still_card_unavailable")],
)
def test_a_folder_that_is_a_junction_is_refused(
    host: _Host, tmp_path: Path, side: str, code: str
) -> None:
    winapi = pytest.importorskip("_winapi")  # directory junctions exist on Windows only
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    if side == "output":
        (elsewhere / _NAME).write_bytes(_png())
        junction = host.output.joinpath(*_SUBFOLDER.split("/"))
    else:
        host.save(_png())
        junction = host.input / "h3-context" / "stills"
    junction.parent.mkdir(parents=True)
    winapi.CreateJunction(str(elsewhere), str(junction))
    try:
        with pytest.raises(ReferenceStillError) as raised:
            host.take()
        assert raised.value.code == code
        assert [path.name for path in elsewhere.iterdir()] == ([_NAME] if side == "output" else [])
    finally:
        os.rmdir(junction)  # removes the link only
