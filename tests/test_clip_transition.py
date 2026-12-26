"""The arithmetic of a generated transition between two clips (``core/clip_transition``)."""

from __future__ import annotations

import copy
import json
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from comfyui_h3_context.adapters.authoring_render_graph import _placement_geometry
from comfyui_h3_context.core import clip_transition as transition
from comfyui_h3_context.core.composition_contract import (
    Crop,
    Transform2D,
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from comfyui_h3_context.core.nle_authoring_contract import (
    NleAuthoringState,
    create_nle_authoring_state,
)
from comfyui_h3_context.core.timeline_authoring import (
    NleCommand,
    NleCommandKind,
    apply_nle_command,
)

FIXTURE = Path(__file__).parent / "fixtures" / "m25_10_composition_contract_v1.json"
PRIMARY = "track-primary"
OVERLAY = "track-video"
TEXT = "track-text"
SOURCE_FRAMES = 400
SIZE = transition.ClipSize(1344, 768, True)
SIZES = {"vid-primary": SIZE}
TRANSFORM = {
    "anchor_x_bp": 5_000,
    "anchor_y_bp": 5_000,
    "position_x_bp": 0,
    "position_y_bp": 0,
    "scale_x_bp": 10_000,
    "scale_y_bp": 10_000,
    "rotation_mdeg": 0,
}
TURNED = {**TRANSFORM, "rotation_mdeg": 1_000}
CROPPED = {"left_bp": 500, "top_bp": 0, "right_bp": 0, "bottom_bp": 0}


def _document() -> dict[str, Any]:
    document: dict[str, Any] = json.loads(FIXTURE.read_text(encoding="utf-8"))["snapshot"]
    return document


def _clip(
    clip_id: str,
    track: str,
    start: int,
    duration: int,
    *,
    source_start: int = 0,
    audio: dict[str, Any] | None = None,
    **changes: Any,
) -> dict[str, Any]:
    templates = {
        PRIMARY: "clip-main",
        OVERLAY: "clip-video-overlay",
        TEXT: "clip-title",
    }
    clip: dict[str, Any] = copy.deepcopy(
        next(item for item in _document()["clips"] if item["clip_id"] == templates[track])
    )
    clip.update(
        clip_id=clip_id,
        start_frame=start,
        duration_frames=duration,
        source_start_frame=source_start,
        transition={"kind": "none", "duration_frames": 0},
    )
    clip.pop("audio", None)
    if audio is not None:
        clip["audio"] = audio
    clip.update(changes)
    return clip


def _audio(
    gain: int = 0, *, muted: bool = False, fade_in: int = 0, fade_out: int = 0
) -> dict[str, Any]:
    return {
        "gain_mb": gain,
        "muted": muted,
        "fade_in_frames": fade_in,
        "fade_out_frames": fade_out,
    }


def _state(
    clips: list[dict[str, Any]],
    *,
    locked: tuple[str, ...] = (),
    rate: tuple[int, int] = (12_288, 512),
) -> NleAuthoringState:
    """``rate`` is each video source's time base denominator and ticks for each picture."""
    den, ticks = rate
    wire = _document()
    for asset in wire["assets"]:
        if asset["kind"] != "video":
            continue
        asset["source_frame_count"] = SOURCE_FRAMES
        if asset["source_sample_count"] is not None:
            asset["source_sample_count"] = SOURCE_FRAMES * 2_000
        asset["source_time_base"] = {"num": 1, "den": den}
        asset["landmarks"] = [
            {"frame_index": i, "pts": i * ticks, "dts": i * ticks, "duration_ticks": ticks}
            for i in range(SOURCE_FRAMES)
        ]
    for track in wire["tracks"]:
        track["locked"] = track["track_id"] in locked
    wire["clips"] = sorted(
        clips,
        key=lambda item: (
            next(t["order"] for t in wire["tracks"] if t["track_id"] == item["track_id"]),
            item["start_frame"],
            item["clip_id"],
        ),
    )
    wire["output"]["duration_frames"] = max(
        item["start_frame"] + item["duration_frames"] for item in clips
    )
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    snapshot = decode_public_snapshot(wire)
    return create_nle_authoring_state(
        project_id=snapshot.project_id,
        workspace_handle=snapshot.workspace_handle,
        workspace_revision=snapshot.workspace_revision,
        timeline_revision=snapshot.timeline_revision,
        edit_capacity_frames=3_600,
        assets=snapshot.assets,
        tracks=snapshot.tracks,
        clips=snapshot.clips,
        audio_extension=snapshot.audio_extension,
        blockers=snapshot.blockers,
    )


def _pair(**right: Any) -> list[dict[str, Any]]:
    return [_clip("left", PRIMARY, 0, 100), _clip("right", PRIMARY, 100, 120, **right)]


def _cut(state: NleAuthoringState) -> transition.TransitionCut:
    return transition.read_cut(state, "left", "right", SIZES)


def _by_id(state: NleAuthoringState) -> dict[str, Any]:
    return {clip.clip_id: clip for clip in state.clips}


def _place(state: NleAuthoringState) -> transition.Placement:
    return transition.dry_run_placement(state, _cut(state), clip_id="made", generated=(1344, 768))


def _kinds(placement: transition.Placement) -> list[NleCommandKind]:
    return [command.kind for command in placement.commands]


def _code(action: Any) -> str:
    with pytest.raises(transition.ClipTransitionError) as raised:
        action()
    return raised.value.code


@pytest.mark.parametrize(
    ("clips", "locked", "code"),
    [
        (
            [_clip("left", PRIMARY, 0, 100), _clip("right", PRIMARY, 101, 120)],
            (),
            "clip_unsupported",
        ),
        ([_clip("left", PRIMARY, 0, 38), _clip("right", PRIMARY, 38, 120)], (), "clip_too_short"),
        ([_clip("left", PRIMARY, 0, 100), _clip("right", PRIMARY, 100, 38)], (), "clip_too_short"),
        (_pair(), (PRIMARY,), "track_locked"),
        (_pair(opacity_bp=9_000), (), "clip_unsupported"),
        (_pair(enabled=False), (), "clip_unsupported"),
        (
            [
                _clip("left", PRIMARY, 0, 100, transform=TURNED),
                _clip("right", PRIMARY, 100, 120, transform=TURNED),
            ],
            (),
            "clip_unsupported",
        ),
        (
            [
                _clip("left", PRIMARY, 0, 100, crop=CROPPED),
                _clip("right", PRIMARY, 100, 120, crop=CROPPED),
            ],
            (),
            "clip_unsupported",
        ),
    ],
)
def test_a_pair_that_is_not_a_usable_cut_is_refused(
    clips: list[dict[str, Any]], locked: tuple[str, ...], code: str
) -> None:
    state = _state(clips, locked=locked)
    assert _code(lambda: _cut(state)) == f"transition_{code}"


def test_clips_of_two_sizes_or_of_non_square_pixels_are_refused() -> None:
    state = _state(_pair())
    for sizes in ({}, {"vid-primary": transition.ClipSize(1344, 768, False)}):
        assert (
            _code(lambda sizes=sizes: transition.read_cut(state, "left", "right", sizes))
            == "transition_clip_unsupported"
        )


def test_a_scale_outside_the_contract_is_refused() -> None:
    large = {**TRANSFORM, "scale_x_bp": 80_000, "scale_y_bp": 80_000}
    state = _state(
        [
            _clip("left", PRIMARY, 0, 100, transform=large),
            _clip("right", PRIMARY, 100, 120, transform=large),
        ]
    )
    sizes = {"vid-primary": transition.ClipSize(3_840, 2_160, True)}
    assert (
        _code(lambda: transition.read_cut(state, "left", "right", sizes))
        == "transition_clip_unsupported"
    )


def test_a_cut_is_unchanged_by_a_trim_at_the_far_end_and_changed_by_one_at_the_cut() -> None:
    before = _cut(_state(_pair()))
    far = _state(
        [_clip("left", PRIMARY, 10, 90, source_start=10), _clip("right", PRIMARY, 100, 80)]
    )
    near = _state(
        [_clip("left", PRIMARY, 0, 100), _clip("right", PRIMARY, 100, 120, source_start=1)]
    )
    assert _cut(far) == before
    assert _cut(near) != before


@pytest.mark.parametrize(
    ("clip", "canvas"),
    [
        ((1344, 768), (1344, 768)),
        ((768, 1344), (768, 1344)),
        ((960, 960), (960, 960)),
        ((1920, 1080), (1344, 768)),
        ((1080, 1920), (768, 1344)),
        ((1280, 720), (1280, 704)),
        ((640, 360), (640, 352)),
    ],
)
def test_the_generation_size_is_the_h3_canvas_of_the_clips_shape(
    clip: tuple[int, int], canvas: tuple[int, int]
) -> None:
    assert transition.generation_size(transition.ClipSize(*clip, True)) == canvas


def test_every_generation_size_is_on_the_grid_and_inside_both_areas() -> None:
    for width in range(256, 3_841, 106):
        for height in range(256, 2_161, 74):
            w, h = transition.generation_size(transition.ClipSize(width, height, True))
            assert w % 32 == 0 and h % 32 == 0
            assert w * h <= min(width * height, 768 * 1344)


@pytest.mark.parametrize("scale", [10_000, 5_000, 13_333])
def test_the_renderer_rounding_gives_the_new_clip_the_neighbours_rectangle(scale: int) -> None:
    crop = Crop(0, 0, 0, 0)
    transform = Transform2D(5_000, 5_000, 0, 0, scale, scale, 0)
    for width in range(256, 3_841, 106):
        for height in range(256, 2_161, 74):
            size = transition.ClipSize(width, height, True)
            generated = transition.generation_size(size)
            side = SimpleNamespace(size=size, transform=transform)
            placed = transition.placed_transform(cast(Any, SimpleNamespace(left=side)), generated)
            before = cast(Any, SimpleNamespace(crop=crop, transform=transform))
            after = cast(Any, SimpleNamespace(crop=crop, transform=placed))
            old = _placement_geometry(before, width, height)
            new = _placement_geometry(after, *generated)
            assert new[4:] == old[4:], (width, height, generated)


@pytest.mark.parametrize(
    ("left", "right", "expected"),
    [
        (_audio(-600), _audio(-200), (-400, False, 0, 0)),
        (_audio(muted=True), _audio(-200), (-200, False, 12, 0)),
        (_audio(-600), _audio(muted=True), (-600, False, 0, 12)),
        (_audio(muted=True), _audio(muted=True), (0, True, 0, 0)),
    ],
)
def test_the_sound_rule_of_the_new_clip(
    left: dict[str, Any], right: dict[str, Any], expected: tuple[int, bool, int, int]
) -> None:
    state = _state(
        [
            _clip("left", PRIMARY, 0, 100, audio=left),
            _clip("right", PRIMARY, 100, 120, audio=right),
        ]
    )
    sound = transition.new_clip_audio(_cut(state))
    assert (sound.gain_mb, sound.muted, sound.fade_in_frames, sound.fade_out_frames) == expected


def test_muting_a_clip_at_the_cut_makes_it_another_cut() -> None:
    made_for = _cut(_state(_pair()))
    muted = _cut(_state(_pair(audio=_audio(muted=True))))

    assert muted.right.audio.muted and not made_for.right.audio.muted
    # The placement compares the whole cut, so a transition made for the first is not placed.
    assert muted != made_for


def test_the_windows_are_the_pictures_shown_at_the_cut_and_a_silent_side_has_no_sound() -> None:
    state = _state(
        [
            _clip("left", PRIMARY, 0, 50, source_start=10),
            _clip("right", PRIMARY, 50, 60, source_start=5, audio=_audio(muted=True)),
        ]
    )
    cut = _cut(state)
    left = transition.window_pictures(state, cut, "left")
    right = transition.window_pictures(state, cut, "right")
    assert left.source_frames == tuple(range(21, 60))
    assert right.source_frames == tuple(range(5, 44))
    assert left.sound_start == Fraction(21, 24)
    assert right.sound_start is None


@pytest.mark.parametrize(
    ("rate", "left", "right", "right_sound"),
    [
        (
            (30, 1),
            tuple(k * 5 // 4 for k in range(9, 48)),
            tuple(10 + k * 5 // 4 for k in range(39)),
            Fraction(10, 30),
        ),
        (
            (24_000, 1_001),
            tuple(k * 1_000 // 1_001 for k in range(9, 48)),
            tuple(10 + k * 1_000 // 1_001 for k in range(39)),
            Fraction(10 * 1_001, 24_000),
        ),
    ],
    ids=["30 fps", "23.976 fps"],
)
def test_a_window_of_another_rate_follows_the_renderers_time_mapping(
    rate: tuple[int, int],
    left: tuple[int, ...],
    right: tuple[int, ...],
    right_sound: Fraction,
) -> None:
    state = _state(
        [_clip("left", PRIMARY, 0, 48), _clip("right", PRIMARY, 48, 60, source_start=10)],
        rate=rate,
    )
    cut = _cut(state)
    first = transition.window_pictures(state, cut, "left")
    second = transition.window_pictures(state, cut, "right")
    assert (first.source_frames, first.sound_start) == (left, Fraction(9, 24))
    assert (second.source_frames, second.sound_start) == (right, right_sound)


def test_without_a_clip_across_the_cut_one_insert_moves_everything() -> None:
    state = _state([*_pair(), _clip("later", TEXT, 130, 40)])
    placement = _place(state)
    clips = _by_id(placement.state)
    assert _kinds(placement) == [NleCommandKind.INSERT_RANGE]
    assert (clips["made"].start_frame, clips["made"].duration_frames) == (100, 80)
    assert (clips["right"].start_frame, clips["later"].start_frame) == (180, 210)
    assert clips["left"].start_frame == 0


def test_a_clip_across_the_cut_stays_and_the_others_move_as_one_group() -> None:
    state = _state([*_pair(), _clip("across", TEXT, 60, 80), _clip("later", TEXT, 200, 30)])
    placement = _place(state)
    clips = _by_id(placement.state)
    assert _kinds(placement) == [NleCommandKind.MOVE_GROUP, NleCommandKind.INSERT_ASSET_CLIP]
    assert (clips["across"].start_frame, clips["later"].start_frame) == (60, 280)


@pytest.mark.parametrize("kind", ["cross_dissolve_v1", "wipe_from_left_v1"])
def test_a_later_transition_keeps_its_lower_clip_although_another_clip_lies_across(
    kind: str,
) -> None:
    state = _state(
        [
            *_pair(),
            _clip("across", OVERLAY, 60, 80),
            _clip("fading", OVERLAY, 150, 70, transition={"kind": kind, "duration_frames": 60}),
        ]
    )
    clips = _by_id(_place(state).state)
    assert (clips["right"].start_frame, clips["fading"].start_frame) == (180, 230)


def test_a_dissolve_on_a_locked_track_with_a_clip_across_the_cut_is_refused() -> None:
    held = _clip(
        "held",
        OVERLAY,
        110,
        70,
        transition={"kind": "cross_dissolve_v1", "duration_frames": 30},
    )
    clips = [*_pair(), held]
    assert "made" in _by_id(_place(_state(clips, locked=(OVERLAY,))).state)
    across = _state([*clips, _clip("across", TEXT, 60, 80)], locked=(OVERLAY,))
    assert _code(lambda: _place(across)) == "transition_placement_unavailable"


def test_an_order_that_changes_anything_else_is_not_taken(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    state = _state([*_pair(), _clip("later", TEXT, 130, 40)])
    orders = transition._orders
    nudge = NleCommand(
        NleCommandKind.MOVE_GROUP,
        {"clip_ids": ["later"], "delta_frames": 1, "target_track_ids": [TEXT]},
    )

    def spoiled(*args: Any) -> list[Any]:
        first = orders(*args)[0]
        return [lambda: [*first(), nudge]]

    monkeypatch.setattr(transition, "_orders", spoiled)
    assert _code(lambda: _place(state)) == "transition_placement_unavailable"


def test_a_locked_track_never_moves_and_is_named() -> None:
    state = _state([*_pair(), _clip("held", TEXT, 130, 40)], locked=(TEXT,))
    assert transition.cut_notes(state, _cut(state)).locked_tracks_after == (TEXT,)
    assert _by_id(_place(state).state)["held"].start_frame == 130


@pytest.mark.parametrize("titles", [32, 40])
@pytest.mark.parametrize("across", [False, True])
def test_more_than_32_followers_move_together(across: bool, titles: int) -> None:
    # With the right clip these are 33 and 41 followers.
    later = [_clip(f"title-{i:02d}", TEXT, 220 + 10 * i, 10) for i in range(titles)]
    extra = [_clip("across", OVERLAY, 60, 80)] if across else []
    state = _state([*_pair(), *later, *extra])
    placement = _place(state)
    clips = _by_id(placement.state)
    assert all(clips[row["clip_id"]].start_frame == row["start_frame"] + 80 for row in later)
    if across:
        assert _kinds(placement).count(NleCommandKind.MOVE_GROUP) == 2


def test_the_fades_at_the_cut_are_removed_and_nothing_else_of_the_two_clips() -> None:
    state = _state(
        [
            _clip("left", PRIMARY, 0, 100, audio=_audio(-600, fade_in=6, fade_out=12)),
            _clip("right", PRIMARY, 100, 120, audio=_audio(-600, fade_in=12, fade_out=6)),
        ]
    )
    notes = transition.cut_notes(state, _cut(state))
    assert (notes.removes_fade_out, notes.removes_fade_in, notes.removes_transition) == (
        True,
        True,
        False,
    )
    clips = _by_id(_place(state).state)
    assert (clips["left"].audio.fade_in_frames, clips["left"].audio.fade_out_frames) == (6, 0)
    assert (clips["right"].audio.fade_in_frames, clips["right"].audio.fade_out_frames) == (0, 6)


def test_an_edit_without_room_for_80_pictures_is_refused() -> None:
    full = _state([*_pair(), _clip("late", TEXT, 3_481, 40)])
    assert _code(lambda: _place(full)) == "transition_timeline_full"
    fits = _state([*_pair(), _clip("late", TEXT, 3_480, 40)])
    assert _place(fits).state.content_end_exclusive == 3_600


def test_a_source_list_without_room_for_80_pictures_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    state = _state(_pair())
    held = sum(len(asset.landmarks) for asset in state.assets)
    monkeypatch.setattr(transition, "MAX_LANDMARKS", held + 79)
    assert _code(lambda: _place(state)) == "transition_source_limit"


def test_a_full_media_list_is_refused_as_a_source_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    state = _state(_pair())
    monkeypatch.setattr(transition, "MAX_ASSETS", len(state.assets))
    assert _code(lambda: _place(state)) == "transition_source_limit"


def test_two_parts_of_one_source_are_read_on_both_sides_of_the_cut() -> None:
    state = _state(_pair(source_start=100))
    cut = _cut(state)
    assert transition.window_pictures(state, cut, "left").source_frames == tuple(range(61, 100))
    assert transition.window_pictures(state, cut, "right").source_frames == tuple(range(100, 139))
    assert _by_id(_place(state).state)["right"].start_frame == 180


def test_a_dissolve_and_a_fade_at_the_cut_are_removed_together() -> None:
    state = _state(
        [
            _clip("left", PRIMARY, 0, 100, audio=_audio(-600, fade_out=12)),
            _clip("right", PRIMARY, 100, 120),
            _clip("under", OVERLAY, 90, 40),
        ]
    )
    # A dissolve needs a lower track, so the main track is put above the overlay first.
    for command in (
        NleCommand(NleCommandKind.REORDER_TRACK, {"track_id": OVERLAY, "order": 0}),
        NleCommand(
            NleCommandKind.SET_TRANSITION,
            {
                "clip_id": "right",
                "transition": {"kind": "cross_dissolve_v1", "duration_frames": 12},
            },
        ),
    ):
        applied = apply_nle_command(state, command).snapshot
        assert isinstance(applied, NleAuthoringState)
        state = applied
    notes = transition.cut_notes(state, _cut(state))
    assert (notes.removes_transition, notes.removes_fade_out, notes.removes_fade_in) == (
        True,
        True,
        False,
    )
    clips = _by_id(_place(state).state)
    assert clips["right"].transition.kind == "none" and clips["left"].audio.fade_out_frames == 0
    assert clips["under"].start_frame == 90


def test_a_description_is_one_trimmed_line_counted_in_code_points() -> None:
    assert transition.description("  a tram \u3000") == "a tram"
    assert transition.description("\U0001f600" * 120) == "\U0001f600" * 120
    for value in ("ab", "x" * 121, "a\nb", "a\u2028b", "a<b>c", "\ud800abc", None, 7):
        assert _code(lambda value=value: transition.description(value)) == "transition_text_invalid"


def test_the_prompt_texts_are_the_studied_ones() -> None:
    assert transition.prompt_text("keep_going", None, None) == (
        "One continuous shot without any cut. The camera stays where it is and the action of the "
        "first picture simply goes on into the last picture, with the natural sound of the place."
    )
    assert transition.prompt_text("whip_pan", "a potter", "a tram") == (
        "One continuous shot without any cut or dissolve. The shot starts on a potter. The camera "
        "then whips quickly to the right, everything streaks past in heavy motion blur, and the "
        "camera settles on a tram. A fast whoosh during the camera move, then the natural sound of "
        "the new place."
    )


def _gray(value: int) -> bytes:
    return bytes([value]) * 64


def _ramp(start: int, count: int, step: int = 2) -> list[bytes]:
    return [_gray(start + step * i) for i in range(count)]


def test_the_check_passes_an_even_move_and_names_its_worst_value() -> None:
    result = transition.check_move(_ramp(0, 12), _ramp(24, 80), _ramp(184, 12))
    assert result == transition.CheckResult(True, 1_000)


@pytest.mark.parametrize(
    ("left", "kept", "right"),
    [
        (_ramp(0, 12), _ramp(80, 80, 1), _ramp(160, 12)),
        (_ramp(0, 12), _ramp(24, 80, 1), _ramp(200, 12)),
        (_ramp(0, 12), [*_ramp(24, 40, 1), *_ramp(150, 40, 1)], _ramp(190, 12)),
    ],
    ids=["jump at the left join", "jump at the right join", "cut inside"],
)
def test_the_check_fails_a_jump_or_a_cut(
    left: list[bytes], kept: list[bytes], right: list[bytes]
) -> None:
    result = transition.check_move(left, kept, right)
    assert not result.connects and result.worst_milli is not None and result.worst_milli >= 4_000


def test_a_move_between_two_still_ends_is_no_cut() -> None:
    moving = [_gray(v) for v in (*[10] * 20, *range(12, 92, 2), *[90] * 20)]
    assert transition.check_move([_gray(10)] * 12, moving, [_gray(90)] * 12).connects


def test_a_measure_that_cannot_be_computed_does_not_connect() -> None:
    assert transition.check_move(_ramp(0, 11), _ramp(24, 80), _ramp(184, 12)) == (
        transition.CheckResult(False, None)
    )


def test_the_better_try_has_the_smaller_worst_value() -> None:
    def made(worst: int | None) -> transition.CheckResult:
        return transition.CheckResult(False, worst)

    assert transition.better_try(made(5_000), made(9_000)) == 1
    assert transition.better_try(made(9_000), made(5_000)) == 2
    assert transition.better_try(made(5_000), made(5_000)) == 2
    assert transition.better_try(made(None), made(9_000)) == 2
    assert transition.better_try(made(9_000), made(None)) == 1
