"""The host check of a transition: a sounding guide at the end of a video, on host classes."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from comfyui_h3_context.adapters.clip_transition_host import host_runs_transition
from comfyui_h3_context.adapters.comfyui_continuation_probe import ContinuationProbeSeam

SCALE = 5.0 / 3.0


class _Positions:
    def __init__(self, rows: dict[int, float]) -> None:
        self.rows = rows

    def __getitem__(self, key: tuple[int, int]) -> float:
        return self.rows[key[0]]


def _layout(*, sound: bool = True, offset: float = 0.0, sound_offset: float = 0.0) -> Any:
    """What the host's ``PackedLayout`` does with one keyframe, in the two facts checked."""

    def layout(text_len: int, *_: object, keyframes: list[dict[str, Any]], **__: object) -> Any:
        at = text_len + SCALE * keyframes[0]["resolved_frame_index"]
        segments = [(0, text_len, "text"), (text_len, text_len + 4, "cond")]
        rows = {text_len: at + offset}
        if sound:
            segments.append((text_len + 4, text_len + 8, "cond_audio"))
            rows[text_len + 4] = at + sound_offset
        return SimpleNamespace(segments=segments, position_ids=_Positions(rows))

    return layout


def _seam(*, lowest: int | None = -9999, layout: Any = None) -> ContinuationProbeSeam:
    options = {} if lowest is None else {"min": lowest}
    node = SimpleNamespace(
        INPUT_TYPES=lambda: {"required": {"frame_idx": ("INT", options)}, "optional": {}}
    )
    return ContinuationProbeSeam(
        torch_module=lambda: SimpleNamespace(zeros=lambda *shape: shape),
        model_module=lambda: SimpleNamespace(
            PackedLayout=_layout() if layout is None else layout, FRAME_RESCALE=SCALE
        ),
        node_class=lambda _name: node,
    )


def test_a_host_that_lays_a_sounding_pin_at_the_end_runs_the_graph() -> None:
    assert host_runs_transition(_seam()) is True
    assert host_runs_transition(_seam(lowest=-39)) is True
    assert host_runs_transition(_seam(lowest=None)) is True


@pytest.mark.parametrize(
    "seam",
    [
        _seam(lowest=0),
        _seam(lowest=-38),
        _seam(layout=_layout(sound=False)),
        _seam(layout=_layout(offset=1.0)),
        _seam(layout=_layout(sound_offset=1.0)),
        ContinuationProbeSeam(node_class=lambda _name: None),
    ],
    ids=["no-negative-index", "one-short", "no-sound", "misplaced", "sound-misplaced", "no-node"],
)
def test_any_other_host_is_refused(seam: ContinuationProbeSeam) -> None:
    assert host_runs_transition(seam) is False
