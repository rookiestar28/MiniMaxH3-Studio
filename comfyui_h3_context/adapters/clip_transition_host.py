"""Whether this ComfyUI can run a transition's graph: a sounding guide at the end of the video.

The graph anchors one window at picture 0 and the other with ``frame_idx`` -39, each with its sound.
The continuation probe observes a pin at the start only, so the end is observed here, on the host's
own classes. As there, nothing is read from a version, a digest or a signature.
"""

from __future__ import annotations

from typing import Final

from ..core.clip_transition import GENERATED_FRAMES, WINDOW_FRAMES
from ..core.sequence_continuation import PIN_AUDIO_STEPS, PIN_TOKENS
from .comfyui_continuation_probe import GUIDE_NODE, ContinuationProbeSeam

_TAIL_INDEX: Final = GENERATED_FRAMES - WINDOW_FRAMES
_TOLERANCE: Final = 1e-9
# Stub geometry: text length, latent frames (more than 158 pictures), a 4x6 plane, audio steps.
_TEXT_LEN: Final = 4
_LATENT_T: Final = 57
_LATENT_H: Final = 4
_LATENT_W: Final = 6
_AUDIO_T: Final = 320


def _guide_reaches_the_end(seam: ContinuationProbeSeam) -> bool:
    node = seam.node_class(GUIDE_NODE)
    if node is None:
        return False
    declared = node.INPUT_TYPES()
    entry = {**declared.get("required", {}), **declared.get("optional", {})}["frame_idx"]
    lowest = entry[1].get("min") if len(entry) > 1 else None
    return lowest is None or lowest <= -WINDOW_FRAMES


def _lays_a_sounding_pin_at_the_end(seam: ContinuationProbeSeam) -> bool:
    torch = seam.torch_module()
    model = seam.model_module()
    layout = model.PackedLayout(
        _TEXT_LEN,
        _LATENT_T,
        _LATENT_H,
        _LATENT_W,
        _AUDIO_T,
        keyframes=[
            {
                "resolved_frame_index": _TAIL_INDEX,
                "latent": torch.zeros(1, 24, PIN_TOKENS, _LATENT_H, _LATENT_W),
                "audio_latent": torch.zeros(1, 32, 2, PIN_AUDIO_STEPS),
            }
        ],
        refs=[],
    )
    starts = {kind: start for start, _, kind in layout.segments if kind in ("cond", "cond_audio")}
    expected = _TEXT_LEN + float(model.FRAME_RESCALE) * _TAIL_INDEX
    return set(starts) == {"cond", "cond_audio"} and all(
        abs(float(layout.position_ids[start, 0]) - expected) < _TOLERANCE
        for start in starts.values()
    )


def host_runs_transition(seam: ContinuationProbeSeam | None = None) -> bool:
    """Never raises: a host that cannot be read cannot run the graph."""

    used = ContinuationProbeSeam() if seam is None else seam
    try:
        return _guide_reaches_the_end(used) and _lays_a_sounding_pin_at_the_end(used)
    except Exception:
        return False


__all__ = ["host_runs_transition"]
