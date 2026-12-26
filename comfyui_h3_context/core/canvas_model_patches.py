"""The model patches a user put on the canvas, carried beside the canvas values.

A longer video is built from the official template, so a node the user added to the canvas takes
part only when this record carries it. The allowlist is closed: a LoRA that changes the model
only, and the MiniMax sigma shift. Anything else is refused by the browser before the first
segment is queued, never skipped.

The backend never opens a LoRA file. A name is opaque text that it checks for shape, holds on the
authorization and echoes to the same browser, which checks it against the host's own list.
"""

from __future__ import annotations

import re
import struct
import unicodedata
from dataclasses import dataclass
from typing import ClassVar

from .canonical import binary64_token, canonical_bytes
from .errors import CanonicalizationError

MAX_CANVAS_MODEL_PATCHES = 4
# The canonical UTF-8 size of the whole encoded list. Both ends measure the same bytes: this
# module's `canonical_bytes` of `model_patches_to_wire`, and the browser's `JSON.stringify` of the
# same rows in the same key order.
CANVAS_MODEL_PATCHES_BUDGET_BYTES = 5_000
# The browser's own bound for one host list entry, counted in UTF-16 code units.
MAX_PATCH_NAME_UNITS = 4_096
LORA_STRENGTH_BOUNDS = (-100.0, 100.0)
SIGMA_SHIFT_BOUNDS = (0.01, 100.0)

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_URL_SCHEME = re.compile(r"[A-Za-z][A-Za-z0-9+.\-]*:")
_BINARY64_TOKEN = re.compile(r"[0-9a-f]{16}\Z")


class CanvasModelPatchError(ValueError):
    """A closed refusal; the message never carries a name or a value."""


def is_carriable_patch_name(value: object) -> bool:
    """Whether ``value`` is a host-shaped relative file name that this record can carry unchanged.

    The first rules are the browser's ``safeInventoryEntry`` (officialAssetResolution.ts), ported
    one for one so both ends accept and refuse the same names. The last two say what the browser
    rule leaves open: a name must survive the canonical encoder byte for byte.

    CRITICAL: the length is counted in UTF-16 code units, as the browser's ``String.length``
    counts it. ``len()`` counts code points, so a name of 2,049 astral characters is 2,049 long
    here and 4,098 long there; counting code points would accept on one end what the other
    refuses.

    CRITICAL: a lone surrogate cannot be encoded as UTF-8, and a name that is not in Unicode
    normalization form C is rewritten by ``canonical_bytes``. Either would let the authorization's
    bytes differ from the name the browser holds, so the name is refused instead of changed.
    """

    if type(value) is not str:
        return False
    if any(0xD800 <= ord(character) <= 0xDFFF for character in value):
        return False
    if not 1 <= len(value.encode("utf-16-le")) // 2 <= MAX_PATCH_NAME_UNITS:
        return False
    if _CONTROL.search(value) is not None:
        return False
    if value.startswith(("/", "\\")) or _URL_SCHEME.match(value) is not None:
        return False
    for segment in value.replace("\\", "/").split("/"):
        if segment in ("", ".", "..") or ":" in segment:
            return False
    return unicodedata.normalize("NFC", value) == value


def _token_value(token: object) -> float:
    if type(token) is not str or _BINARY64_TOKEN.fullmatch(token) is None:
        raise CanvasModelPatchError("model_patches")
    return float(struct.unpack(">d", bytes.fromhex(token))[0])


def _within(value: object, bounds: tuple[float, float]) -> bool:
    # A NaN fails both comparisons, and a bool or an int is not a float.
    return type(value) is float and bounds[0] <= value <= bounds[1]


@dataclass(frozen=True, slots=True)
class LoraPatchV1:
    """``LoraLoaderModelOnly``: one LoRA file at one strength."""

    KIND: ClassVar[str] = "lora"
    lora_name: str
    strength_model: float

    def __post_init__(self) -> None:
        if not is_carriable_patch_name(self.lora_name) or not _within(
            self.strength_model, LORA_STRENGTH_BOUNDS
        ):
            raise CanvasModelPatchError("model_patches")

    def to_wire(self) -> dict[str, object]:
        return {
            "kind": self.KIND,
            "lora_name": self.lora_name,
            "strength_model": binary64_token(self.strength_model),
        }

    @classmethod
    def from_wire(cls, raw: dict[str, object]) -> LoraPatchV1:
        if set(raw) != {"kind", "lora_name", "strength_model"}:
            raise CanvasModelPatchError("model_patches")
        name = raw["lora_name"]
        if type(name) is not str:
            raise CanvasModelPatchError("model_patches")
        return cls(lora_name=name, strength_model=_token_value(raw["strength_model"]))


