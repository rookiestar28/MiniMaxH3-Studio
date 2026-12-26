"""The wire of a generated clip transition: four requests, their answers and the refusal table.

Pure and locator-free. The browser names the open editor, two clips, an operation and, for a
finished try, the name ComfyUI reported; no path, media fact or window content crosses. Both ends
are held to ``tests/fixtures/clip_transition_wire_v1.json``.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Final

ROUTE: Final = "/h3-context/v1/authoring/clip-transition"
REQUEST_SCHEMA: Final = "h3.context.clip_transition.request.v1"
ANSWER_SCHEMA: Final = "h3.context.clip_transition.answer.v1"
MAX_REQUEST_BYTES: Final = 8_192

MOVEMENTS: Final = ("whip_pan", "keep_going")
#: Raw length bound only. The rule of a description (3 to 120 code points, no markup) is
#: ``core/clip_transition.description``'s.
MAX_DESCRIPTION_RAW: Final = 1_024
MAX_STEPS: Final = 100
TRIES: Final = (1, 2)
#: What became of keeping the video in kept media.
RETAINED: Final = ("kept", "off", "full", "unavailable")
#: Why a finished video was admitted but not placed.
NOT_PLACED: Final = ("cut_changed", "timeline_full", "placement_unavailable")
#: Whether another transition is open, as ``check`` answers it.
OTHER: Final = ("none", "running", "waiting")
#: The fixed part of every run: the settings of the study's graph.
RUN_SETTINGS: Final = MappingProxyType(
    {"frames": 158, "frame_rate": 24, "sampler_name": "euler", "scheduler": "simple", "denoise": 1}
)

#: ``code -> (HTTP status, the page may ask the same again)``. A code not listed here never leaves
#: the server.
REFUSALS: Final[Mapping[str, tuple[int, bool]]] = MappingProxyType(
    {
        # Section 6 of the feature's conditions.
        "transition_track_locked": (409, False),
        "transition_clip_too_short": (422, False),
        "transition_clip_unsupported": (422, False),
        "transition_text_invalid": (422, False),
        # On ``complete`` the operation stays open: the user makes room, then places it.
        "transition_source_limit": (409, True),
        "transition_timeline_full": (409, False),
        "transition_placement_unavailable": (409, False),
        "transition_host_unsupported": (503, False),
        "transition_output_refused": (422, False),
        "transition_superseded": (409, False),
        "transition_over": (410, False),
        "transition_stale": (409, False),
        # Media tools and the window reader, under the names they already have.
        "media_tools_unavailable": (503, False),
        "source_unavailable": (503, False),
        "reference_container_unsupported": (422, False),
        "reference_codec_unsupported": (422, False),
        "opening_source_colour_unsupported": (422, False),
        "opening_source_too_short": (422, False),
        "input_too_large": (413, False),
        "decode_failed": (422, False),
        # The editor, under the names the import of a Production result already has.
        "request_invalid": (400, False),
        "workspace_busy": (423, True),
        "authoring_gone": (410, False),
        "source_stale": (409, False),
        "render_sources_unavailable": (422, False),
        "capacity": (429, False),
        "internal_invariant": (500, False),
    }
)

_EDITOR: Final = re.compile(r"authoring-[0-9a-f]{32}\Z")
_IDENTIFIER: Final = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z")
_OPERATION: Final = re.compile(r"transition-[0-9a-f]{32}\Z")
_KEYS: Final = {
    "check": ("authoring_workspace_handle", "left_clip_id", "right_clip_id"),
    "begin": (
        "authoring_workspace_handle",
        "left_clip_id",
        "right_clip_id",
        "movement",
        "first_description",
        "second_description",
        "fast_generation",
        "steps",
    ),
    "complete": ("authoring_workspace_handle", "operation_id", "try", "output"),
    "cancel": ("authoring_workspace_handle", "operation_id"),
}


class ClipTransitionRequestError(ValueError):
    """The request is not one of the four closed shapes. The message never carries a value."""

    def __init__(self) -> None:
        super().__init__("request_invalid")
        self.code = "request_invalid"


@dataclass(frozen=True, slots=True)
class CheckRequest:
    authoring_workspace_handle: str
    left_clip_id: str
    right_clip_id: str


@dataclass(frozen=True, slots=True)
class BeginRequest:
    authoring_workspace_handle: str
    left_clip_id: str
    right_clip_id: str
    movement: str
    # IMPORTANT: the descriptions are the user's words; they stay out of ``repr`` and of every log.
    first_description: str | None = field(repr=False)
    second_description: str | None = field(repr=False)
    fast_generation: bool
    steps: int


@dataclass(frozen=True, slots=True)
class SavedOutput:
    """The name ComfyUI reported for a try's video. Only the store's folder rule trusts it."""

    filename: str
    subfolder: str


@dataclass(frozen=True, slots=True)
class CompleteRequest:
    authoring_workspace_handle: str
    operation_id: str
    attempt: int
    #: ``None`` when the try ended without a video, whatever the reason.
    output: SavedOutput | None


@dataclass(frozen=True, slots=True)
class CancelRequest:
    authoring_workspace_handle: str
    operation_id: str


ClipTransitionRequest = CheckRequest | BeginRequest | CompleteRequest | CancelRequest


def _require(condition: object) -> None:
    if not condition:
        raise ClipTransitionRequestError()


def _named(value: object, pattern: re.Pattern[str]) -> str:
    _require(type(value) is str and pattern.fullmatch(value) is not None)
    return str(value)


def _pairs(values: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in values:
        _require(key not in result)
        result[key] = value
    return result


def _reject_constant(_: str) -> object:
    raise ClipTransitionRequestError()


def _description(value: object, movement: str) -> str | None:
    if movement == "keep_going":
        _require(value is None)
        return None
    _require(type(value) is str and len(value) <= MAX_DESCRIPTION_RAW)
    return str(value)


def _output(value: object) -> SavedOutput | None:
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {"filename", "subfolder"}:
        raise ClipTransitionRequestError()
    filename, subfolder = value["filename"], value["subfolder"]
    for text, lowest in ((filename, 1), (subfolder, 0)):
        _require(type(text) is str and lowest <= len(text) <= 255 and text.isprintable())
    return SavedOutput(str(filename), str(subfolder))


def decode_request(payload: bytes) -> ClipTransitionRequest:
    """One of the four requests, or ``ClipTransitionRequestError``."""

    _require(type(payload) is bytes and 0 < len(payload) <= MAX_REQUEST_BYTES)
    try:
        value = json.loads(
            payload.decode("utf-8", errors="strict"),
            object_pairs_hook=_pairs,
            parse_constant=_reject_constant,
        )
    except (UnicodeError, json.JSONDecodeError, RecursionError):
        raise ClipTransitionRequestError() from None
    _require(isinstance(value, dict) and value.get("schema") == REQUEST_SCHEMA)
    action = value.get("action")
    _require(type(action) is str and action in _KEYS)
    _require(set(value) == {"schema", "action", *_KEYS[action]})
    editor = _named(value["authoring_workspace_handle"], _EDITOR)
    if action in ("check", "begin"):
        left = _named(value["left_clip_id"], _IDENTIFIER)
        right = _named(value["right_clip_id"], _IDENTIFIER)
        _require(left != right)
        if action == "check":
            return CheckRequest(editor, left, right)
        movement = value["movement"]
        _require(type(movement) is str and movement in MOVEMENTS)
        fast, steps = value["fast_generation"], value["steps"]
        _require(type(fast) is bool and type(steps) is int and 1 <= steps <= MAX_STEPS)
        return BeginRequest(
            editor,
            left,
            right,
            movement,
            _description(value["first_description"], movement),
            _description(value["second_description"], movement),
            fast,
            steps,
        )
    operation = _named(value["operation_id"], _OPERATION)
    if action == "cancel":
        return CancelRequest(editor, operation)
    attempt = value["try"]
    _require(type(attempt) is int and attempt in TRIES)
    return CompleteRequest(editor, operation, attempt, _output(value["output"]))


def _answer(outcome: str, **members: object) -> dict[str, object]:
    return {"schema": ANSWER_SCHEMA, "outcome": outcome, **members}


def eligible_answer(
    *,
    width: int,
    height: int,
    smaller: bool,
    removes_transition: bool,
    removes_fade_out: bool,
    removes_fade_in: bool,
    locked_tracks_after: Sequence[str],
    other: str,
) -> dict[str, object]:
    """``check``: the cut can carry a transition, and what the control has to say first."""

    _require(other in OTHER)
    return _answer(
        "eligible",
        width=width,
        height=height,
        smaller=smaller,
        removes_transition=removes_transition,
        removes_fade_out=removes_fade_out,
        removes_fade_in=removes_fade_in,
        locked_tracks_after=list(locked_tracks_after),
        other=other,
    )


def run_answer(
    *,
    operation_id: str,
    attempt: int,
    output_prefix: str,
    text: str,
    noise_seed: int,
    width: int,
    height: int,
    fast_generation: bool,
    steps: int,
    left_handle: str,
    left_has_sound: bool,
    right_handle: str,
    right_has_sound: bool,
    capture_handle: str,
) -> dict[str, object]:
    """A try to queue: the answer of ``begin``, and of ``complete`` for a second try."""

    _require(attempt in TRIES)
    return _answer(
        "run",
        run={
            "operation_id": operation_id,
            "try": attempt,
            "output_prefix": output_prefix,
            "text": text,
            "noise_seed": noise_seed,
            "width": width,
            "height": height,
            **RUN_SETTINGS,
            "fast_generation": fast_generation,
            "steps": steps,
            "left": {"handle": left_handle, "has_sound": left_has_sound},
            "right": {"handle": right_handle, "has_sound": right_has_sound},
            "capture_handle": capture_handle,
        },
    )


def placed_answer(
    *, operation_id: str, connects: bool, asset_id: str, clip_id: str, retained: str
) -> dict[str, object]:
    _require(retained in RETAINED)
    return _answer(
        "placed",
        operation_id=operation_id,
        connects=connects,
        asset_id=asset_id,
        clip_id=clip_id,
        retained=retained,
    )


def not_placed_answer(
    *, operation_id: str, connects: bool, asset_id: str, reason: str, retained: str
) -> dict[str, object]:
    """The video is in the list, but the cut is no longer the one it was made for."""

    _require(reason in NOT_PLACED and retained in RETAINED)
    return _answer(
        "not_placed",
        operation_id=operation_id,
        connects=connects,
        asset_id=asset_id,
        reason=reason,
        retained=retained,
    )


def ended_answer(operation_id: str) -> dict[str, object]:
    """The first try ended without a video: nothing is placed and the operation is over."""

    return _answer("ended", operation_id=operation_id)


def cancelled_answer(operation_id: str) -> dict[str, object]:
    return _answer("cancelled", operation_id=operation_id)


def refused_answer(code: str) -> tuple[int, dict[str, object]]:
    """The HTTP status and body of a refusal. An unlisted code is ``internal_invariant``."""

    named = code if code in REFUSALS else "internal_invariant"
    return REFUSALS[named][0], _answer("refused", code=named)


__all__ = [
    "ANSWER_SCHEMA",
    "MAX_DESCRIPTION_RAW",
    "MAX_REQUEST_BYTES",
    "MAX_STEPS",
    "MOVEMENTS",
    "NOT_PLACED",
    "OTHER",
    "REFUSALS",
    "REQUEST_SCHEMA",
    "RETAINED",
    "ROUTE",
    "RUN_SETTINGS",
    "TRIES",
    "BeginRequest",
    "CancelRequest",
    "CheckRequest",
    "ClipTransitionRequest",
    "ClipTransitionRequestError",
    "CompleteRequest",
    "SavedOutput",
    "cancelled_answer",
    "decode_request",
    "eligible_answer",
    "ended_answer",
    "not_placed_answer",
    "placed_answer",
    "refused_answer",
    "run_answer",
]
