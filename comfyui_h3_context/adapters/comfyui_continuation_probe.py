"""The semantic host probe behind ``continuation`` readiness ( section 3.5).

A continuous join is available when this host *behaves* the way the route needs, and for no other
reason. Every fact below is observed in the running host process; none is read from a version, a
revision, a digest or a signature.

CRITICAL: do not compare a host version, a git revision, a package digest, a function signature or
an exact parameter list here, and do not call ``build_temporal_profile`` or
``_assert_qualified_host_node_source`` from this module. The no-pin rule exists because a
pin turns every harmless upstream edit into a refusal; this probe stays correct across such edits
and fails closed only when an observed behaviour the route depends on actually changes. A test
pins both facts (the source of this module is scanned for those names).

The facts, in the order they are checked (the first that fails names the reason):

1. ``host_modules``: ``torch`` and the host's H3 model module can be reached.
2. ``template_endpoints``: both continuation templates still contain the four node types the
   splice attaches to.
3. ``grid_constants``: ``FRAME_PER_TOKEN == (1, 4, 4, 4, 4)`` and ``FRAME_RESCALE == 5/3``.
4. ``guide_node``: ``MiniMaxH3AddGuide`` is registered.
5. ``guide_schema``: its schema still has the seven inputs the route sets or leaves unset
   (membership, never an exact list).
6. ``layout_behaviour``: the host's own layout path, run on CPU stub tensors, places a keyframe at
   ``cursor + 5/3 * index``, moves the cursor for a reference and yields an audio conditioning
   segment for an audio keyframe. At most one second of CPU, no GPU, no weights.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Final

from ..core.sequence_continuation import PIN_AUDIO_STEPS, PIN_TOKENS, ContinuationReadiness
from . import comfyui_generation_profile as profile_adapter
from . import comfyui_sequence_continuation as host

#: The official templates a continuous join splices into (text-only and first-frame segments).
CONTINUATION_TEMPLATES: Final = ("video_minimax_h3_t2v", "video_minimax_h3_i2v")
#: The node types the splice attaches to: the conditioning source, the two decoders and the sink.
ENDPOINT_NODE_TYPES: Final = ("MiniMaxH3ImageToVideo", "VAEDecode", "VAEDecodeAudio", "CreateVideo")
GUIDE_NODE: Final = "MiniMaxH3AddGuide"
#: Inputs of the official guide node the route connects or deliberately leaves unset.
GUIDE_INPUTS: Final = frozenset(
    {"positive", "vae", "audio_vae", "latent", "image", "audio", "frame_idx"}
)
EXPECTED_FRAME_PER_TOKEN: Final = (1, 4, 4, 4, 4)
EXPECTED_FRAME_RESCALE: Final = 5.0 / 3.0
#: Readiness lives for the qualification TTL, so the probe is repeated no more often than that.
PROBE_TTL_SECONDS: Final = 60.0
#: The layout run is a few small CPU tensors; a probe that needs longer is not the host we know.
LAYOUT_BUDGET_SECONDS: Final = 1.0
_TOLERANCE: Final = 1e-9
# Stub geometry: a 4x6 latent plane, the host's 24 video channels and 32 audio channels.
_STUB_TEXT_LEN: Final = 4
_STUB_LATENT_T: Final = 57
_STUB_LATENT_H: Final = 4
_STUB_LATENT_W: Final = 6
_STUB_AUDIO_T: Final = 320
_STUB_VIDEO_CHANNELS: Final = 24
_STUB_AUDIO_CHANNELS: Final = 32
_STUB_KEYFRAME_INDEX: Final = 17


@dataclass(frozen=True, slots=True)
class ContinuationProbeSeam:
    """Every host observation the probe makes, injectable so each missing capability is testable."""

    torch_module: Callable[[], Any] = host.torch_module
    model_module: Callable[[], Any] = host.minimax_model_module
    node_class: Callable[[str], Any | None] = profile_adapter.observe_host_node_class
    template_node_types: Callable[[str, Sequence[str]], frozenset[str] | None] = (
        profile_adapter.observe_template_node_types
    )
    clock: Callable[[], float] = time.monotonic


def _input_names(node_class: Any) -> frozenset[str] | None:
    """The input names a registered node declares, read through the host's own ``INPUT_TYPES``.

    Both the classic and the v3 node API expose it, so no schema-class internals are touched.
    """

    declared = node_class.INPUT_TYPES()
    if not isinstance(declared, dict):
        return None
    names: set[str] = set()
    for group in ("required", "optional"):
        members = declared.get(group, {})
        if not isinstance(members, dict):
            return None
        names.update(name for name in members if isinstance(name, str))
    return frozenset(names)


def _host_modules(seam: ContinuationProbeSeam) -> bool:
    return seam.torch_module() is not None and seam.model_module() is not None


def _template_endpoints(seam: ContinuationProbeSeam) -> bool:
    required = frozenset(ENDPOINT_NODE_TYPES)
    for template in CONTINUATION_TEMPLATES:
        found = seam.template_node_types(template, ENDPOINT_NODE_TYPES)
        if found is None or not required <= found:
            return False
    return True


def _grid_constants(seam: ContinuationProbeSeam) -> bool:
    model = seam.model_module()
    return (
        tuple(model.FRAME_PER_TOKEN) == EXPECTED_FRAME_PER_TOKEN
        and abs(float(model.FRAME_RESCALE) - EXPECTED_FRAME_RESCALE) < _TOLERANCE
    )


def _guide_node(seam: ContinuationProbeSeam) -> bool:
    return seam.node_class(GUIDE_NODE) is not None


def _guide_schema(seam: ContinuationProbeSeam) -> bool:
    node = seam.node_class(GUIDE_NODE)
    names = None if node is None else _input_names(node)
    return names is not None and GUIDE_INPUTS <= names


def _layout_behaviour(seam: ContinuationProbeSeam) -> bool:
    """Run the host's own layout path on CPU stubs and read what it does with a pin."""

    started = seam.clock()
    torch = seam.torch_module()
    model = seam.model_module()
    span = float(model.FRAME_RESCALE)
    rows = (_STUB_LATENT_H // 2) * (_STUB_LATENT_W // 2)

    def layout(keyframes: Sequence[dict[str, Any]], refs: Sequence[dict[str, Any]] = ()) -> Any:
        return model.PackedLayout(
            _STUB_TEXT_LEN,
            _STUB_LATENT_T,
            _STUB_LATENT_H,
            _STUB_LATENT_W,
            _STUB_AUDIO_T,
            keyframes=list(keyframes),
            refs=list(refs),
        )

    stub_video = torch.zeros(1, _STUB_VIDEO_CHANNELS, PIN_TOKENS, _STUB_LATENT_H, _STUB_LATENT_W)
    stub_audio = torch.zeros(1, _STUB_AUDIO_CHANNELS, 2, PIN_AUDIO_STEPS)
    index = _STUB_KEYFRAME_INDEX

    base = layout([{"resolved_frame_index": index, "latent": stub_video}])
    keyframe_t = float(base.position_ids[_STUB_TEXT_LEN, 0])
    at_cursor_plus_rescaled = abs(keyframe_t - (_STUB_TEXT_LEN + span * index)) < _TOLERANCE

    with_ref = layout(
        [{"resolved_frame_index": index, "latent": stub_video}],
        [{"kind": "image", "latent_h": _STUB_LATENT_H, "latent_w": _STUB_LATENT_W}],
    )
    shifted_t = float(with_ref.position_ids[_STUB_TEXT_LEN, 0])
    reference_moves_cursor = abs(shifted_t - (keyframe_t + 1.0)) < _TOLERANCE

    audio_layout = layout([{"resolved_frame_index": 0, "audio_latent": stub_audio}])
    audio_conditioning = "cond_audio" in [kind for _, _, kind in audio_layout.segments]

    one_token = layout([{"resolved_frame_index": 5, "latent": stub_video[:, :, :1]}])
    cond = [(start, stop) for start, stop, kind in one_token.segments if kind == "cond"]
    one_step_one_token = len(cond) == 1 and cond[0][1] - cond[0][0] == rows

    within_budget = seam.clock() - started <= LAYOUT_BUDGET_SECONDS
    return (
        at_cursor_plus_rescaled
        and reference_moves_cursor
        and audio_conditioning
        and one_step_one_token
        and within_budget
    )


#: (closed reason, check) in the order the probe runs them.
_CHECKS: Final[tuple[tuple[str, Callable[[ContinuationProbeSeam], bool]], ...]] = (
    ("host_modules", _host_modules),
    ("template_endpoints", _template_endpoints),
    ("grid_constants", _grid_constants),
    ("guide_node", _guide_node),
    ("guide_schema", _guide_schema),
    ("layout_behaviour", _layout_behaviour),
)


def observe_continuation_readiness(
    seam: ContinuationProbeSeam | None = None,
) -> ContinuationReadiness:
    """Observe the host once. Never raises: an unreadable host is simply not ready.

    The first fact that is missing, wrong or that raises names the reason. A later fact is not
    probed once an earlier one has failed, so an absent host never reaches the layout run.
    """

    used = ContinuationProbeSeam() if seam is None else seam
    for reason, check in _CHECKS:
        try:
            passed = check(used)
        except Exception:
            passed = False
        if not passed:
            return ContinuationReadiness.unavailable(reason)
    return ContinuationReadiness(True)


class ContinuationProbe:
    """One probe whose result is reused for ``ttl_seconds``, so the layout run is once per TTL."""

    def __init__(
        self,
        seam: ContinuationProbeSeam | None = None,
        *,
        clock: Callable[[], float] = time.monotonic,
        ttl_seconds: float = PROBE_TTL_SECONDS,
    ) -> None:
        self._seam = seam
        self._clock = clock
        self._ttl = ttl_seconds
        self._lock = threading.Lock()
        self._observed_at: float | None = None
        self._result: ContinuationReadiness | None = None

    def observe(self) -> ContinuationReadiness:
        with self._lock:
            now = self._clock()
            if (
                self._result is None
                or self._observed_at is None
                or not 0 <= now - self._observed_at < self._ttl
            ):
                self._result = observe_continuation_readiness(self._seam)
                self._observed_at = now
            return self._result


__all__ = [
    "CONTINUATION_TEMPLATES",
    "ENDPOINT_NODE_TYPES",
    "GUIDE_INPUTS",
    "GUIDE_NODE",
    "ContinuationProbe",
    "ContinuationProbeSeam",
    "observe_continuation_readiness",
]