@dataclass(frozen=True, slots=True)
class SigmaShiftPatchV1:
    """``MiniMaxH3SigmaShift``: the video and the audio shift of the sampling schedule."""

    KIND: ClassVar[str] = "sigma_shift"
    shift_video: float
    shift_audio: float

    def __post_init__(self) -> None:
        if not _within(self.shift_video, SIGMA_SHIFT_BOUNDS) or not _within(
            self.shift_audio, SIGMA_SHIFT_BOUNDS
        ):
            raise CanvasModelPatchError("model_patches")

    def to_wire(self) -> dict[str, object]:
        return {
            "kind": self.KIND,
            "shift_audio": binary64_token(self.shift_audio),
            "shift_video": binary64_token(self.shift_video),
        }

    @classmethod
    def from_wire(cls, raw: dict[str, object]) -> SigmaShiftPatchV1:
        if set(raw) != {"kind", "shift_audio", "shift_video"}:
            raise CanvasModelPatchError("model_patches")
        return cls(
            shift_video=_token_value(raw["shift_video"]),
            shift_audio=_token_value(raw["shift_audio"]),
        )


ModelPatchV1 = LoraPatchV1 | SigmaShiftPatchV1
_ROW_TYPES: dict[object, type[LoraPatchV1] | type[SigmaShiftPatchV1]] = {
    LoraPatchV1.KIND: LoraPatchV1,
    SigmaShiftPatchV1.KIND: SigmaShiftPatchV1,
}


def model_patches_to_wire(patches: tuple[ModelPatchV1, ...]) -> list[dict[str, object]]:
    return [patch.to_wire() for patch in patches]


def model_patches_from_wire(raw: object) -> tuple[ModelPatchV1, ...]:
    """Decode the closed list: one to four rows, each of a known kind, inside the byte budget."""

    if type(raw) is not list or not 1 <= len(raw) <= MAX_CANVAS_MODEL_PATCHES:
        raise CanvasModelPatchError("model_patches")
    rows: list[ModelPatchV1] = []
    for entry in raw:
        if type(entry) is not dict:
            raise CanvasModelPatchError("model_patches")
        row_type = _ROW_TYPES.get(entry.get("kind"))
        if row_type is None:
            raise CanvasModelPatchError("model_patches")
        rows.append(row_type.from_wire(entry))
    return tuple(rows)


def check_model_patches(patches: object, scheduler_patches: object) -> None:
    """Refuse a list that is not one to four typed rows inside the budget, or a bad prefix count.

    ``scheduler_patches`` is the number of leading patches that the canvas's scheduler also passes
    through (0 to the length of the list). The writer points the scheduler at the output of that
    patch, so a count above the list would name a node that does not exist.
    """

    if (
        type(patches) is not tuple
        or not 1 <= len(patches) <= MAX_CANVAS_MODEL_PATCHES
        or any(type(row) not in (LoraPatchV1, SigmaShiftPatchV1) for row in patches)
        or type(scheduler_patches) is not int
        or not 0 <= scheduler_patches <= len(patches)
    ):
        raise CanvasModelPatchError("model_patches")
    try:
        size = len(canonical_bytes(model_patches_to_wire(patches)))
    except CanonicalizationError as exc:
        raise CanvasModelPatchError("model_patches") from exc
    if size > CANVAS_MODEL_PATCHES_BUDGET_BYTES:
        raise CanvasModelPatchError("model_patches")


__all__ = [
    "CANVAS_MODEL_PATCHES_BUDGET_BYTES",
    "CanvasModelPatchError",
    "LORA_STRENGTH_BOUNDS",
    "LoraPatchV1",
    "MAX_CANVAS_MODEL_PATCHES",
    "MAX_PATCH_NAME_UNITS",
    "ModelPatchV1",
    "SIGMA_SHIFT_BOUNDS",
    "SigmaShiftPatchV1",
    "check_model_patches",
    "is_carriable_patch_name",
    "model_patches_from_wire",
    "model_patches_to_wire",
]
