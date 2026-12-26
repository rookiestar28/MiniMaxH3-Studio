"""The arithmetic of a generated transition between two touching clips of the main track.

Pure: no I/O, no tensors, no clock. The service calls the same builder in ``check``, ``begin`` and
``complete``, so what is checked and what is done cannot differ. Finish calls the check of the move
on the pictures it made.
"""

from __future__ import annotations

import math
import unicodedata
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from fractions import Fraction
from typing import Final, Literal

from .composition_contract import (
    MAX_ASSETS,
    MAX_CLIPS,
    MAX_LANDMARKS,
    ClipAudio,
    CompositionClip,
    Crop,
    Effect,
    PublicAsset,
    Rational,
    TimingLandmark,
    Transform2D,
    Transition,
    resolve_composition,
)
from .errors import ContractValidationError
from .m26_assembly import SEAM_SMOOTH_S1_MILLI_BELOW
from .nle_authoring_contract import (
    NleAuthoringState,
    create_nle_authoring_state,
    materialize_render_snapshot,
)
from .seam_observation import (
    JUMP_RATIO_FLOOR,
    SEAM_WINDOW_FRAMES,
    SeamObservationError,
    frame_differences,
    jump_ratio,
    median,
)
from .sequence_continuation import PIN_FRAMES, PIN_SAMPLES, SAMPLE_RATE
from .timeline_authoring import NleCommand, NleCommandKind, apply_nle_command

#: Pictures of one generation, of each window, and of the part that is kept between the two windows.
GENERATED_FRAMES: Final = 158
WINDOW_FRAMES: Final = PIN_FRAMES
KEPT_FRAMES: Final = GENERATED_FRAMES - 2 * WINDOW_FRAMES
KEPT_START: Final = WINDOW_FRAMES
KEPT_STOP: Final = KEPT_START + KEPT_FRAMES
#: The editor composes at this rate; a window's and a clip's pictures are counted in it.
OUTPUT_FPS: Final = 24
#: The same in samples of the generation's 32 kHz sound.
WINDOW_SAMPLES: Final = PIN_SAMPLES
KEPT_SAMPLE_START: Final = WINDOW_SAMPLES
KEPT_SAMPLES: Final = KEPT_FRAMES * SAMPLE_RATE // OUTPUT_FPS
#: The join fade: pictures, and samples (5 ms), on the kept side of each join.
FADE_FRAMES: Final = 8
FADE_SAMPLES: Final = 160
#: The check of the move reads gray pictures area-averaged to this width, as the study did.
CHECK_WIDTH: Final = 96
#: A side without sound gets this fade on the new clip.
SILENT_SIDE_FADE_FRAMES: Final = 12
#: A clip description, in code points after trimming.
DESCRIPTION_MIN: Final = 3
DESCRIPTION_MAX: Final = 120

_MAIN_TRACK_KIND: Final = "primary_video"
_NO_CROP: Final = Crop(0, 0, 0, 0)
_NO_TRANSITION: Final = Transition("none", 0)
_PROVISIONAL_ASSET_ID: Final = "transition-provisional"
_GROUP: Final = 32
_SCALE_MAX_BP: Final = 80_000
_CANVAS_MULTIPLE: Final = 32
_CANVAS_SHORT_EDGE: Final = 768
_CANVAS_MAX_PIXELS: Final = 768 * 1344

#: ECMAScript's WhiteSpace and LineTerminator: what ``String.prototype.trim`` trims.
_TRIMMED: Final = (
    "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_WHIP_PAN_TEXT: Final = (
    "One continuous shot without any cut or dissolve. The shot starts on {left}. The camera then "
    "whips quickly to the right, everything streaks past in heavy motion blur, and the camera "
    "settles on {right}. A fast whoosh during the camera move, then the natural sound of the new "
    "place."
)
_KEEP_GOING_TEXT: Final = (
    "One continuous shot without any cut. The camera stays where it is and the action of the first "
    "picture simply goes on into the last picture, with the natural sound of the place."
)

Movement = Literal["whip_pan", "keep_going"]
Side = Literal["left", "right"]


class ClipTransitionError(ValueError):
    """A closed refusal: ``code`` is a code of section 6 of the plan."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True, slots=True)
class ClipSize:
    """A source's shown picture size. The editor state holds none; the source binding does."""

    width: int
    height: int
    square_pixels: bool


