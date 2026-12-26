"""Take the picture a reference-still run saved, and keep a copy where the segments load it.

The browser queues the still and reports where the host saved it. Nothing in that report is trusted:
the backend names the run's folder itself, reads the one plain file in it, checks that it is a whole
picture of the frozen size, and copies it once under the host's input folder.
"""

from __future__ import annotations

import hashlib
import os
import re
import threading
import zlib
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from ..core.production_storyboard import SegmentationProposalV3
from ..core.reference_still import (
    MAX_REFERENCE_STILL_BYTES,
    STILL_FROZEN_SETTINGS,
    ReferenceStillError,
    ReferenceStillReceiptV1,
    ReferenceStillRecipeV1,
    ReferenceStillTextV1,
    require_adopted_still,
)
from ..core.safe_paths import UnsafePathError, ensure_directory, validate_directory
from .posix_filesystem_qualifier import secure_private_directory
from .segment_artifact_store import ArtifactStoreError, _read_regular_bytes, _write_new_file

#: One folder under the host's output root, and the same one under its input root.
_STILL_FOLDER: Final = ("h3-context", "stills")
_STILL_STEM: Final = "still"
_OPERATION_ID: Final = re.compile(r"[a-z0-9][a-z0-9_]{15,63}\Z")
# The host's image sink numbers its files: ``<stem>_00001_.png``.
_SAVED_NAME: Final = re.compile(rf"{_STILL_STEM}_[0-9]{{5}}_\.png\Z")
_CARD_NAME: Final = re.compile(r"[0-9a-f]{64}\.png\Z")
_PNG_SIGNATURE: Final = b"\x89PNG\r\n\x1a\n"

#: How many pictures' text digests the process remembers; the oldest is dropped first.
MAX_TEXT_DIGEST_HINTS: Final = 64
# IMPORTANT: one registry per process, shared by every store, because the planning service adopts a
# picture through its store and the managed service later checks it through another. It holds
# digests only, never the user's subject text, and what it says is only a hint: the receipt that is
# rebuilt from it must still equal the adopted card's fingerprint, so a wrong or missing entry can
# only make a check refuse, never pass. Do not trust it on its own, and do not put any text in it.
_TEXT_DIGEST_HINTS: Final[OrderedDict[str, str]] = OrderedDict()
_TEXT_DIGEST_LOCK: Final = threading.Lock()


def _remember_text_digest(image_digest: str, still_text_digest: str) -> None:
    with _TEXT_DIGEST_LOCK:
        _TEXT_DIGEST_HINTS.pop(image_digest, None)
        _TEXT_DIGEST_HINTS[image_digest] = still_text_digest
        while len(_TEXT_DIGEST_HINTS) > MAX_TEXT_DIGEST_HINTS:
            _TEXT_DIGEST_HINTS.popitem(last=False)


def _text_digest_hint(image_digest: str) -> str | None:
    with _TEXT_DIGEST_LOCK:
        return _TEXT_DIGEST_HINTS.get(image_digest)


@dataclass(frozen=True, slots=True)
class ReferenceStillCardFileV1:
    """The adopted picture: what was measured, and its locator under the host's input root."""

    receipt: ReferenceStillReceiptV1
    locator: str


def reference_still_output_prefix(operation_id: str) -> str:
    """The save prefix of one still run, which no other run shares."""

    if type(operation_id) is not str or not _OPERATION_ID.match(operation_id):
        raise ReferenceStillError("reference_still_operation")
    return "/".join((*_STILL_FOLDER, operation_id, _STILL_STEM))


def _whole_png_size(payload: bytes) -> tuple[int, int] | None:
    """Width and height if ``payload`` is one complete PNG: every chunk intact, nothing after it."""

    if not payload.startswith(_PNG_SIGNATURE):
        return None
    offset = len(_PNG_SIGNATURE)
    size: tuple[int, int] | None = None
    has_pixels = False
    while offset + 12 <= len(payload):
        length = int.from_bytes(payload[offset : offset + 4], "big")
        end = offset + 12 + length
        if end > len(payload):
            return None
        body = payload[offset + 4 : end - 4]
        if zlib.crc32(body) != int.from_bytes(payload[end - 4 : end], "big"):
            return None
        kind = body[:4]
        if size is None:
            if kind != b"IHDR" or length != 13:
                return None
            size = (int.from_bytes(body[4:8], "big"), int.from_bytes(body[8:12], "big"))
        elif kind == b"IDAT":
            has_pixels = True
        elif kind == b"IEND":
            return size if has_pixels and not length and end == len(payload) else None
        offset = end
    return None


