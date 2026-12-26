"""The tensor work of a transition's Finish (``adapters/clip_transition_frames``)."""

from __future__ import annotations

from typing import Any

import pytest

from comfyui_h3_context.adapters.clip_transition_frames import (
    TransitionWindow,
    _lumas,
    finish_transition,
)
from comfyui_h3_context.core.sequence_continuation import (
    SequenceContinuationError,
    decoded_audio_steps,
)

torch = pytest.importorskip("torch")

WIDTH, HEIGHT = 192, 108
SAMPLES = decoded_audio_steps(158) * 800
KEPT_STOP_SAMPLE = 52_000 + 80 * 32_000 // 24


def _pictures(count: int, value: float) -> Any:
    return torch.full((count, HEIGHT, WIDTH, 3), value)


def _window(value: float, sound: float | None = None) -> TransitionWindow:
    audio = None if sound is None else torch.full((2, 52_000), sound)
    return TransitionWindow(_pictures(39, value), audio)


def _finish(
    images: Any = None,
    waveform: Any = None,
    *,
    left: TransitionWindow | None = None,
    right: TransitionWindow | None = None,
    rate: int = 32_000,
) -> Any:
    return finish_transition(
        _pictures(158, 0.5) if images is None else images,
        {
            "waveform": torch.zeros(1, 2, SAMPLES) if waveform is None else waveform,
            "sample_rate": rate,
        },
        left=left or _window(0.5),
        right=right or _window(0.5),
        width=WIDTH,
        height=HEIGHT,
    )


def test_the_middle_is_kept_with_its_sound() -> None:
    made = _finish()
    assert tuple(made.images.shape) == (80, HEIGHT, WIDTH, 3)
    assert tuple(made.audio["waveform"].shape) == (1, 2, 106_666)
    assert made.audio["sample_rate"] == 32_000
    assert made.check.connects and made.check.worst_milli == 0


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        ({"images": _pictures(157, 0.5)}, "continuation_extent_video"),
        ({"images": _pictures(159, 0.5)}, "continuation_extent_video"),
        ({"images": torch.zeros(158, HEIGHT, WIDTH + 2, 3)}, "continuation_geometry"),
        ({"left": TransitionWindow(_pictures(38, 0.5), None)}, "continuation_geometry"),
        ({"waveform": torch.zeros(1, 2, SAMPLES + 1)}, "continuation_extent_audio"),
        ({"waveform": torch.zeros(1, 2, decoded_audio_steps(158))}, "continuation_extent_audio"),
        ({"rate": 44_100}, "continuation_extent_audio"),
    ],
)
def test_a_decode_of_other_extents_is_refused(changes: dict[str, Any], code: str) -> None:
    with pytest.raises(SequenceContinuationError) as raised:
        _finish(**changes)
    assert raised.value.code == code


def test_the_step_at_each_join_is_spread_over_eight_pictures() -> None:
    made = _finish(left=_window(0.59), right=_window(0.41)).images
    assert made[0, 0, 0, 0].item() == pytest.approx(0.5 + 0.09 * 8 / 9)
    assert made[7, 0, 0, 0].item() == pytest.approx(0.5 + 0.09 * 1 / 9)
    assert made[-1, 0, 0, 0].item() == pytest.approx(0.5 - 0.09 * 8 / 9)
    for index in (8, 9, 40, 71):
        assert made[index, 0, 0, 0].item() == 0.5


def test_the_faded_pictures_stay_in_range() -> None:
    made = _finish(images=_pictures(158, 0.98), left=_window(1.0), right=_window(0.0)).images
    assert float(made.max()) <= 1.0 and float(made.min()) >= 0.0


def test_the_sound_step_at_a_join_is_spread_over_160_samples() -> None:
    wave = _finish(left=_window(0.5, sound=0.5), right=_window(0.5, sound=-0.25)).audio["waveform"]
    assert wave[0, 0, 0].item() == pytest.approx(0.5 * 160 / 161)
    assert wave[0, 1, 159].item() == pytest.approx(0.5 / 161)
    assert wave[0, 0, 160].item() == 0.0
    assert wave[0, 0, -1].item() == pytest.approx(-0.25 * 160 / 161)
    assert wave[0, 0, -161].item() == 0.0


def test_a_side_without_sound_leaves_its_samples_as_they_were() -> None:
    wave = _finish(left=_window(0.5), right=_window(0.5, sound=0.5)).audio["waveform"]
    assert float(wave[0, :, :160].abs().max()) == 0.0
    assert float(wave[0, :, -160:].abs().max()) > 0.0


def test_a_cut_inside_the_generated_pictures_does_not_connect() -> None:
    images = _pictures(158, 0.2)
    images[80:] = 0.8
    made = _finish(images=images, left=_window(0.2), right=_window(0.8))
    assert not made.check.connects


def test_the_check_reads_the_luma_the_study_measured() -> None:
    colours = torch.zeros(3, HEIGHT, WIDTH, 3)
    for channel in range(3):
        colours[channel, :, :, channel] = 1.0
    # BT.709, full range: what the study's gray pictures hold for flat red, green and blue.
    assert [set(picture) for picture in _lumas(colours)] == [{54}, {182}, {18}]


def _numbered_sound() -> Any:
    return (torch.arange(SAMPLES, dtype=torch.float32) / 1_000_000).repeat(1, 2, 1)


def test_the_kept_part_is_pictures_39_to_118_and_the_samples_from_52000() -> None:
    images = _pictures(158, 0.0)
    for index in range(158):
        images[index] = index / 200
    wave = _numbered_sound()
    made = _finish(images=images, waveform=wave)
    for index in (8, 40, 71):
        assert made.images[index, 0, 0, 0].item() == pytest.approx((39 + index) / 200)
    kept = made.audio["waveform"]
    for sample in (200, 50_000, 106_000):
        assert kept[0, 0, sample].item() == wave[0, 0, 52_000 + sample].item()


def test_each_fade_measures_from_the_redraw_of_the_given_picture_and_sample() -> None:
    images = _pictures(158, 0.5)
    images[38], images[119] = 0.4, 0.6
    wave = torch.zeros(1, 2, SAMPLES)
    wave[..., 51_999], wave[..., KEPT_STOP_SAMPLE] = 0.2, -0.3
    made = _finish(
        images=images,
        waveform=wave,
        left=_window(0.5, sound=0.5),
        right=_window(0.5, sound=0.5),
    )
    assert made.images[0, 0, 0, 0].item() == pytest.approx(0.5 + 0.1 * 8 / 9)
    assert made.images[-1, 0, 0, 0].item() == pytest.approx(0.5 - 0.1 * 8 / 9)
    kept = made.audio["waveform"]
    assert kept[0, 0, 0].item() == pytest.approx((0.5 - 0.2) * 160 / 161)
    assert kept[0, 0, -1].item() == pytest.approx((0.5 + 0.3) * 160 / 161)