@dataclass(frozen=True, slots=True)
class CutSide:
    """One of the two clips as the cut sees it."""

    clip_id: str
    asset_id: str
    #: Seconds in the source at the cut: where the left clip ends, where the right clip starts.
    source_time: Fraction
    enabled: bool
    crop: Crop
    transform: Transform2D
    opacity_bp: int
    blend: str
    effect: Effect
    audio: ClipAudio
    size: ClipSize
    #: The source has embedded sound the editor can play.
    bound_sound: bool


@dataclass(frozen=True, slots=True)
class TransitionCut:
    """The cut a transition is made for. Two equal values are the same cut, unchanged."""

    track_id: str
    time_frame: int
    left: CutSide
    right: CutSide


@dataclass(frozen=True, slots=True)
class WindowPictures:
    """What one window is read from."""

    asset_id: str
    #: The 39 source picture indices the renderer shows for the 39 output frames at the cut.
    source_frames: tuple[int, ...]
    #: Seconds in the source at which the sound of the window starts; ``None`` for a silent side.
    sound_start: Fraction | None


@dataclass(frozen=True, slots=True)
class CutNotes:
    """What the control says before the start."""

    removes_transition: bool
    removes_fade_out: bool
    removes_fade_in: bool
    #: Locked tracks that hold clips after the cut; they stay where they are.
    locked_tracks_after: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Placement:
    """The commands of one transaction, in order, and the state they lead to."""

    commands: tuple[NleCommand, ...]
    state: NleAuthoringState


@dataclass(frozen=True, slots=True)
class CheckResult:
    """The check of the move. ``worst_milli`` is ``None`` when a measure could not be computed."""

    connects: bool
    worst_milli: int | None


def _end(clip: CompositionClip) -> int:
    return clip.start_frame + clip.duration_frames


def _silent(side: CutSide) -> bool:
    return side.audio.muted or not side.bound_sound


def _side(
    clip: CompositionClip,
    asset: PublicAsset,
    size: ClipSize,
    *,
    at_end: bool,
) -> CutSide:
    base = next(
        (item for item in asset.landmarks if item.frame_index == clip.source_start_frame), None
    )
    if base is None or asset.source_time_base is None:
        raise ClipTransitionError("transition_clip_unsupported")
    source_time = Fraction(base.pts) * Fraction(
        asset.source_time_base.num, asset.source_time_base.den
    )
    if at_end:
        source_time += Fraction(clip.duration_frames, OUTPUT_FPS)
    return CutSide(
        clip_id=clip.clip_id,
        asset_id=asset.asset_id,
        source_time=source_time,
        enabled=clip.enabled,
        crop=clip.crop,
        transform=clip.transform,
        opacity_bp=clip.opacity_bp,
        blend=clip.blend,
        effect=clip.effect,
        audio=clip.audio,
        size=size,
        bound_sound=asset.embedded_audio == "present_bound",
    )


def read_cut(
    state: NleAuthoringState,
    left_clip_id: str,
    right_clip_id: str,
    sizes: Mapping[str, ClipSize],
) -> TransitionCut:
    """The cut between two enabled video clips that touch on the main track; ``sizes`` by asset id.

    Raises ``transition_clip_unsupported`` for any other pair (the control is not shown for one)
    and for clips that differ in size, pixel shape, crop, transform, opacity, blend or effect, or
    are rotated, cropped or of non-square pixels; ``transition_track_locked``;
    ``transition_clip_too_short`` when a clip shows fewer than 39 pictures.
    """
    clips = {clip.clip_id: clip for clip in state.clips}
    left, right = clips.get(left_clip_id), clips.get(right_clip_id)
    if left is None or right is None or left.track_id != right.track_id:
        raise ClipTransitionError("transition_clip_unsupported")
    track = next(item for item in state.tracks if item.track_id == left.track_id)
    assets = {asset.asset_id: asset for asset in state.assets}
    left_asset = assets.get(left.asset_id or "")
    right_asset = assets.get(right.asset_id or "")
    if (
        track.kind != _MAIN_TRACK_KIND
        or not track.enabled
        or not (left.enabled and right.enabled)
        or _end(left) != right.start_frame
        or left_asset is None
        or right_asset is None
        or left_asset.kind != "video"
        or right_asset.kind != "video"
    ):
        raise ClipTransitionError("transition_clip_unsupported")
    if track.locked:
        raise ClipTransitionError("transition_track_locked")
    if min(left.duration_frames, right.duration_frames) < WINDOW_FRAMES:
        raise ClipTransitionError("transition_clip_too_short")
    left_size = sizes.get(left_asset.asset_id)
    right_size = sizes.get(right_asset.asset_id)
    if (
        left_size is None
        or left_size != right_size
        or not left_size.square_pixels
        or left.crop != _NO_CROP
        or right.crop != _NO_CROP
        or left.transform.rotation_mdeg != 0
        or left.transform != right.transform
        or left.opacity_bp != right.opacity_bp
        or left.blend != right.blend
        or left.effect != right.effect
    ):
        raise ClipTransitionError("transition_clip_unsupported")
    cut = TransitionCut(
        track_id=track.track_id,
        time_frame=right.start_frame,
        left=_side(left, left_asset, left_size, at_end=True),
        right=_side(right, right_asset, left_size, at_end=False),
    )
    placed_transform(cut, generation_size(left_size))
    return cut


