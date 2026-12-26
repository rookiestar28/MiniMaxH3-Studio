"""The two product nodes of a continuous join: Tail (read the pin) and Finish (trim and capture).

A continuous join pins the shown end of segment N into segment N+1 (route R-G/L). Both nodes live
inside the generation graph and carry one opaque handle in a STRING widget; the handle names
nothing and grants only what the server bound it to (the continuation registry adapter).

* **Tail** redeems a ``consume`` handle and returns the stored 39 frames and 52,000 samples as the
  ``IMAGE`` and ``AUDIO`` the official ``MiniMaxH3AddGuide`` takes at frame 0.
* **Finish** redeems a ``capture`` handle, checks the decode's exact extents, trims the pin off the
  head and, when the segment has a successor, stores the shown-end window of the trimmed content.

Arithmetic and refusals live in ``core/sequence_continuation.py`` (pure); the bytes live in
``adapters/sequence_continuation_store.py`` (in process, no file). This module only moves tensors.

The same two nodes carry the graph of a clip transition. Its handles belong to
``adapters/clip_transition_authority.py``, which is asked first: Tail then returns one of the two
windows, and Finish keeps the middle of the decode between them.
"""

from __future__ import annotations

from typing import Any, Final

from .adapters import comfyui_sequence_continuation as host
from .adapters.clip_transition_frames import TransitionWindow, finish_transition
from .core.sequence_continuation import (
    CONTINUATION_ROUTE,
    HANDLE_PATTERN,
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    SAMPLE_RATE,
    TAIL_FRAME_CHANNELS,
    ContinuationTrimReceipt,
    HandleRole,
    SequenceContinuationError,
    bounded_geometry,
)

TAIL_NODE_ID: Final = "comfyui_h3_context.H3Context.SequenceContinuationTail"
FINISH_NODE_ID: Final = "comfyui_h3_context.H3Context.SequenceContinuationFinish"
TAIL_DISPLAY_NAME: Final = "H3 Context Sequence Continuation Tail"
FINISH_DISPLAY_NAME: Final = "H3 Context Sequence Continuation Finish"

_HANDLE_TOOLTIP: Final = (
    "An opaque one-use handle that H3 Studio places here. Leave it as it is: a copied or saved "
    "workflow cannot reuse it."
)
_HANDLE_INPUT: Final = (
    "STRING",
    {"default": "", "multiline": False, "tooltip": _HANDLE_TOOLTIP},
)


def _registry() -> Any:
    """The process's one continuation registry, reached late so this module imports no host."""

    from .adapters import composition_root
    from .adapters.sequence_continuation_registry import SequenceContinuationRegistry

    return composition_root.component(
        composition_root.SEQUENCE_CONTINUATION, SequenceContinuationRegistry
    )()


def _transitions() -> Any:
    """The process's transition handles, reached late so this module imports no host."""

    from .adapters import composition_root
    from .adapters.clip_transition_authority import ClipTransitionAuthority

    return composition_root.component(
        composition_root.CLIP_TRANSITION_AUTHORITY, ClipTransitionAuthority
    )()


def _handle_problem(handle: object) -> str | None:
    """Closed message for a value that cannot be a handle; ``None`` when it can."""

    if type(handle) is not str or HANDLE_PATTERN.fullmatch(handle) is None:
        return "handle_invalid"
    return None


def _frame_bytes(frames: Any) -> bytes:
    """Window frames as uint8 RGB bytes, the exact form the Tail node later reads back."""

    torch = host.torch_module()
    scaled = (frames.detach().float().clamp(0.0, 1.0) * 255.0).round()
    return bytes(scaled.to("cpu").to(torch.uint8).contiguous().numpy().tobytes())


def _pcm_bytes(window: Any) -> bytes:
    return bytes(window.detach().float().to("cpu").contiguous().numpy().tobytes())


