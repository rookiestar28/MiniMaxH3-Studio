"""The transition's handles and the two nodes that carry a transition's graph."""

from __future__ import annotations

from array import array
from typing import Any

import pytest

from comfyui_h3_context import sequence_continuation_nodes as nodes
from comfyui_h3_context.adapters import composition_root
from comfyui_h3_context.adapters.clip_transition_authority import (
    ClipTransitionAuthority,
    TryHandles,
)
from comfyui_h3_context.adapters.sequence_continuation_store import TailPayload
from comfyui_h3_context.core.clip_transition import CheckResult
from comfyui_h3_context.core.sequence_continuation import (
    HANDLE_PATTERN,
    SequenceContinuationError,
    decoded_audio_steps,
)

WIDTH, HEIGHT = 64, 32
LIFE = 3_900.0


class _Clock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


def _window(value: int = 128, channels: int = 2) -> TailPayload:
    pcm = array("f", [0.25]) * (52_000 * channels)
    return TailPayload(
        frames=bytes([value]) * (39 * WIDTH * HEIGHT * 3),
        pcm=pcm.tobytes(),
        width=WIDTH,
        height=HEIGHT,
        channels=channels,
    )


def _issued(
    authority: ClipTransitionAuthority,
    clock: _Clock,
    *,
    left: TailPayload | None = None,
    right: TailPayload | None = None,
) -> TryHandles:
    return authority.issue(
        left=left or _window(),
        right=right or _window(),
        width=WIDTH,
        height=HEIGHT,
        expires_at=clock.now + LIFE,
    )


def _made() -> tuple[ClipTransitionAuthority, _Clock]:
    clock = _Clock()
    return ClipTransitionAuthority(clock=clock), clock


def _refused(code: str, call: Any, *arguments: Any) -> None:
    with pytest.raises(SequenceContinuationError) as refusal:
        call(*arguments)
    assert refusal.value.code == code


def test_a_try_has_three_handles_of_the_nodes_own_form() -> None:
    authority, clock = _made()
    handles = _issued(authority, clock)
    three = (handles.left, handles.right, handles.capture)
    assert len(set(three)) == 3
    assert all(HANDLE_PATTERN.fullmatch(handle) and authority.owns(handle) for handle in three)
    assert not authority.owns("sch_" + "z" * 22) and not authority.owns(None)


def test_a_window_is_handed_out_once() -> None:
    authority, clock = _made()
    left, right = _window(10), _window(20)
    handles = _issued(authority, clock, left=left, right=right)
    assert authority.redeem_window(handles.left) is left
    assert authority.redeem_window(handles.right) is right
    _refused("handle_redeemed", authority.redeem_window, handles.left)
    assert authority.owns(handles.left)


def test_a_handle_at_the_wrong_node_is_refused_and_not_spent() -> None:
    authority, clock = _made()
    handles = _issued(authority, clock)
    _refused("handle_role", authority.redeem_capture, handles.left)
    _refused("handle_role", authority.redeem_window, handles.capture)
    authority.redeem_window(handles.left)
    grant = authority.redeem_capture(handles.capture)
    assert (grant.width, grant.height) == (WIDTH, HEIGHT)
    _refused("handle_redeemed", authority.redeem_capture, handles.capture)


def test_the_handles_live_for_the_whole_try() -> None:
    authority, clock = _made()
    handles = _issued(authority, clock)
    clock.now += 3_600.0
    authority.redeem_window(handles.left)
    grant = authority.redeem_capture(handles.capture)
    assert grant.right.width == WIDTH
    clock.now += 301.0
    _refused("handle_expired", authority.redeem_window, handles.right)
    assert authority.check_of(handles.capture) is None


def test_a_check_is_kept_only_for_a_redeemed_try_that_is_still_open() -> None:
    authority, clock = _made()
    handles = _issued(authority, clock)
    verdict = CheckResult(True, 1_200)
    authority.record_check(handles.capture, verdict)
    assert authority.check_of(handles.capture) is None
    authority.redeem_capture(handles.capture)
    authority.record_check(handles.capture, verdict)
    assert authority.check_of(handles.capture) == verdict
    authority.retire(handles)
    assert authority.check_of(handles.capture) is None
    authority.record_check(handles.capture, verdict)
    assert authority.check_of(handles.capture) is None
    _refused("handle_released", authority.redeem_window, handles.left)


def test_an_expired_issue_and_a_repeating_token_issue_nothing() -> None:
    clock = _Clock()
    authority = ClipTransitionAuthority(clock=clock, token_factory=lambda: "sch_" + "a" * 22)
    _refused(
        "handle_expired",
        lambda: authority.issue(
            left=_window(), right=_window(), width=WIDTH, height=HEIGHT, expires_at=clock.now
        ),
    )
    _refused("handle_capacity", lambda: _issued(authority, clock))