def generation_size(size: ClipSize) -> tuple[int, int]:
    """The H3 canvas for clips of ``size``.

    Both edges are multiples of 32, and the area is at most the clips' and at most 1344x768.
    """
    area = size.width * size.height
    if (
        size.width % _CANVAS_MULTIPLE == 0
        and size.height % _CANVAS_MULTIPLE == 0
        and area <= _CANVAS_MAX_PIXELS
    ):
        return size.width, size.height
    cap = min(area, _CANVAS_MAX_PIXELS)
    ratio = size.width / size.height
    # The host's own canvas rule (768 short edge, rounded to 32 per axis), under the clips' area.
    width = _CANVAS_SHORT_EDGE * max(ratio, 1.0)
    height = _CANVAS_SHORT_EDGE / min(ratio, 1.0)
    if width * height > cap:
        factor = math.sqrt(cap / (width * height))
        width, height = width * factor, height * factor
    w = max(_CANVAS_MULTIPLE, round(width / _CANVAS_MULTIPLE) * _CANVAS_MULTIPLE)
    h = max(_CANVAS_MULTIPLE, round(height / _CANVAS_MULTIPLE) * _CANVAS_MULTIPLE)
    while w * h > cap and max(w, h) > _CANVAS_MULTIPLE:
        smaller = [
            (abs(math.log(edge_w / edge_h / ratio)), edge_w, edge_h)
            for edge_w, edge_h in ((w - _CANVAS_MULTIPLE, h), (w, h - _CANVAS_MULTIPLE))
            if edge_w >= _CANVAS_MULTIPLE and edge_h >= _CANVAS_MULTIPLE
        ]
        _, w, h = min(smaller)
    return w, h


