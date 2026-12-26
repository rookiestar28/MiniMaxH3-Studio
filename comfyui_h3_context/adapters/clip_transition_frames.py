"""The tensor work of a transition's Finish: extents, the two join fades and the check's pictures.

It holds no rule of its own: the numbers and the verdict are ``core/clip_transition``'s. The
tensors are the host's, and only their own methods are used: nothing here imports torch.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from ..core.clip_transition import (
    CHECK_WIDTH,
    FADE_FRAMES,
    FADE_SAMPLES,
    GENERATED_FRAMES,
    KEPT_FRAMES,
    KEPT_SAMPLE_START,
    KEPT_SAMPLES,
    KEPT_START,
    KEPT_STOP,
    WINDOW_FRAMES,
    CheckResult,
    check_move,
)
from ..core.seam_observation import SEAM_WINDOW_FRAMES
from ..core.sequence_continuation import (
    MAX_DECODE_HOP_SAMPLES,
    SAMPLE_RATE,
    SequenceContinuationError,
    decoded_audio_steps,
)
from .seam_observation_media import scaled_height


@dataclass(frozen=True, slots=True)
class TransitionWindow:
    """One window as the Tail node hands it out."""

    #: ``[39, H, W, 3]`` floats in 0..1, at the generation size.
    images: Any
    #: ``[C, 52000]`` floats at 32 kHz, or ``None`` for a silent side.
    audio: Any | None


@dataclass(frozen=True, slots=True)
class FinishedTransition:
    """What Finish returns and what the operation keeps."""

    #: ``[80, H, W, 3]``, faded at both joins.
    images: Any
    #: ``{"waveform": [1, C, 106666], "sample_rate": 32000}``, faded at both joins.
    audio: dict[str, Any]
    check: CheckResult


def finish_transition(
    images: Any,
    audio: Any,
    *,
    left: TransitionWindow,
    right: TransitionWindow,
    width: int,
    height: int,
) -> FinishedTransition:
    """Checks the decode's extents, keeps the middle, fades both joins and checks the move.

    ``images`` is the decode's ``[158, H, W, 3]``; ``audio`` its ``{"waveform", "sample_rate"}``.
    Raises ``SequenceContinuationError`` with the codes a segment's Finish uses:
    ``continuation_geometry``, ``continuation_extent_video`` and ``continuation_extent_audio``.
    """
    waveform = _checked_extents(images, audio, left, right, width, height)
    decoded = images.detach()
    kept = decoded[KEPT_START:KEPT_STOP].float().clone()
    before = left.images.to(kept)
    after = right.images.to(kept)
    # The difference between the given picture and its redraw, at each join.
    _fade_pictures(
        kept,
        before[-1] - decoded[KEPT_START - 1].to(kept),
        after[0] - decoded[KEPT_STOP].to(kept),
    )
    kept_wave = _faded_sound(waveform.detach(), left.audio, right.audio)
    check = check_move(
        _lumas(before[WINDOW_FRAMES - SEAM_WINDOW_FRAMES :]),
        _lumas(kept),
        _lumas(after[:SEAM_WINDOW_FRAMES]),
    )
    return FinishedTransition(kept, {"waveform": kept_wave, "sample_rate": SAMPLE_RATE}, check)


def _checked_extents(
    images: Any,
    audio: Any,
    left: TransitionWindow,
    right: TransitionWindow,
    width: int,
    height: int,
) -> Any:
    picture = (height, width, 3)
    if getattr(images, "ndim", 0) != 4 or tuple(images.shape[1:]) != picture:
        raise SequenceContinuationError("continuation_geometry")
    for window in (left, right):
        if tuple(window.images.shape) != (WINDOW_FRAMES, *picture):
            raise SequenceContinuationError("continuation_geometry")
    if int(images.shape[0]) != GENERATED_FRAMES:
        raise SequenceContinuationError("continuation_extent_video")
    if not isinstance(audio, dict) or audio.get("sample_rate") != SAMPLE_RATE:
        raise SequenceContinuationError("continuation_extent_audio")
    waveform: Any = audio.get("waveform")
    if getattr(waveform, "ndim", 0) != 3 or waveform.shape[0] != 1:
        raise SequenceContinuationError("continuation_extent_audio")
    samples = int(waveform.shape[-1])
    steps = decoded_audio_steps(GENERATED_FRAMES)
    # A whole number of audio steps, and at least one sample after the kept range for its join.
    if (
        samples % steps != 0
        or not 1 <= samples // steps <= MAX_DECODE_HOP_SAMPLES
        or samples <= KEPT_SAMPLE_START + KEPT_SAMPLES
    ):
        raise SequenceContinuationError("continuation_extent_audio")
    return waveform


def _fade_pictures(kept: Any, left_difference: Any, right_difference: Any) -> None:
    """Adds each join's difference to the pictures next to it: 8/9 at the join down to 1/9."""
    for distance in range(FADE_FRAMES):
        weight = (FADE_FRAMES - distance) / (FADE_FRAMES + 1)
        kept[distance] += weight * left_difference
        kept[KEPT_FRAMES - 1 - distance] += weight * right_difference
    kept.clamp_(0.0, 1.0)