def finish_segment(
    registry: Any, handle: object, images: Any, audio: Any
) -> tuple[Any, dict[str, Any]]:
    """Redeem a capture handle, check the decode, trim the pin and record the shown-end tail.

    CRITICAL: the redemption comes first and the handle is spent even when a later check fails.
    A failed segment retries with new handles from a new ``prepare``; a reusable handle would let a
    saved workflow trim or capture for a slot the server never authorized.
    """

    binding = registry.redeem(handle, HandleRole.CAPTURE)
    shape = binding.shape
    if getattr(images, "ndim", 0) != 4 or images.shape[-1] != TAIL_FRAME_CHANNELS:
        raise SequenceContinuationError("continuation_geometry")
    height, width = int(images.shape[1]), int(images.shape[2])
    # CRITICAL: the size is observed, never assumed. The handle carries only a bound; a segment
    # with no predecessor sets the chain's size by its own decode (recorded with its tail), and a
    # pinned segment must decode at exactly its predecessor's recorded size (X-10: a geometry
    # change forces a cut). Comparing with the handle's bound instead, or with a template default,
    # is the fixed-canvas check that refused every join on the supplied host's 864x480 template.
    bounded_geometry(width, height, binding.width, binding.height)
    # IMPORTANT: a pinned segment decodes at its predecessor's size. Segment 1 of a plan that
    # continues a user's video has no predecessor segment: the video's size is not the canvas's,
    # and segment 1 sets the size of the chain, so only that one is not compared.
    if binding.trim_frames and not binding.opening:
        predecessor = registry.store.geometry(binding.sequence_id, binding.ordinal - 1)
        if predecessor != (width, height):
            raise SequenceContinuationError("continuation_geometry")
    if not isinstance(audio, dict) or audio.get("sample_rate") != SAMPLE_RATE:
        raise SequenceContinuationError("continuation_extent_audio")
    waveform: Any = audio.get("waveform")
    if getattr(waveform, "ndim", 0) != 3 or waveform.shape[0] != 1:
        raise SequenceContinuationError("continuation_extent_audio")
    # D-06: the decoded audio is a whole number of audio steps of the host's own hop, so the extent
    # is read as ``round(5 * G / 3) * hop`` with the hop observed, never as ``G * 32000 / 24``.
    # CRITICAL: the second form is short by up to 1,600 samples at S = 12 and would fail a correct
    # decode (or, loosened to fit, would accept an off-by-one step count).
    hop = shape.check_decoded(int(images.shape[0]), int(waveform.shape[-1]))

    if binding.trim_frames:
        # CRITICAL: trim exactly the pin, in both domains, and keep every remaining sample. The
        # shown window is a prefix of what remains; cutting the tail to ``shown`` here would make a
        # continuous successor lose the lattice-fill frames its own pin never needs, and any other
        # trim length shifts the picture against the sound by a whole frame.
        trimmed_images = images[shape.trim_frames :]
        trimmed_audio = {**audio, "waveform": waveform[..., shape.trim_samples :]}
    else:
        trimmed_images, trimmed_audio = images, audio

    if binding.record_tail:
        frame_start, frame_stop, sample_start, sample_stop = shape.tail_window()
        window_images = trimmed_images[frame_start:frame_stop]
        window_audio = trimmed_audio["waveform"][0, :, sample_start:sample_stop]
        registry.store.commit(
            sequence_id=binding.sequence_id,
            ordinal=binding.tail_ordinal,
            frames=_frame_bytes(window_images),
            pcm=_pcm_bytes(window_audio),
            width=int(images.shape[2]),
            height=int(images.shape[1]),
            channels=int(waveform.shape[1]),
        )
    registry.record_trim(
        ContinuationTrimReceipt(
            sequence_id=binding.sequence_id,
            ordinal=binding.ordinal,
            attempt_epoch=binding.attempt_epoch,
            route=CONTINUATION_ROUTE,
            shown_seconds=binding.shown_seconds,
            generated_frames=shape.generated_frames,
            trim_frames=shape.trim_frames,
            trim_samples=shape.trim_samples,
            kept_frames=shape.kept_frames,
            decoded_samples=int(waveform.shape[-1]),
            observed_hop=hop,
            tail_recorded=binding.record_tail,
        )
    )
    return trimmed_images, trimmed_audio


def finish_try(authority: Any, handle: str, images: Any, audio: Any) -> tuple[Any, dict[str, Any]]:
    """Finish of a transition: keep the middle between its two windows and check the move.

    CRITICAL: as for a segment, the redemption comes first and the handle is spent even when a later
    check fails. No tail is recorded, and the check's numbers stay with the handle, not in a log.
    """

    grant = authority.redeem_capture(handle)
    windows = []
    for payload in (grant.left, grant.right):
        frames, sound = window_tensors(payload)
        windows.append(TransitionWindow(frames, None if sound is None else sound["waveform"][0]))
    finished = finish_transition(
        images,
        audio,
        left=windows[0],
        right=windows[1],
        width=grant.width,
        height=grant.height,
    )
    authority.record_check(handle, finished.check)
    return finished.images, finished.audio


def tail_segment(registry: Any, handle: object) -> tuple[Any, dict[str, Any] | None]:
    """Redeem a consume handle and return the stored pin window as IMAGE and AUDIO.

    AUDIO is None for an opening video without a sound track: the official guide node then pins
    the pictures alone.
    """

    binding = registry.redeem(handle, HandleRole.CONSUME)
    payload = registry.store.read(binding.sequence_id, binding.tail_ordinal)
    # The successor has not decoded yet, so its size is compared at its Finish; here the stored
    # size must lie within the bound, and the bytes below must match that recorded size.
    bounded_geometry(payload.width, payload.height, binding.width, binding.height)
    return window_tensors(payload)