def placed_transform(cut: TransitionCut, generated: tuple[int, int]) -> Transform2D:
    """The neighbours' transform, scaled so a ``generated`` picture takes their exact rectangle.

    Raises ``transition_clip_unsupported`` when a scale is outside the contract's range.
    """
    size, transform = cut.left.size, cut.left.transform
    scales = []
    for native, scale_bp, edge in (
        (size.width, transform.scale_x_bp, generated[0]),
        (size.height, transform.scale_y_bp, generated[1]),
    ):
        # The renderer's own rounding, for the neighbour and then for the new clip.
        shown = max(1, (native * scale_bp + 5_000) // 10_000)
        bp = (10_000 * shown + edge // 2) // edge
        if not 1 <= bp <= _SCALE_MAX_BP or (edge * bp + 5_000) // 10_000 != shown:
            raise ClipTransitionError("transition_clip_unsupported")
        scales.append(bp)
    return replace(transform, scale_x_bp=scales[0], scale_y_bp=scales[1])


def new_clip_audio(cut: TransitionCut) -> ClipAudio:
    """The sound rule of the new clip.

    Muted when both sides are silent; else the sounding side's gain (the mean of two) and a
    12-picture fade on a silent side.
    """
    left, right = cut.left, cut.right
    if _silent(left) and _silent(right):
        return ClipAudio(0, True, 0, 0)
    if _silent(left):
        return ClipAudio(right.audio.gain_mb, False, SILENT_SIDE_FADE_FRAMES, 0)
    if _silent(right):
        return ClipAudio(left.audio.gain_mb, False, 0, SILENT_SIDE_FADE_FRAMES)
    return ClipAudio((left.audio.gain_mb + right.audio.gain_mb) // 2, False, 0, 0)


def window_pictures(state: NleAuthoringState, cut: TransitionCut, side: Side) -> WindowPictures:
    """The pictures and the sound start of one window, by the renderer's own mapping.

    Raises ``transition_clip_unsupported`` when the renderer cannot resolve the edit, also when
    the cause is a clip elsewhere in it.
    """
    part = cut.left if side == "left" else cut.right
    first = cut.time_frame - WINDOW_FRAMES if side == "left" else cut.time_frame
    frames = []
    try:
        snapshot = materialize_render_snapshot(state)
        if snapshot is None:
            raise ClipTransitionError("transition_clip_unsupported")
        for frame in range(first, first + WINDOW_FRAMES):
            layer = next(
                (
                    item
                    for item in resolve_composition(snapshot, frame).layers
                    if item.clip_id == part.clip_id
                ),
                None,
            )
            if layer is None or layer.source_frame is None:
                raise ClipTransitionError("transition_clip_unsupported")
            frames.append(layer.source_frame)
    except ContractValidationError:
        raise ClipTransitionError("transition_clip_unsupported") from None
    sound_start = None
    if not _silent(part):
        sound_start = part.source_time
        if side == "left":
            sound_start -= Fraction(WINDOW_FRAMES, OUTPUT_FPS)
    return WindowPictures(part.asset_id, tuple(frames), sound_start)


def cut_notes(state: NleAuthoringState, cut: TransitionCut) -> CutNotes:
    """What is removed at the cut and which locked tracks do not move."""
    right = next(clip for clip in state.clips if clip.clip_id == cut.right.clip_id)
    locked = {track.track_id for track in state.tracks if track.locked}
    return CutNotes(
        removes_transition=right.transition.kind != "none",
        removes_fade_out=cut.left.audio.fade_out_frames > 0,
        removes_fade_in=cut.right.audio.fade_in_frames > 0,
        locked_tracks_after=tuple(
            sorted(
                {
                    clip.track_id
                    for clip in state.clips
                    if clip.track_id in locked and clip.start_frame >= cut.time_frame
                }
            )
        ),
    )


def _set_audio(clip_id: str, audio: ClipAudio) -> NleCommand:
    return NleCommand(NleCommandKind.SET_CLIP_AUDIO, {"clip_id": clip_id, **audio.to_wire()})


def _cleared_at_cut(
    state: NleAuthoringState, cut: TransitionCut
) -> tuple[list[NleCommand], dict[str, CompositionClip]]:
    """Step 1: what the cut carries is removed. Also the clips as they are expected afterwards."""
    expected = {clip.clip_id: clip for clip in state.clips}
    commands: list[NleCommand] = []
    right = expected[cut.right.clip_id]
    if right.transition.kind != "none":
        commands.append(
            NleCommand(
                NleCommandKind.SET_TRANSITION,
                {"clip_id": right.clip_id, "transition": _NO_TRANSITION.to_wire()},
            )
        )
        expected[right.clip_id] = replace(right, transition=_NO_TRANSITION)
    left, right = expected[cut.left.clip_id], expected[cut.right.clip_id]
    for clip, audio in (
        (left, replace(left.audio, fade_out_frames=0)),
        (right, replace(right.audio, fade_in_frames=0)),
    ):
        if audio != clip.audio:
            commands.append(_set_audio(clip.clip_id, audio))
            expected[clip.clip_id] = replace(clip, audio=audio)
    return commands, expected


def _groups(followers: Sequence[CompositionClip]) -> list[NleCommand]:
    """One ``move_group`` for each 32 of ``followers``, in the order given."""
    return [
        NleCommand(
            NleCommandKind.MOVE_GROUP,
            {
                "clip_ids": [clip.clip_id for clip in followers[start : start + _GROUP]],
                "delta_frames": KEPT_FRAMES,
                "target_track_ids": [clip.track_id for clip in followers[start : start + _GROUP]],
            },
        )
        for start in range(0, len(followers), _GROUP)
    ]


def _orders(
    state: NleAuthoringState, cut: TransitionCut, clip: CompositionClip
) -> list[Callable[[], list[NleCommand]]]:
    """The orders of step 2, in the order they are tried."""
    order = {track.track_id: track.order for track in state.tracks}
    unlocked = [track.track_id for track in state.tracks if not track.locked]
    moving = [item for item in state.clips if item.track_id in unlocked]
    across = [item for item in moving if item.start_frame < cut.time_frame < _end(item)]
    followers = sorted(
        (item for item in moving if item.start_frame >= cut.time_frame),
        key=lambda item: (-item.start_frame, order[item.track_id], item.clip_id),
    )
    insert = NleCommand(NleCommandKind.INSERT_ASSET_CLIP, {"clip": clip.to_wire()})
    orders: list[Callable[[], list[NleCommand]]] = []
    if not across:
        orders.append(
            lambda: [
                NleCommand(
                    NleCommandKind.INSERT_RANGE,
                    {"clip": clip.to_wire(), "scope_track_ids": unlocked},
                )
            ]
        )
    orders.append(lambda: [*_groups(followers), insert])
    return orders


def _apply(state: NleAuthoringState, commands: Sequence[NleCommand]) -> NleAuthoringState | None:
    current = state
    try:
        for command in commands:
            result = apply_nle_command(current, command).snapshot
            if not isinstance(result, NleAuthoringState):
                raise AssertionError("an editor command changed the kind of its state")
            current = result
    except ContractValidationError:
        return None
    return current


def plan_placement(
    state: NleAuthoringState,
    cut: TransitionCut,
    *,
    asset_id: str,
    clip_id: str,
    generated: tuple[int, int],
) -> Placement:
    """The transaction that puts the 80-picture clip of ``asset_id`` at the cut.

    The asset is already in ``state``. ``cut`` is the cut of this ``state``; the caller compares
    ``read_cut`` with the cut of ``begin``.
    Raises ``transition_timeline_full`` or ``transition_placement_unavailable``.
    """
    cleared, expected = _cleared_at_cut(state, cut)
    locked = {track.track_id for track in state.tracks if track.locked}
    followers = {
        clip.clip_id
        for clip in state.clips
        if clip.track_id not in locked and clip.start_frame >= cut.time_frame
    }
    for follower in followers:
        moved = expected[follower]
        expected[follower] = replace(moved, start_frame=moved.start_frame + KEPT_FRAMES)
    end = max([cut.time_frame + KEPT_FRAMES, *(_end(clip) for clip in expected.values())])
    if len(state.clips) >= MAX_CLIPS or end > state.edit_capacity_frames:
        raise ClipTransitionError("transition_timeline_full")
    new_clip = CompositionClip(
        clip_id=clip_id,
        asset_id=asset_id,
        track_id=cut.track_id,
        start_frame=cut.time_frame,
        duration_frames=KEPT_FRAMES,
        source_start_frame=0,
        enabled=True,
        transform=placed_transform(cut, generated),
        crop=_NO_CROP,
        opacity_bp=cut.left.opacity_bp,
        blend=cut.left.blend,
        text=None,
        transition=_NO_TRANSITION,
        effect=cut.left.effect,
        audio=new_clip_audio(cut),
    )
    # CRITICAL: every command's result is validated on its own, so an order whose end state is valid
    # can still be refused. Each order is tried on the state itself; none is assumed to work.
    for order in _orders(state, cut, new_clip):
        commands = [*cleared, *order()]
        after = _apply(state, commands)
        if after is None:
            continue
        others = {clip.clip_id: clip for clip in after.clips if clip.clip_id != clip_id}
        # A command list that changed anything else is a defect of the order, not a result.
        if others == expected and len(after.clips) == len(expected) + 1:
            return Placement(tuple(commands), after)
    raise ClipTransitionError("transition_placement_unavailable")


def dry_run_placement(
    state: NleAuthoringState,
    cut: TransitionCut,
    *,
    clip_id: str,
    generated: tuple[int, int],
) -> Placement:
    """``plan_placement`` on a copy that holds a provisional 80-picture source with sound.

    Also raises ``transition_source_limit`` when the editor has no room for one more source of 80
    pictures. The limit of three videos in the list is the caller's: the state does not hold it.
    """
    if (
        len(state.assets) >= MAX_ASSETS
        or sum(len(asset.landmarks) for asset in state.assets) + KEPT_FRAMES > MAX_LANDMARKS
    ):
        raise ClipTransitionError("transition_source_limit")
    model = next(asset for asset in state.assets if asset.asset_id == cut.left.asset_id)
    provisional = replace(
        model,
        asset_id=_PROVISIONAL_ASSET_ID,
        source_time_base=Rational(1, OUTPUT_FPS),
        source_frame_count=KEPT_FRAMES,
        source_sample_count=KEPT_FRAMES * 2_000,
        embedded_audio="present_bound",
        landmarks=tuple(TimingLandmark(index, index, index, 1) for index in range(KEPT_FRAMES)),
    )
    try:
        copy = create_nle_authoring_state(
            project_id=state.project_id,
            workspace_handle=state.workspace_handle,
            workspace_revision=state.workspace_revision,
            timeline_revision=state.timeline_revision,
            edit_capacity_frames=state.edit_capacity_frames,
            assets=(*state.assets, provisional),
            tracks=state.tracks,
            clips=state.clips,
            audio_extension=state.audio_extension,
            blockers=state.blockers,
        )
    except ContractValidationError:
        raise ClipTransitionError("transition_placement_unavailable") from None
    return plan_placement(
        copy, cut, asset_id=_PROVISIONAL_ASSET_ID, clip_id=clip_id, generated=generated
    )


def description(value: object) -> str:
    """One trimmed description of 3 to 120 code points, else ``transition_text_invalid``.

    Refused: any code point of category Cc, Zl or Zp, a lone surrogate, ``<`` and ``>``. Trimmed:
    what ECMAScript ``String.prototype.trim`` trims, so that the browser counts the same text.
    """
    if isinstance(value, str):
        text = value.strip(_TRIMMED)
        if DESCRIPTION_MIN <= len(text) <= DESCRIPTION_MAX and not any(
            char in "<>" or unicodedata.category(char) in ("Cc", "Cs", "Zl", "Zp") for char in text
        ):
            return text
    raise ClipTransitionError("transition_text_invalid")


def prompt_text(movement: Movement, first: str | None, second: str | None) -> str:
    """The studied text: the whip-pan template with both descriptions, or the keep-going text."""
    if movement == "keep_going":
        return _KEEP_GOING_TEXT
    if movement == "whip_pan":
        return _WHIP_PAN_TEXT.format(left=description(first), right=description(second))
    raise ClipTransitionError("transition_text_invalid")


def local_cut_ratio(steps: Sequence[float]) -> float:
    """The largest step over the median of the three steps on each side of it, floored as S1 is."""
    return max(
        value
        / max(median([*steps[max(0, at - 3) : at], *steps[at + 1 : at + 4]]), JUMP_RATIO_FLOOR)
        for at, value in enumerate(steps)
    )


def check_move(
    left_tail: Sequence[bytes], kept: Sequence[bytes], right_head: Sequence[bytes]
) -> CheckResult:
    """Both joins by S1 and the kept pictures by ``local_cut_ratio``.

    All are 8-bit luma pictures of one size.
    ``left_tail`` and ``right_head`` are the 12 given pictures next to each join.
    """
    try:
        values = (
            jump_ratio(left_tail, kept[:SEAM_WINDOW_FRAMES]),
            jump_ratio(kept[-SEAM_WINDOW_FRAMES:], right_head),
            local_cut_ratio(frame_differences(kept)),
        )
    except SeamObservationError:
        return CheckResult(False, None)
    worst = max(round(value * 1000) for value in values)
    return CheckResult(worst < SEAM_SMOOTH_S1_MILLI_BELOW, worst)


def better_try(first: CheckResult, second: CheckResult) -> Literal[1, 2]:
    """The try with the smaller worst value; one without a value loses, a tie goes to the second."""
    if first.worst_milli is None:
        return 2
    if second.worst_milli is None:
        return 1
    return 1 if first.worst_milli < second.worst_milli else 2


__all__ = [
    "CHECK_WIDTH",
    "DESCRIPTION_MAX",
    "DESCRIPTION_MIN",
    "FADE_FRAMES",
    "FADE_SAMPLES",
    "GENERATED_FRAMES",
    "KEPT_FRAMES",
    "KEPT_SAMPLES",
    "KEPT_SAMPLE_START",
    "KEPT_START",
    "KEPT_STOP",
    "OUTPUT_FPS",
    "SILENT_SIDE_FADE_FRAMES",
    "WINDOW_FRAMES",
    "WINDOW_SAMPLES",
    "CheckResult",
    "ClipSize",
    "ClipTransitionError",
    "CutNotes",
    "CutSide",
    "Movement",
    "Placement",
    "Side",
    "TransitionCut",
    "WindowPictures",
    "better_try",
    "check_move",
    "cut_notes",
    "description",
    "dry_run_placement",
    "generation_size",
    "local_cut_ratio",
    "new_clip_audio",
    "placed_transform",
    "plan_placement",
    "prompt_text",
    "read_cut",
    "window_pictures",
]
