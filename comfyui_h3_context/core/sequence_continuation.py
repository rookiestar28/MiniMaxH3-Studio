"""Pure arithmetic, closed vocabulary and handle bindings for continuous joins (route R-G/L).

A continuous join pins the shown end of segment N into the start of segment N+1 and trims that pin
off the successor's decode. Everything here is exact integer arithmetic over the H3 frame lattice
(``length.py`` stays the one authority for it); nothing imports a host module, a tensor library
or an adapter, so the same numbers are available to the nodes, the registry, the service and the
tests.

The numbers (measured by that stage and on the supplied host, re-derived here, not restated):

* the pin ``P`` is 39 frames = 52,000 samples at 32 kHz = 65 audio steps = 12 video tokens;
* a pinned segment that shows ``S`` seconds is generated at ``G = lattice_ceil(24 * S + 39)`` frames
  and decodes to ``round(5 * G / 3)`` audio steps of ``hop`` samples each;
* its head trim is exactly ``P`` frames and ``round(P * 4000 / 3)`` samples, and everything that
  remains is kept (the shown window is a prefix of what remains, so no hidden frame reaches the
  successor).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import Enum
from types import MappingProxyType
from typing import Final

from .canonical import canonical_fingerprint
from .contracts import TaskMode
from .length import FPS, TRAINED_MAX_FRAME_COUNT, align_frame_count

JOIN_CUT: Final = "cut"
JOIN_CONTINUATION_V1: Final = "continuation_v1"
JOIN_POLICIES: Final = (JOIN_CUT, JOIN_CONTINUATION_V1)
#: Why a continuous join ran as a cut (F18): the handle store found the predecessor's tail
#: expired, or it never held one. The closed set of ``degraded_join_reason``.
DEGRADED_JOIN_REASONS: Final = ("tail_expired", "tail_missing")
#: The one route this contract speaks: an in-graph pin and an in-graph trim (R-G/L).
CONTINUATION_ROUTE: Final = "r_g_l"

#: The pin window: 39 frames, 12 video tokens, 65 audio steps, 52,000 samples at 32 kHz.
PIN_FRAMES: Final = 39
PIN_TOKENS: Final = 12
PIN_AUDIO_STEPS: Final = 65
SAMPLE_RATE: Final = 32_000
PIN_SAMPLES: Final = PIN_FRAMES * SAMPLE_RATE // FPS
#: The audio VAE's decode hop, in samples per audio step. The Finish node reads the *observed* hop
#: from what it is given and only checks that it is a whole number; this is the documented value.
DECODE_HOP_SAMPLES: Final = 800
MAX_DECODE_HOP_SAMPLES: Final = 4_096

MIN_SHOWN_SECONDS: Final = 4
#: An unpinned segment may show what a cut segment shows.
MAX_UNPINNED_SHOWN_SECONDS: Final = 15
#: A pinned segment is trained up to 362 frames, which shows at most 13 s after the pin.
MAX_PINNED_SHOWN_SECONDS: Final = 13

#: Bytes of one stored tail: ``PIN_FRAMES`` uint8 RGB frames plus fp32 PCM of ``PIN_SAMPLES``.
TAIL_FRAME_CHANNELS: Final = 3
PCM_BYTES_PER_SAMPLE: Final = 4
MIB: Final = 1024 * 1024
MAX_TAIL_ENTRY_BYTES: Final = 128 * MIB
MAX_TAIL_LIVE_ENTRIES: Final = 2
MAX_TAIL_SEQUENCE_BYTES: Final = 256 * MIB
#: At most one live continuation sequence per host process (the managed sequence service holds one
#: sole entry), so the process bound equals the sequence bound.
MAX_TAIL_PROCESS_BYTES: Final = MAX_TAIL_SEQUENCE_BYTES
MAX_AUDIO_CHANNELS: Final = 8
MAX_FRAME_EDGE: Final = 8_192
#: The capture BOUND, not the canvas: a handle carries these as its upper bound by area (each edge
#: 1 to ``MAX_FRAME_EDGE``), and ``prepare``'s entry-size refusal budgets a tail at this area.
#:
#: CRITICAL, the invariant: a chain's size is the size its FIRST Finish decodes, which
#: the store records with the tail; every later segment must decode at its predecessor's recorded
#: size (X-10: a geometry change forces a cut). The backend never sees the size before the graph
#: runs, because the child inherits the served template's own dimension seam.
#: The failure an exact canvas caused: the supplied host's template sizes the anchor with a
#: ``ResolutionSelector`` (16:9, 0.4 MP) that renders 864x480, so every continuous join refused
#: ``continuation_geometry`` at segment 1's Finish.
#: Do not restore an exact canvas here, and do not read the size from a template or widget default
#: (the native widget default is 1344x768, which is how the wrong canvas looked right).
CONTEXT_CANVAS_WIDTH: Final = 1344
CONTEXT_CANVAS_HEIGHT: Final = 768
#: Stereo is what the host's audio decode produces; the binding's channel count is checked at the
#: Finish node, and the entry-size refusal at ``prepare`` uses this count.
CONTEXT_CANVAS_AUDIO_CHANNELS: Final = 2
#: The role the prepared context names for the pin guide, so a frontend tells it from a keyframe
#: guide (``first_frame`` and ``last_frame`` are keyframe roles; the splice and the owned-set filter
#: select guides by class today, and must select this one by this member instead, DF-1).
PIN_GUIDE_ROLE: Final = "continuation_pin"

#: The global task modes whose plans may join continuously: the one authority every gate reads
#: (the planner, the stored proposal, the partition check), mirrored by the frontend and pinned to
#: it by test. A mode is here because its seams met the measured rule on the supplied host; a mode
#: removed from it falls back to cuts at every gate at once, with the reason in the copy. The frame
#: modes are not here: their plans cut at every boundary.
CONTINUOUS_TASK_MODES: Final = frozenset({TaskMode.T2VA, TaskMode.REF2VA})
JOIN_POSITION_MIDDLE: Final = "middle"
JOIN_POSITION_LAST: Final = "last"
#: The one list of allowed joins: for a global mode and the position of the continued segment,
#: the only local shape that segment may have. The first segment is continued only from a video the
#: user already has (``continuous_join_allowed``, ``opening``), so the table holds no row for it; a
#: middle segment is neither the first nor the last.
#:
#: CRITICAL: a stored proposal is admitted against this list, keyed by the plan's global mode. A
#: rule written per local shape alone ("a joined segment is T2VA") would also admit a joined local
#: T2VA segment inside a Ref2VA plan, a shape the planner never builds.
CONTINUOUS_JOIN_SHAPES: Final = MappingProxyType(
    {
        (TaskMode.T2VA, JOIN_POSITION_MIDDLE): TaskMode.T2VA,
        (TaskMode.T2VA, JOIN_POSITION_LAST): TaskMode.T2VA,
        (TaskMode.REF2VA, JOIN_POSITION_MIDDLE): TaskMode.REF2VA,
        (TaskMode.REF2VA, JOIN_POSITION_LAST): TaskMode.REF2VA,
    }
)

_IDENTIFIER: Final = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z")
_FINGERPRINT: Final = re.compile(r"sha256:[0-9a-f]{64}\Z")
HANDLE_PATTERN: Final = re.compile(r"sch_[A-Za-z0-9_-]{22}\Z")


class SequenceContinuationError(ValueError):
    """A closed refusal at a continuation boundary.

    ``code`` is the typed refusal; ``reason`` is a closed sub-reason where the code has one (for
    ``continuation_tail_unavailable``: ``tail_expired`` or ``tail_missing``). The message never
    carries a path, a handle, a prompt or media.
    """

    def __init__(self, code: str, reason: str | None = None) -> None:
        self.code = code
        self.reason = reason
        super().__init__(code if reason is None else f"{code}:{reason}")


class HandleRole(str, Enum):
    """``capture``: the Finish node of segment N may trim and record its tail.
    ``consume``: the Tail node of segment N+1 may read N's tail."""

    CAPTURE = "capture"
    CONSUME = "consume"