def _faded_sound(waveform: Any, left: Any | None, right: Any | None) -> Any:
    """The kept samples, with the step at each join spread over ``FADE_SAMPLES`` samples."""
    stop = KEPT_SAMPLE_START + KEPT_SAMPLES
    kept = waveform[..., KEPT_SAMPLE_START:stop].float().clone()
    channels = int(kept.shape[1])
    ramp = kept.new_tensor(range(FADE_SAMPLES, 0, -1)) / (FADE_SAMPLES + 1)

    def given(window: Any, sample: int) -> Any:
        value = window.to(kept)[:, sample]
        return value if int(value.shape[0]) == channels else value.mean().expand(channels)

    if left is not None:
        step = given(left, -1) - waveform[0, :, KEPT_SAMPLE_START - 1].to(kept)
        kept[0, :, :FADE_SAMPLES] += step[:, None] * ramp
    if right is not None:
        step = given(right, 0) - waveform[0, :, stop].to(kept)
        kept[0, :, -FADE_SAMPLES:] += step[:, None] * ramp.flip(0)
    return kept


def _lumas(pictures: Any) -> list[bytes]:
    """8-bit full-range gray pictures, area-averaged to ``CHECK_WIDTH``, one at a time.

    CRITICAL: the limit of the check was measured on pictures reduced this way. Picking every n-th
    pixel instead keeps the noise the average removes and moves the ratios of quiet pictures.
    """
    height, width = int(pictures.shape[1]), int(pictures.shape[2])
    rows = _area_weights(height, scaled_height(width, height, CHECK_WIDTH), pictures)
    columns = _area_weights(width, CHECK_WIDTH, pictures).t()
    # BT.709: the study's gray is the luma plane of the file the host saves, and its SaveVideo
    # converts tensor pictures with BT.709 by default.
    weights = pictures.new_tensor((0.2126, 0.7152, 0.0722))
    result = []
    for picture in pictures:
        small = rows @ (picture @ weights) @ columns
        result.append((small * 255.0).round().clamp(0, 255).byte().cpu().numpy().tobytes())
    return result


def _area_weights(source: int, target: int, like: Any) -> Any:
    """``[target, source]``: the share of each source line in each target line's area."""
    weights = like.new_zeros((target, source), device="cpu")
    scale = source / target
    for line in range(target):
        low, high = line * scale, (line + 1) * scale
        for index in range(int(low), min(source, math.ceil(high))):
            weights[line, index] = (min(high, index + 1) - max(low, index)) / scale
    return weights.to(like.device)


__all__ = ["FinishedTransition", "TransitionWindow", "finish_transition"]