class ReferenceStillStore:
    """Reads a still from the host's output folder and publishes it under its input folder."""

    def __init__(
        self,
        *,
        output_root_factory: Callable[[], Path],
        input_root_factory: Callable[[], Path],
    ) -> None:
        self._output_root_factory = output_root_factory
        self._input_root_factory = input_root_factory

    def take(
        self,
        *,
        operation_id: str,
        filename: str,
        subfolder: str,
        still: ReferenceStillTextV1,
        recipe: ReferenceStillRecipeV1,
    ) -> ReferenceStillCardFileV1:
        """The card file of run ``operation_id``, from the output the browser reports for it."""

        if recipe.still_text_digest != still.text_digest:
            raise ReferenceStillError("reference_still_source_changed")
        payload = self._read_saved(operation_id, filename, subfolder)
        size = _whole_png_size(payload)
        if size != (STILL_FROZEN_SETTINGS["width"], STILL_FROZEN_SETTINGS["height"]):
            raise ReferenceStillError("reference_still_output_invalid")
        digest = hashlib.sha256(payload).hexdigest()
        receipt = ReferenceStillReceiptV1(
            proposal_id=still.proposal_id,
            proposal_revision=still.proposal_revision,
            still_text_digest=still.text_digest,
            recipe_key=recipe.key,
            image_digest=f"sha256:{digest}",
            byte_length=len(payload),
            width=size[0],
            height=size[1],
        )
        card_file = ReferenceStillCardFileV1(receipt, self._publish(f"{digest}.png", payload))
        # After the picture is checked and published, so a refused file leaves no hint.
        _remember_text_digest(receipt.image_digest, receipt.still_text_digest)
        return card_file

    def require_adopted(self, proposal: SegmentationProposalV3, locator: str) -> None:
        """Refuse unless ``locator`` is the input copy of the picture ``proposal`` adopted."""

        parts = tuple(locator.replace("\\", "/").split("/"))
        if parts[:-1] != _STILL_FOLDER or not _CARD_NAME.match(parts[-1]):
            raise ReferenceStillError("reference_still_not_adopted")
        try:
            root = validate_directory(self._input_root_factory())
            payload = _read_regular_bytes(
                root.joinpath(*parts), maximum_bytes=MAX_REFERENCE_STILL_BYTES
            )
        except (UnsafePathError, ArtifactStoreError, OSError) as exc:
            raise ReferenceStillError("reference_still_card_unavailable") from exc
        size = _whole_png_size(payload)
        if size != (STILL_FROZEN_SETTINGS["width"], STILL_FROZEN_SETTINGS["height"]):
            raise ReferenceStillError("reference_still_not_adopted")
        image_digest = f"sha256:{hashlib.sha256(payload).hexdigest()}"
        require_adopted_still(
            proposal,
            image_digest=image_digest,
            byte_length=len(payload),
            width=size[0],
            height=size[1],
            still_text_digest=_text_digest_hint(image_digest),
        )

    def _read_saved(self, operation_id: str, filename: str, subfolder: str) -> bytes:
        folder_parts = reference_still_output_prefix(operation_id).split("/")[:-1]
        # A Windows host reports the folder with backslashes. The comparison is exact after that,
        # so a stale or another run's file never matches, however its path is spelled.
        if (
            type(subfolder) is not str
            or type(filename) is not str
            or subfolder.replace("\\", "/") != "/".join(folder_parts)
            or not _SAVED_NAME.match(filename)
        ):
            raise ReferenceStillError("reference_still_output_foreign")
        try:
            folder = validate_directory(self._output_root_factory()).joinpath(*folder_parts)
            names = os.listdir(validate_directory(folder))
            if names and names != [filename]:
                raise ReferenceStillError("reference_still_output_foreign")
            payload = _read_regular_bytes(
                folder / filename, maximum_bytes=MAX_REFERENCE_STILL_BYTES
            )
        except (UnsafePathError, ArtifactStoreError, OSError) as exc:
            raise ReferenceStillError("reference_still_output_unsafe") from exc
        return payload

    def _publish(self, name: str, payload: bytes) -> str:
        try:
            root = validate_directory(self._input_root_factory())
            folder = root.joinpath(*_STILL_FOLDER)
            # IMPORTANT: the writer below leases this folder, and the lease refuses any group
            # write. Only the write bits go: other programs may read ComfyUI's input folder.
            secure_private_directory(folder, create=True, keep_reading=True)
            target = ensure_directory(folder) / name
            # CRITICAL: written once, never replaced. The Start check fingerprints the input file's
            # identity, so rewriting even the same bytes would refuse a sequence that is already
            # using this card.
            if not os.path.lexists(target):
                _write_new_file(target, payload)
            held = _read_regular_bytes(target, maximum_bytes=MAX_REFERENCE_STILL_BYTES)
        except (UnsafePathError, ArtifactStoreError, OSError) as exc:
            raise ReferenceStillError("reference_still_card_unavailable") from exc
        if held != payload:
            raise ReferenceStillError("reference_still_card_unavailable")
        return "/".join((*_STILL_FOLDER, name))


__all__ = [
    "ReferenceStillCardFileV1",
    "ReferenceStillStore",
    "reference_still_output_prefix",
]