def _int(value: object, code: str, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise SequenceContinuationError(code)
    return value


def lattice_generation_frames(shown_seconds: int, *, pinned: bool) -> int:
    """Frames the model generates for a segment that shows ``shown_seconds`` whole seconds.

    A pinned segment adds the pin to its target before aligning to the ``5 + 17k`` lattice; an
    unpinned segment aligns its shown length alone, exactly as a cut segment does.
    """

    high = MAX_PINNED_SHOWN_SECONDS if pinned else MAX_UNPINNED_SHOWN_SECONDS
    seconds = _int(shown_seconds, "continuation_shown_seconds", MIN_SHOWN_SECONDS, high)
    generated = align_frame_count(FPS * seconds + (PIN_FRAMES if pinned else 0))
    # CRITICAL: the trained ceiling is checked on the aligned value, not the requested one. S = 14
    # asks for 375 frames, aligns to 379 and leaves the trained 362; the bound above is derived from
    # this check, never the other way round.
    if generated > TRAINED_MAX_FRAME_COUNT:
        raise SequenceContinuationError("continuation_shown_seconds")
    return generated


def continuous_join_allowed(
    global_mode: TaskMode,
    ordinal: int,
    count: int,
    local_mode: TaskMode,
    *,
    opening: bool = False,
) -> bool:
    """Whether segment ``ordinal`` of ``count``, of local shape ``local_mode``, may be continued.

    ``opening`` says the plan continues a video the user already has: only then is segment 1
    joined, to that video, in the plan's own mode (a one-segment plan included).
    """

    if global_mode not in CONTINUOUS_TASK_MODES:
        return False
    if ordinal == 1:
        return opening and count >= 1 and local_mode is global_mode
    if not 2 <= ordinal <= count:
        return False
    position = JOIN_POSITION_LAST if ordinal == count else JOIN_POSITION_MIDDLE
    return CONTINUOUS_JOIN_SHAPES.get((global_mode, position)) is local_mode


def trim_sample_count(trim_frames: int) -> int:
    """``round(trim_frames * 4000 / 3)`` samples at 32 kHz, in exact integer arithmetic.

    ``4000 * n`` leaves a remainder of 0, 1 or 2 modulo 3, so no tie exists and adding one before
    the floor division is round-to-nearest.
    """

    frames = _int(trim_frames, "continuation_trim", 0, TRAINED_MAX_FRAME_COUNT)
    return (frames * 4000 + 1) // 3


def decoded_audio_steps(generated_frames: int) -> int:
    """``round(5 * G / 3)`` audio steps for ``G`` generated frames (40 steps a second at 24 fps)."""

    frames = _int(generated_frames, "continuation_generated_frames", 1, TRAINED_MAX_FRAME_COUNT)
    return (5 * frames + 1) // 3


def shown_frames(shown_seconds: int) -> int:
    return FPS * _int(shown_seconds, "continuation_shown_seconds", 1, MAX_UNPINNED_SHOWN_SECONDS)


def shown_samples(shown_seconds: int) -> int:
    return SAMPLE_RATE * _int(
        shown_seconds, "continuation_shown_seconds", 1, MAX_UNPINNED_SHOWN_SECONDS
    )


def tail_entry_bytes(width: int, height: int, channels: int = 2) -> int:
    """Exact bytes of one stored tail at a geometry: 39 uint8 RGB frames plus fp32 PCM."""

    edge_w = _int(width, "continuation_geometry", 1, MAX_FRAME_EDGE)
    edge_h = _int(height, "continuation_geometry", 1, MAX_FRAME_EDGE)
    audio_channels = _int(channels, "continuation_geometry", 1, MAX_AUDIO_CHANNELS)
    return (
        PIN_FRAMES * edge_h * edge_w * TAIL_FRAME_CHANNELS
        + audio_channels * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE
    )


def bounded_geometry(width: object, height: object, bound_width: int, bound_height: int) -> None:
    """Refuse ``continuation_geometry`` unless the size lies within a handle's capture bound.

    Each edge is a positive integer of at most ``MAX_FRAME_EDGE``, and the area is at most the
    bound's area, so a tail of this size never needs more bytes than ``prepare`` budgeted. The
    size itself is never fixed here: it is the chain's first decode (see ``CONTEXT_CANVAS_WIDTH``).
    """

    edge_w = _int(width, "continuation_geometry", 1, MAX_FRAME_EDGE)
    edge_h = _int(height, "continuation_geometry", 1, MAX_FRAME_EDGE)
    if edge_w * edge_h > bound_width * bound_height:
        raise SequenceContinuationError("continuation_geometry")


@dataclass(frozen=True, slots=True)
class ContinuationShape:
    """What one continuation segment must look like at the Finish node, and what it keeps."""

    shown_seconds: int
    pinned: bool
    generated_frames: int
    trim_frames: int
    trim_samples: int
    kept_frames: int
    decoded_steps: int
    shown_frames: int
    shown_samples: int

    @classmethod
    def for_segment(cls, shown_seconds: int, *, pinned: bool) -> ContinuationShape:
        generated = lattice_generation_frames(shown_seconds, pinned=pinned)
        trim = PIN_FRAMES if pinned else 0
        return cls(
            shown_seconds=shown_seconds,
            pinned=pinned,
            generated_frames=generated,
            trim_frames=trim,
            trim_samples=trim_sample_count(trim),
            kept_frames=generated - trim,
            decoded_steps=decoded_audio_steps(generated),
            shown_frames=shown_frames(shown_seconds),
            shown_samples=shown_samples(shown_seconds),
        )

    def observed_hop(self, decoded_samples: int) -> int:
        """The decode hop implied by the samples the host actually returned.

        The count must be a whole number of audio steps. An off-by-one step count is never a whole
        multiple of the expected steps for any plausible hop, so it is refused here and not rounded.
        """

        samples = _int(
            decoded_samples, "continuation_extent_audio", 1, 10_000 * MAX_DECODE_HOP_SAMPLES
        )
        if samples % self.decoded_steps != 0:
            raise SequenceContinuationError("continuation_extent_audio")
        hop = samples // self.decoded_steps
        if not 1 <= hop <= MAX_DECODE_HOP_SAMPLES:
            raise SequenceContinuationError("continuation_extent_audio")
        # The shown window must lie inside what remains after the trim.
        if samples < self.trim_samples + self.shown_samples:
            raise SequenceContinuationError("continuation_extent_audio")
        return hop

    def check_decoded(self, frames: int, samples: int) -> int:
        """Validate a decode of exactly ``G`` frames and a whole number of steps; return the hop."""

        if frames != self.generated_frames:
            raise SequenceContinuationError("continuation_extent_video")
        return self.observed_hop(samples)

    def tail_window(self) -> tuple[int, int, int, int]:
        """The shown-end window of the *trimmed* content: ``(frame_start, frame_stop, s0, s1)``.

        D-05: the window ends at the shown end, never at the end of what is kept, so frames that
        exist only to fill the lattice never reach the successor.
        """

        return (
            self.shown_frames - PIN_FRAMES,
            self.shown_frames,
            self.shown_samples - PIN_SAMPLES,
            self.shown_samples,
        )


@dataclass(frozen=True, slots=True)
class ContinuationHandleBinding:
    """The server-side facts one opaque handle stands for; the handle carries none of them."""

    role: HandleRole
    sequence_id: str
    ordinal: int
    attempt_epoch: int
    predecessor_terminal_fingerprint: str | None
    shown_seconds: int
    generated_frames: int
    trim_frames: int
    record_tail: bool
    width: int
    height: int
    route: str
    expires_at: float
    schema: str = "h3.context.sequence_continuation_binding.v1"
    #: Segment 1 of a plan that continues a user's video: pinned to that video's tail (ordinal 0).
    opening: bool = False

    def __post_init__(self) -> None:
        if type(self.role) is not HandleRole:
            raise SequenceContinuationError("handle_binding")
        if type(self.sequence_id) is not str or _IDENTIFIER.fullmatch(self.sequence_id) is None:
            raise SequenceContinuationError("handle_binding")
        _int(self.ordinal, "handle_binding", 1, 15)
        _int(self.attempt_epoch, "handle_binding", 1, 2)
        if self.route != CONTINUATION_ROUTE:
            raise SequenceContinuationError("handle_binding")
        if type(self.record_tail) is not bool:
            raise SequenceContinuationError("handle_binding")
        _int(self.width, "continuation_geometry", 1, MAX_FRAME_EDGE)
        _int(self.height, "continuation_geometry", 1, MAX_FRAME_EDGE)
        if isinstance(self.expires_at, bool) or not isinstance(self.expires_at, (int, float)):
            raise SequenceContinuationError("handle_binding")
        pinned = self.trim_frames == PIN_FRAMES
        if self.trim_frames not in (0, PIN_FRAMES):
            raise SequenceContinuationError("continuation_trim")
        shape = ContinuationShape.for_segment(self.shown_seconds, pinned=pinned)
        if shape.generated_frames != self.generated_frames:
            raise SequenceContinuationError("handle_binding")
        # IMPORTANT: a pinned segment 1 reads the tail kept under ordinal 0, which only the
        # opening video writes. Without the mark it stays refused, so a plan with no opening video
        # can never issue a first handle that waits for a tail that cannot exist.
        if type(self.opening) is not bool or (self.opening and (self.ordinal != 1 or not pinned)):
            raise SequenceContinuationError("handle_binding")
        first_without_opening = self.ordinal < 2 and not self.opening
        predecessor = self.predecessor_terminal_fingerprint
        if self.role is HandleRole.CONSUME:
            # A consume handle exists only for a pinned successor, and it never captures.
            if not pinned or self.record_tail or predecessor is None:
                raise SequenceContinuationError("handle_binding")
            if first_without_opening:
                raise SequenceContinuationError("handle_binding")
        else:
            # The Finish node of a segment with no predecessor trims nothing and has no fingerprint.
            if pinned != (predecessor is not None) or (pinned and first_without_opening):
                raise SequenceContinuationError("handle_binding")
        if predecessor is not None and (
            type(predecessor) is not str or _FINGERPRINT.fullmatch(predecessor) is None
        ):
            raise SequenceContinuationError("handle_binding")
        # A segment that neither trims nor records has nothing for a Finish node to do.
        if self.role is HandleRole.CAPTURE and not pinned and not self.record_tail:
            raise SequenceContinuationError("handle_binding")
        # Refuse at the cheapest point a geometry whose tail cannot be kept.
        if tail_entry_bytes(self.width, self.height) > MAX_TAIL_ENTRY_BYTES and (
            self.record_tail or self.role is HandleRole.CONSUME
        ):
            raise SequenceContinuationError("continuation_entry_too_large")

    @property
    def shape(self) -> ContinuationShape:
        return ContinuationShape.for_segment(
            self.shown_seconds, pinned=self.trim_frames == PIN_FRAMES
        )

    @property
    def tail_ordinal(self) -> int:
        """The ordinal whose tail this handle writes (capture) or reads (consume)."""

        return self.ordinal - 1 if self.role is HandleRole.CONSUME else self.ordinal


TRIM_RECEIPT_SCHEMA: Final = "h3.context.sequence_continuation_trim_receipt.v1"
TRIM_CONTRACT_SCHEMA: Final = "h3.context.sequence_continuation_trim_contract.v1"


def trim_contract_fingerprint() -> str:
    """The fingerprint of the one fixed trim a continuous join promises.

    A planning-time boundary receipt cannot cite a run's :class:`ContinuationTrimReceipt` (it does
    not exist yet and carries run identity), so it cites this constant: the route and the exact
    pin and trim extents every Finish node must meet. A change to any of them changes the value.
    """

    return canonical_fingerprint(
        {
            "schema": TRIM_CONTRACT_SCHEMA,
            "route": CONTINUATION_ROUTE,
            "pin_frames": PIN_FRAMES,
            "head_trim_frames": PIN_FRAMES,
            "pin_samples": PIN_SAMPLES,
            "trim_samples": trim_sample_count(PIN_FRAMES),
            "sample_rate": SAMPLE_RATE,
        }
    )


@dataclass(frozen=True, slots=True)
class ContinuationTrimReceipt:
    """What one Finish node did, as numbers only: no handle, path, prompt or media.

    The receipt is what a later boundary receipt cites, so it carries the facts that make a trim
    checkable (the generated and kept extents and the observed hop) and none that identify content.
    """

    sequence_id: str
    ordinal: int
    attempt_epoch: int
    route: str
    shown_seconds: int
    generated_frames: int
    trim_frames: int
    trim_samples: int
    kept_frames: int
    decoded_samples: int
    observed_hop: int
    tail_recorded: bool
    schema: str = TRIM_RECEIPT_SCHEMA

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "sequence_id": self.sequence_id,
            "ordinal": self.ordinal,
            "attempt_epoch": self.attempt_epoch,
            "route": self.route,
            "shown_seconds": self.shown_seconds,
            "generated_frames": self.generated_frames,
            "trim_frames": self.trim_frames,
            "trim_samples": self.trim_samples,
            "kept_frames": self.kept_frames,
            "decoded_samples": self.decoded_samples,
            "observed_hop": self.observed_hop,
            "tail_recorded": self.tail_recorded,
        }

    @property
    def fingerprint(self) -> str:
        return canonical_fingerprint(self.to_wire())