def window_tensors(payload: Any) -> tuple[Any, dict[str, Any] | None]:
    """A held window as IMAGE and AUDIO, after its bytes were held to its geometry.

    AUDIO is None for a window without sound.
    """

    # CRITICAL: assert the exact extents here, before the official ``MiniMaxH3AddGuide`` sees them.
    # That node silently crops an image batch down to ``17k + 5`` frames by dropping frames and
    # crops audio only to the video's remaining duration; it never checks that the audio matches
    # the frames. A tail of 38 frames or 51,999 samples would be accepted and would pin the wrong
    # moment without any error. The counts are derived from the stored BYTES and the geometry, and
    # checked before any reshape: reshaping to ``PIN_FRAMES`` first would make this check true by
    # construction, and a short tail would then die as an untyped tensor error instead.
    frame_bytes = payload.height * payload.width * TAIL_FRAME_CHANNELS
    sample_bytes = payload.channels * PCM_BYTES_PER_SAMPLE
    if len(payload.frames) % frame_bytes != 0 or len(payload.frames) // frame_bytes != PIN_FRAMES:
        raise SequenceContinuationError("continuation_extent_video")
    silent = payload.channels == 0
    if len(payload.pcm) != PIN_SAMPLES * sample_bytes:
        raise SequenceContinuationError("continuation_extent_audio")
    torch = host.torch_module()
    frames = (
        torch.frombuffer(bytearray(payload.frames), dtype=torch.uint8)
        .reshape(PIN_FRAMES, payload.height, payload.width, TAIL_FRAME_CHANNELS)
        .float()
        / 255.0
    )
    if silent:
        return frames, None
    pcm = torch.frombuffer(bytearray(payload.pcm), dtype=torch.float32).reshape(
        1, payload.channels, PIN_SAMPLES
    )
    return frames, {"waveform": pcm, "sample_rate": SAMPLE_RATE}


class H3SequenceContinuationTailNode:
    """Return the previous segment's shown-end window for the official guide node."""

    NODE_ID = TAIL_NODE_ID
    __h3_context_node_id__ = TAIL_NODE_ID
    RETURN_TYPES = ("IMAGE", "AUDIO")
    RETURN_NAMES = ("images", "audio")
    FUNCTION = "execute"
    CATEGORY = "h3_context/continuation"
    DESCRIPTION = (
        "Supplies the end of the previous segment so a continuous join starts from the same "
        "picture and sound."
    )

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, tuple[object, dict[str, object]]]]:
        return {"required": {"handle": _HANDLE_INPUT}}

    @classmethod
    def VALIDATE_INPUTS(cls, handle: object) -> bool | str:
        problem = _handle_problem(handle)
        return True if problem is None else problem

    def execute(self, handle: str) -> tuple[Any, dict[str, Any] | None]:
        transitions = _transitions()
        if transitions.owns(handle):
            return window_tensors(transitions.redeem_window(handle))
        return tail_segment(_registry(), handle)


class H3SequenceContinuationFinishNode:
    """Trim the pin off a continuation decode and keep the shown-end window for the next segment."""

    NODE_ID = FINISH_NODE_ID
    __h3_context_node_id__ = FINISH_NODE_ID
    RETURN_TYPES = ("IMAGE", "AUDIO")
    # The output names differ from the input names on purpose: a node contract needs every socket
    # name unique across inputs and outputs, and the labels say what the node returns.
    RETURN_NAMES = ("trimmed_images", "trimmed_audio")
    FUNCTION = "execute"
    CATEGORY = "h3_context/continuation"
    DESCRIPTION = (
        "Removes the pinned lead-in from a continuous segment and keeps its ending for the next "
        "segment."
    )

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, tuple[object, dict[str, object]]]]:
        return {
            "required": {
                "images": ("IMAGE", {"tooltip": "The decoded frames of this segment."}),
                "audio": ("AUDIO", {"tooltip": "The decoded sound of this segment."}),
                "handle": _HANDLE_INPUT,
            }
        }

    @classmethod
    def VALIDATE_INPUTS(cls, handle: object) -> bool | str:
        problem = _handle_problem(handle)
        return True if problem is None else problem

    def execute(
        self, images: Any, audio: dict[str, Any], handle: str
    ) -> tuple[Any, dict[str, Any]]:
        transitions = _transitions()
        if transitions.owns(handle):
            return finish_try(transitions, handle, images, audio)
        return finish_segment(_registry(), handle, images, audio)


CONTINUATION_NODES: Final[dict[str, type[Any]]] = {
    TAIL_NODE_ID: H3SequenceContinuationTailNode,
    FINISH_NODE_ID: H3SequenceContinuationFinishNode,
}
CONTINUATION_DISPLAY_NAMES: Final[dict[str, str]] = {
    TAIL_NODE_ID: TAIL_DISPLAY_NAME,
    FINISH_NODE_ID: FINISH_DISPLAY_NAME,
}

__all__ = [
    "CONTINUATION_DISPLAY_NAMES",
    "CONTINUATION_NODES",
    "FINISH_DISPLAY_NAME",
    "FINISH_NODE_ID",
    "TAIL_DISPLAY_NAME",
    "TAIL_NODE_ID",
    "H3SequenceContinuationFinishNode",
    "H3SequenceContinuationTailNode",
    "finish_segment",
    "finish_try",
    "tail_segment",
    "window_tensors",
]