# --------------------------------------------------------------------------------------------
# The two nodes ask this authority first.


@pytest.fixture
def authority() -> Any:
    pytest.importorskip("torch")
    made = ClipTransitionAuthority()
    composition_root.install(composition_root.CLIP_TRANSITION_AUTHORITY, made)
    yield made
    composition_root.reset(composition_root.CLIP_TRANSITION_AUTHORITY)


def test_tail_and_finish_serve_a_transition_from_its_own_handles(
    authority: ClipTransitionAuthority,
) -> None:
    import time

    import torch

    handles = authority.issue(
        left=_window(128),
        right=_window(128, channels=0),
        width=WIDTH,
        height=HEIGHT,
        expires_at=time.monotonic() + LIFE,
    )
    tail = nodes.H3SequenceContinuationTailNode()
    images, sound = tail.execute(handles.left)
    assert tuple(images.shape) == (39, HEIGHT, WIDTH, 3)
    assert sound is not None and tuple(sound["waveform"].shape) == (1, 2, 52_000)
    silent_images, silent_sound = tail.execute(handles.right)
    assert tuple(silent_images.shape) == (39, HEIGHT, WIDTH, 3) and silent_sound is None

    decode = torch.full((158, HEIGHT, WIDTH, 3), 128 / 255)
    waveform = torch.zeros(1, 2, decoded_audio_steps(158) * 800)
    finish = nodes.H3SequenceContinuationFinishNode()
    kept, kept_sound = finish.execute(
        decode, {"waveform": waveform, "sample_rate": 32_000}, handles.capture
    )
    assert tuple(kept.shape) == (80, HEIGHT, WIDTH, 3)
    assert tuple(kept_sound["waveform"].shape) == (1, 2, 106_666)
    verdict = authority.check_of(handles.capture)
    assert verdict is not None and verdict.connects


def test_a_segments_stored_tail_is_still_read_after_a_transition_ran(
    authority: ClipTransitionAuthority, monkeypatch: pytest.MonkeyPatch
) -> None:
    import time

    from test_sequence_continuation_nodes import _registry, _seed_tail, _slot

    registry, clock = _registry()
    monkeypatch.setattr(nodes, "_registry", lambda: registry)
    _seed_tail(registry)
    segment = _slot(registry, clock, ordinal=2, seconds=4, pinned=True, record_tail=False)
    handles = authority.issue(
        left=_window(),
        right=_window(),
        width=WIDTH,
        height=HEIGHT,
        expires_at=time.monotonic() + LIFE,
    )

    tail = nodes.H3SequenceContinuationTailNode()
    tail.execute(handles.left)
    tail.execute(handles.right)
    assert segment.consume is not None
    images, _ = tail.execute(segment.consume)

    assert images.shape[0] == 39


def test_a_failed_finish_spends_the_handle_and_records_nothing(
    authority: ClipTransitionAuthority,
) -> None:
    import time

    import torch

    handles = authority.issue(
        left=_window(),
        right=_window(),
        width=WIDTH,
        height=HEIGHT,
        expires_at=time.monotonic() + LIFE,
    )
    short = torch.zeros(157, HEIGHT, WIDTH, 3)
    sound = {"waveform": torch.zeros(1, 2, decoded_audio_steps(158) * 800), "sample_rate": 32_000}
    _refused(
        "continuation_extent_video", nodes.finish_try, authority, handles.capture, short, sound
    )
    assert authority.check_of(handles.capture) is None
    _refused("handle_redeemed", authority.redeem_capture, handles.capture)


@pytest.mark.parametrize(
    ("frames", "samples", "code"),
    [
        (38, 52_000, "continuation_extent_video"),
        (39, 51_999, "continuation_extent_audio"),
    ],
)
def test_a_window_whose_bytes_are_short_is_refused(
    authority: ClipTransitionAuthority, frames: int, samples: int, code: str
) -> None:
    import time

    short = TailPayload(
        frames=bytes(frames * WIDTH * HEIGHT * 3),
        pcm=bytes(samples * 2 * 4),
        width=WIDTH,
        height=HEIGHT,
        channels=2,
    )
    handles = authority.issue(
        left=short,
        right=_window(),
        width=WIDTH,
        height=HEIGHT,
        expires_at=time.monotonic() + LIFE,
    )
    _refused(code, nodes.H3SequenceContinuationTailNode().execute, handles.left)