CONTINUATION_READINESS_SCHEMA: Final = "h3.context.continuation_readiness.v1"
#: The closed reasons a continuous join can be unavailable, in the order the probe checks them.
#: Each names a missing capability, never a version, a revision or a digest.
CONTINUATION_UNAVAILABLE_REASONS: Final = (
    "host_modules",
    "template_endpoints",
    "grid_constants",
    "guide_node",
    "guide_schema",
    "layout_behaviour",
)


@dataclass(frozen=True, slots=True)
class ContinuationReadiness:
    """Whether this host can run a continuous join, as one observed fact.

    ``available`` carries no reason; ``unavailable`` carries exactly one closed reason. The value
    is content-free: it names a missing capability and nothing that identifies a host, a path or a
    version. A cut sequence never consults it.
    """

    available: bool
    reason: str | None = None
    schema: str = CONTINUATION_READINESS_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != CONTINUATION_READINESS_SCHEMA or type(self.available) is not bool:
            raise SequenceContinuationError("continuation_readiness")
        if self.available != (self.reason is None) or (
            self.reason is not None and self.reason not in CONTINUATION_UNAVAILABLE_REASONS
        ):
            raise SequenceContinuationError("continuation_readiness")

    @classmethod
    def unavailable(cls, reason: str) -> ContinuationReadiness:
        return cls(False, reason)

    def to_wire(self) -> dict[str, object]:
        return {"schema": self.schema, "available": self.available, "reason": self.reason}


__all__ = [
    "DEGRADED_JOIN_REASONS",
    "CONTINUATION_READINESS_SCHEMA",
    "CONTINUATION_UNAVAILABLE_REASONS",
    "TRIM_CONTRACT_SCHEMA",
    "TRIM_RECEIPT_SCHEMA",
    "trim_contract_fingerprint",
    "ContinuationReadiness",
    "ContinuationTrimReceipt",
    "CONTEXT_CANVAS_AUDIO_CHANNELS",
    "CONTEXT_CANVAS_HEIGHT",
    "CONTEXT_CANVAS_WIDTH",
    "CONTINUATION_ROUTE",
    "CONTINUOUS_JOIN_SHAPES",
    "CONTINUOUS_TASK_MODES",
    "DECODE_HOP_SAMPLES",
    "HANDLE_PATTERN",
    "JOIN_CONTINUATION_V1",
    "JOIN_CUT",
    "JOIN_POLICIES",
    "JOIN_POSITION_LAST",
    "JOIN_POSITION_MIDDLE",
    "MAX_AUDIO_CHANNELS",
    "MAX_DECODE_HOP_SAMPLES",
    "MAX_FRAME_EDGE",
    "MAX_PINNED_SHOWN_SECONDS",
    "MAX_TAIL_ENTRY_BYTES",
    "MAX_TAIL_LIVE_ENTRIES",
    "MAX_TAIL_PROCESS_BYTES",
    "MAX_TAIL_SEQUENCE_BYTES",
    "MAX_UNPINNED_SHOWN_SECONDS",
    "MIB",
    "MIN_SHOWN_SECONDS",
    "PCM_BYTES_PER_SAMPLE",
    "PIN_AUDIO_STEPS",
    "PIN_FRAMES",
    "PIN_GUIDE_ROLE",
    "PIN_SAMPLES",
    "PIN_TOKENS",
    "SAMPLE_RATE",
    "TAIL_FRAME_CHANNELS",
    "ContinuationHandleBinding",
    "ContinuationShape",
    "HandleRole",
    "SequenceContinuationError",
    "continuous_join_allowed",
    "decoded_audio_steps",
    "lattice_generation_frames",
    "shown_frames",
    "shown_samples",
    "tail_entry_bytes",
    "trim_sample_count",
]
