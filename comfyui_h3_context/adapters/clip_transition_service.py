"""The one open clip transition: what ``check``, ``begin``, ``complete`` and ``cancel`` do.

The browser queues each try and reports its end; everything that decides stays here. At most one
operation is open. It holds the two windows and the finished tries in memory until the transition is
placed or the operation ends.

Two kinds of lock: the service's guards the operation table only and is never held over the editor
registry or the media tools; each operation's own lock orders ``complete``, ``cancel`` and a newer
``begin``, so what came first finishes.
"""

from __future__ import annotations

import asyncio
import itertools
import logging
import secrets
import sys
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Final, cast

from ..core.canonical import canonical_fingerprint
from ..core.clip_transition import (
    CheckResult,
    ClipSize,
    ClipTransitionError,
    Movement,
    Side,
    TransitionCut,
    better_try,
    cut_notes,
    dry_run_placement,
    generation_size,
    plan_placement,
    prompt_text,
    read_cut,
    window_pictures,
)
from ..core.clip_transition_protocol import (
    MAX_REQUEST_BYTES,
    REQUEST_SCHEMA,
    ROUTE,
    BeginRequest,
    CancelRequest,
    CheckRequest,
    ClipTransitionRequest,
    ClipTransitionRequestError,
    CompleteRequest,
    SavedOutput,
    cancelled_answer,
    decode_request,
    eligible_answer,
    ended_answer,
    not_placed_answer,
    placed_answer,
    refused_answer,
    run_answer,
)
from ..core.contracts import MediaKind
from ..core.errors import ContractValidationError
from ..core.nle_authoring_contract import NleAuthoringState
from ..core.reference_set_authoring import (
    AdmittedSourceInput,
    ReferenceSetState,
    apply_video_source_batch,
)
from ..core.segment_artifacts import SegmentArtifactReceipt
from ..core.sequence_continuation import SequenceContinuationError
from ..core.timeline_authoring import NleCommand
from .authoring_render_source import PreparedAuthoringHistory
from .authoring_source_binding import AuthoringSourceBindingError
from .boundary_excerpt_media import BoundaryExcerptMediaError, BoundaryExcerptReader
from .clip_transition_authority import ClipTransitionAuthority, TryHandles
from .clip_transition_claim import ClipTransitionOutputClaim, EditorLife
from .clip_transition_host import host_runs_transition
from .clip_transition_output import ClipTransitionStore, output_prefix, read_saved_output
from .clip_transition_sources import read_transition_window, shown_sizes
from .comfyui_authoring_workspace import (
    AuthoringWorkbenchError,
    AuthoringWorkspaceRegistry,
    TransitionPlacer,
    TransitionView,
)
from .comfyui_route_seam import RoutePolicy, RouteResult, register_owned_route
from .media_runtime_manager import MediaRuntimeBusy
from .recovery_owner import request_is_loopback
from .segment_artifact_store import ArtifactStoreError, PrivateSegmentArtifactStore
from .sequence_continuation_store import TailPayload

if TYPE_CHECKING:
    from .media_runtime_manager import MediaRuntimeBinding

_LOGGER: Final = logging.getLogger(__name__)

# CRITICAL: each try lives this long from its start: the one-hour limit of a queued generation and
# 300 s. Never the 900 s of an idle lease: Finish runs at the very end of the generation, so a
# shorter life loses every result of a slow machine.
LIFE_SECONDS: Final = 3_900.0
#: One deadline for a whole ``begin`` or ``complete``; the page waits 90 s.
DEADLINE_SECONDS: Final = 75.0
_ACTIVATION_SECONDS: Final = 10.0
_KEPT_OPERATIONS: Final = 16
#: A seed the page can hold exactly.
_SEED_BITS: Final = 52
_PROVISIONAL: Final = "transition-provisional"
#: 80 pictures at 24 a second, rounded up.
_PROVISIONAL_MILLISECONDS: Final = 3_334
_STATUS_CODES: Final = {
    "superseded": "transition_superseded",
    "over": "transition_over",
    "cancelled": "transition_stale",
    "done": "transition_stale",
}

#: ``(claim, deadline)`` to one of the answer's ``retained`` words. Never raises.
Keeper = Callable[[ClipTransitionOutputClaim, float], str]


@dataclass(slots=True, repr=False)
class _Read:
    """A finished try, read once when it was reported."""

    payload: bytes
    check: CheckResult
    #: Set once this video was written to the store; a second placement uses the same entry.
    kept: tuple[SegmentArtifactReceipt, PrivateSegmentArtifactStore] | None = None


@dataclass(slots=True, repr=False)
class _Held:
    """Everything of an operation that has a size. It is dropped as one reference."""

    left: TailPayload
    right: TailPayload
    reads: dict[int, _Read] = field(default_factory=dict)


@dataclass(slots=True, repr=False, eq=False)
class _Operation:
    operation_id: str
    editor: str
    #: The order of arrival of its ``begin``; the newest wins.
    order: int
    cut: TransitionCut
    width: int
    height: int
    #: The prompt text. It holds the user's words and stays out of ``repr`` and every log.
    text: str
    fast_generation: bool
    steps: int
    life: EditorLife
    held: _Held | None
    handles: TryHandles | None = None
    attempt: int = 1
    seed: int = 0
    expires_at: float = 0.0
    status: str = "open"
    #: A finished try found no room in the list: the page offers to place it again.
    waiting: bool = False
    answers: dict[int, dict[str, object]] = field(default_factory=dict)
    lock: threading.Lock = field(default_factory=threading.Lock)


class _Cancellation:
    def __init__(self, cancelled: Callable[[], bool]) -> None:
        self._cancelled = cancelled

    def is_cancelled(self) -> bool:
        return self._cancelled()


def _never() -> bool:
    return False


def _not_kept(_claim: ClipTransitionOutputClaim, _deadline: float) -> str:
    return "unavailable"


@contextmanager
def _host_media(deadline: float) -> Iterator[MediaRuntimeBinding | None]:
    """The active pair, held against a runtime change; ``None`` without one."""

    from .comfyui_media_runtime import media_runtime_lease
    from .media_runtime_manager import media_runtime_manager

    manager = media_runtime_manager()
    if manager.ensure(deadline=min(deadline, time.monotonic() + _ACTIVATION_SECONDS)) is None:
        yield None
        return
    with media_runtime_lease():
        yield manager.current()


def _host_output_root() -> Path:
    factory = getattr(sys.modules.get("folder_paths"), "get_output_directory", None)
    value = factory() if callable(factory) else None
    if type(value) is not str or not value:
        raise ClipTransitionError("source_unavailable")
    return Path(value)


def _code_of(error: BaseException) -> str:
    """The wire's code for an expected failure of a collaborator."""

    if isinstance(error, AuthoringWorkbenchError):
        # The table has no word for a deadline; the page may ask the same again, as for busy.
        return "workspace_busy" if error.code in {"timed_out", "cancelled"} else error.code
    if isinstance(error, BoundaryExcerptMediaError):
        return "workspace_busy" if error.code == "cancelled" else error.code
    if isinstance(error, AuthoringSourceBindingError):
        if error.code in {"timed_out", "cancelled"}:
            return "workspace_busy"
        return "source_stale" if error.code == "source_stale" else "source_unavailable"
    if isinstance(error, MediaRuntimeBusy):
        return "media_tools_unavailable"
    if isinstance(error, ArtifactStoreError):
        return "capacity" if error.code.startswith("capacity") else "internal_invariant"
    if isinstance(error, SequenceContinuationError):
        return "capacity" if error.code == "handle_capacity" else "internal_invariant"
    return "internal_invariant"


@contextmanager
def _closed_refusals() -> Iterator[None]:
    """Every expected failure leaves as ``ClipTransitionError``."""

    try:
        yield
    except (
        AuthoringWorkbenchError,
        AuthoringSourceBindingError,
        ArtifactStoreError,
        BoundaryExcerptMediaError,
        MediaRuntimeBusy,
        SequenceContinuationError,
    ) as error:
        raise ClipTransitionError(_code_of(error)) from None


def _require_room(reference: ReferenceSetState) -> None:
    """One more video of 80 pictures fits into the list, by the list's own rule."""

    provisional = AdmittedSourceInput(
        source_id=_PROVISIONAL,
        kind=MediaKind.VIDEO,
        fingerprint=canonical_fingerprint({"schema": REQUEST_SCHEMA, "provisional": True}),
        duration_milliseconds=_PROVISIONAL_MILLISECONDS,
    )
    try:
        apply_video_source_batch(reference, (provisional,))
    except ContractValidationError:
        raise ClipTransitionError("transition_source_limit") from None


class ClipTransitionService:
    def __init__(
        self,
        *,
        registry: AuthoringWorkspaceRegistry,
        authority: ClipTransitionAuthority,
        store: ClipTransitionStore | None = None,
        media: Callable[[float], AbstractContextManager[MediaRuntimeBinding | None]] = _host_media,
        reader: Callable[[Path, Path], BoundaryExcerptReader] = BoundaryExcerptReader,
        host_runs: Callable[[], bool] = host_runs_transition,
        output_root: Callable[[], Path] = _host_output_root,
        clock: Callable[[], float] = time.monotonic,
        seed: Callable[[], int] = lambda: secrets.randbits(_SEED_BITS),
    ) -> None:
        self._registry = registry
        # IMPORTANT: ``clock`` and the authority's clock must be the same: handles expire on it.
        self._authority = authority
        self._store = ClipTransitionStore() if store is None else store
        self._media = media
        self._reader = reader
        self._host_runs = host_runs
        self._output_root = output_root
        self._clock = clock
        self._seed = seed
        self._lock = threading.Lock()
        self._operations: OrderedDict[str, _Operation] = OrderedDict()
        self._arrivals = itertools.count(1)
        self._newest = 0

    # ------------------------------------------------------------------ the operation table

    def _end(self, operation: _Operation, status: str) -> None:
        """Drop what has a size and retire the handles. The caller holds the service's lock."""

        operation.status = status
        operation.held = None
        operation.waiting = False
        if status != "done":
            operation.answers = {}
        if operation.handles is not None:
            self._authority.retire(operation.handles)

    def _sweep(self) -> None:
        now = self._clock()
        for operation in self._operations.values():
            if operation.status in ("open", "done") and (
                operation.expires_at <= now or not operation.life.alive
            ):
                self._end(operation, "over")

    def _editor_ended(self, operation: _Operation) -> None:
        # CRITICAL: runs under the editor registry's lock. It takes neither the service's lock nor
        # the operation's: a ``complete`` holds the operation's lock while it calls the registry,
        # so taking it here would deadlock. It swaps one reference and retires the handles.
        operation.held = None
        if operation.handles is not None:
            self._authority.retire(operation.handles)

    def _find(self, editor: str, operation_id: str) -> _Operation:
        with self._lock:
            self._sweep()
            operation = self._operations.get(operation_id)
        if operation is None or operation.editor != editor:
            raise ClipTransitionError("transition_stale")
        return operation

    @contextmanager
    def _turn(self, operation: _Operation, deadline: float) -> Iterator[None]:
        if not operation.lock.acquire(timeout=max(0.0, deadline - self._clock())):
            raise ClipTransitionError("workspace_busy")
        try:
            yield
        finally:
            operation.lock.release()

    def _publish(self, operation: _Operation, deadline: float) -> None:
        """Make ``operation`` the open one, after whatever the present one is doing."""

        while True:
            with self._lock:
                self._sweep()
                if operation.order < self._newest:
                    raise ClipTransitionError("transition_superseded")
                if not operation.life.alive:
                    raise ClipTransitionError("authoring_gone")
                present = next(
                    (row for row in self._operations.values() if row.status == "open"), None
                )
                if present is None:
                    self._newest = operation.order
                    self._operations[operation.operation_id] = operation
                    while len(self._operations) > _KEPT_OPERATIONS:
                        del self._operations[
                            next(
                                key for key, row in self._operations.items() if row.status != "open"
                            )
                        ]
                    return
            with self._turn(present, deadline), self._lock:
                if present.status == "open":
                    self._end(present, "superseded")

    # ------------------------------------------------------------------ check and begin

    def _conditions(
        self, view: TransitionView, left_clip_id: str, right_clip_id: str
    ) -> tuple[TransitionCut, ClipSize, tuple[int, int]]:
        """Every condition the editor's state decides. Reads no media."""

        sizes = shown_sizes(view.prepared)
        cut = read_cut(view.state, left_clip_id, right_clip_id, sizes)
        size = sizes[cut.left.asset_id]
        generated = generation_size(size)
        _require_room(view.reference)
        window_pictures(view.state, cut, "left")
        window_pictures(view.state, cut, "right")
        dry_run_placement(view.state, cut, clip_id=_PROVISIONAL, generated=generated)
        return cut, size, generated

    def check(self, request: CheckRequest) -> dict[str, object]:
        with _closed_refusals():
            view = self._registry.transition_view(request.authoring_workspace_handle)
            cut, size, (width, height) = self._conditions(
                view, request.left_clip_id, request.right_clip_id
            )
            notes = cut_notes(view.state, cut)
            with self._lock:
                self._sweep()
                other = next(
                    (
                        "waiting" if row.waiting else "running"
                        for row in self._operations.values()
                        if row.status == "open"
                    ),
                    "none",
                )
            return eligible_answer(
                width=width,
                height=height,
                smaller=width < size.width or height < size.height,
                removes_transition=notes.removes_transition,
                removes_fade_out=notes.removes_fade_out,
                removes_fade_in=notes.removes_fade_in,
                locked_tracks_after=notes.locked_tracks_after,
                other=other,
            )

    def _read_windows(
        self,
        view: TransitionView,
        cut: TransitionCut,
        width: int,
        height: int,
        deadline: float,
        cancelled: Callable[[], bool],
    ) -> tuple[TailPayload, TailPayload]:
        sources = view.binding
        if sources is None:
            raise ClipTransitionError("render_sources_unavailable")
        with self._media(deadline) as binding:
            if binding is None:
                raise ClipTransitionError("media_tools_unavailable")
            reader = self._reader(binding.ffmpeg_path, binding.ffprobe_path)
            cancellation = _Cancellation(cancelled)

            def read(side: Side) -> TailPayload:
                return read_transition_window(
                    sources,
                    window_pictures(view.state, cut, side),
                    reader,
                    width=width,
                    height=height,
                    deadline=deadline,
                    cancellation=cancellation,
                )

            return read("left"), read("right")

    def _start_try(self, operation: _Operation, held: _Held, attempt: int) -> None:
        expires_at = self._clock() + LIFE_SECONDS
        handles = self._authority.issue(
            left=held.left,
            right=held.right,
            width=operation.width,
            height=operation.height,
            expires_at=expires_at,
        )
        if operation.handles is not None:
            self._authority.retire(operation.handles)
        operation.handles = handles
        operation.attempt = attempt
        operation.expires_at = expires_at
        operation.seed = self._seed()

    def _run_answer(self, operation: _Operation, held: _Held) -> dict[str, object]:
        handles = operation.handles
        if handles is None:  # pragma: no cover - set by ``_start_try``
            raise ClipTransitionError("internal_invariant")
        return run_answer(
            operation_id=operation.operation_id,
            attempt=operation.attempt,
            output_prefix=output_prefix(operation.operation_id, operation.attempt),
            text=operation.text,
            noise_seed=operation.seed,
            width=operation.width,
            height=operation.height,
            fast_generation=operation.fast_generation,
            steps=operation.steps,
            left_handle=handles.left,
            left_has_sound=bool(held.left.pcm),
            right_handle=handles.right,
            right_has_sound=bool(held.right.pcm),
            capture_handle=handles.capture,
        )

    def begin(
        self, request: BeginRequest, *, cancelled: Callable[[], bool] = _never
    ) -> dict[str, object]:
        with _closed_refusals():
            deadline = self._clock() + DEADLINE_SECONDS
            order = next(self._arrivals)
            view = self._registry.transition_view(request.authoring_workspace_handle)
            text = prompt_text(
                cast(Movement, request.movement),
                request.first_description,
                request.second_description,
            )
            cut, _, (width, height) = self._conditions(
                view, request.left_clip_id, request.right_clip_id
            )
            if not self._host_runs():
                raise ClipTransitionError("transition_host_unsupported")
            held = _Held(*self._read_windows(view, cut, width, height, deadline, cancelled))
            operation = _Operation(
                operation_id="transition-" + secrets.token_hex(16),
                editor=request.authoring_workspace_handle,
                order=order,
                cut=cut,
                width=width,
                height=height,
                text=text,
                fast_generation=request.fast_generation,
                steps=request.steps,
                life=view.life,
                held=held,
            )
            self._start_try(operation, held, 1)
            operation.life.when_ended(lambda: self._editor_ended(operation))
            try:
                self._publish(operation, deadline)
            except BaseException:
                self._editor_ended(operation)
                raise
            return self._run_answer(operation, held)

    # ------------------------------------------------------------------ complete and cancel

    def cancel(self, request: CancelRequest) -> dict[str, object]:
        with _closed_refusals():
            operation = self._find(request.authoring_workspace_handle, request.operation_id)
            with self._turn(operation, self._clock() + DEADLINE_SECONDS), self._lock:
                self._sweep()
                if operation.status == "open":
                    self._end(operation, "cancelled")
                elif operation.status != "cancelled":
                    raise ClipTransitionError(_STATUS_CODES[operation.status])
            return cancelled_answer(operation.operation_id)

    def complete(
        self,
        request: CompleteRequest,
        *,
        cancelled: Callable[[], bool] = _never,
        keep: Keeper = _not_kept,
    ) -> dict[str, object]:
        with _closed_refusals():
            deadline = self._clock() + DEADLINE_SECONDS
            operation = self._find(request.authoring_workspace_handle, request.operation_id)
            with self._turn(operation, deadline):
                with self._lock:
                    self._sweep()
                    status = operation.status
                if status not in ("open", "done"):
                    raise ClipTransitionError(_STATUS_CODES[status])
                answered = operation.answers.get(request.attempt)
                if answered is not None:
                    return answered
                if status != "open" or request.attempt != operation.attempt:
                    raise ClipTransitionError("transition_stale")
                try:
                    with _closed_refusals():
                        answer = self._decide(operation, request, deadline, cancelled, keep)
                except ClipTransitionError:
                    # The editor ended while this ran: that is the reason, whatever failed first.
                    if not operation.life.alive:
                        raise ClipTransitionError("transition_over") from None
                    raise
                operation.answers[request.attempt] = answer
                return answer

    def _read_try(self, operation: _Operation, attempt: int, output: SavedOutput) -> _Read:
        payload = read_saved_output(self._output_root(), operation.operation_id, attempt, output)
        handles = operation.handles
        check = None if handles is None else self._authority.check_of(handles.capture)
        if check is None:
            # No Finish of this try ran, so the file is not this try's.
            raise ClipTransitionError("transition_output_refused")
        return _Read(payload, check)

    def _decide(
        self,
        operation: _Operation,
        request: CompleteRequest,
        deadline: float,
        cancelled: Callable[[], bool],
        keep: Keeper,
    ) -> dict[str, object]:
        held = operation.held
        if held is None:
            raise ClipTransitionError("transition_over")
        attempt = request.attempt
        read = held.reads.get(attempt)
        if read is None and request.output is not None:
            # Read once, on arrival: the bytes survive a cleaned output folder.
            read = held.reads[attempt] = self._read_try(operation, attempt, request.output)
        # Whatever ends the second try, the user keeps the first: that generation is paid for. A
        # video the editor refused is forgotten, so the first may be missing as well.
        first = held.reads.get(1) if attempt == 2 else None
        if read is None:
            if first is None:
                with self._lock:
                    self._end(operation, "done")
                return ended_answer(operation.operation_id)
            chosen, connects = first, False
        elif read.check.connects:
            chosen, connects = read, True
        elif attempt == 1:
            return self._second_try(operation, held)
        else:
            takes_first = first is not None and better_try(first.check, read.check) == 1
            chosen = first if first is not None and takes_first else read
            connects = False
        return self._place(operation, held, chosen, connects, deadline, cancelled, keep)

    def _second_try(self, operation: _Operation, held: _Held) -> dict[str, object]:
        self._start_try(operation, held, 2)
        handles = operation.handles
        with self._lock:
            self._sweep()
            if operation.status != "open" and handles is not None:
                # CRITICAL: the editor ended, or the operation's life passed, while this try was
                # read. What ended it retired the first try's handles, before these existed; left
                # alone they would hold both windows for a whole life.
                self._authority.retire(handles)
                raise ClipTransitionError("transition_over")
        return self._run_answer(operation, held)

    def _placer(self, operation: _Operation) -> TransitionPlacer:
        def place(
            state: NleAuthoringState,
            sources: PreparedAuthoringHistory,
            asset_id: str,
            clip_id: str,
        ) -> tuple[NleCommand, ...] | str:
            made_for = operation.cut
            try:
                present = read_cut(
                    state, made_for.left.clip_id, made_for.right.clip_id, shown_sizes(sources)
                )
            except ClipTransitionError:
                return "cut_changed"
            if present != made_for:
                return "cut_changed"
            try:
                placement = plan_placement(
                    state,
                    present,
                    asset_id=asset_id,
                    clip_id=clip_id,
                    generated=(operation.width, operation.height),
                )
            except ClipTransitionError as error:
                if error.code == "transition_timeline_full":
                    return "timeline_full"
                return "placement_unavailable"
            return placement.commands

        return place

    def _place(
        self,
        operation: _Operation,
        held: _Held,
        chosen: _Read,
        connects: bool,
        deadline: float,
        cancelled: Callable[[], bool],
        keep: Keeper,
    ) -> dict[str, object]:
        try:
            view = self._registry.transition_view(operation.editor)
            # Before anything is written: a video that does not enter the list stays in memory.
            _require_room(view.reference)
            with self._media(deadline) as binding:
                if binding is None:
                    raise ClipTransitionError("media_tools_unavailable")
                if chosen.kept is None:
                    # CRITICAL: a committed entry of that store cannot be deleted, only left to
                    # expire. Nothing that is not going into the list is written there.
                    chosen.kept = self._store.keep(
                        chosen.payload,
                        editor_handle=operation.editor,
                        editor_revision=view.state.workspace_revision,
                        operation_id=operation.operation_id,
                        width=operation.width,
                        height=operation.height,
                    )
                receipt, store = chosen.kept
                admission = self._registry.admit_transition_output(
                    operation.editor,
                    operation_id=operation.operation_id,
                    receipt=receipt,
                    store=store,
                    media_adapter=binding.adapter,
                    place=self._placer(operation),
                    deadline=deadline,
                    cancelled=cancelled,
                )
        except ClipTransitionError as error:
            if error.code == "transition_source_limit":
                operation.waiting = True
            elif error.code == "transition_output_refused":
                # Not a video the editor can admit. It is forgotten, whichever try made it, so the
                # page's report without a video places what is left or ends the operation.
                held.reads = {
                    number: read for number, read in held.reads.items() if read is not chosen
                }
            raise
        # CRITICAL: the video is in the editor now. The operation ends before anything else can
        # fail, or the same request would place it a second time.
        with self._lock:
            self._end(operation, "done")
        try:
            retained = keep(admission.claim, deadline)
        except Exception:
            _LOGGER.warning("h3.clip_transition.not_kept")
            retained = "unavailable"
        if admission.clip_id is None:
            return not_placed_answer(
                operation_id=operation.operation_id,
                connects=connects,
                asset_id=admission.asset_id,
                reason=admission.reason or "placement_unavailable",
                retained=retained,
            )
        return placed_answer(
            operation_id=operation.operation_id,
            connects=connects,
            asset_id=admission.asset_id,
            clip_id=admission.clip_id,
            retained=retained,
        )


def build_clip_transition_service(
    *, registry: AuthoringWorkspaceRegistry, authority: ClipTransitionAuthority
) -> ClipTransitionService:
    return ClipTransitionService(registry=registry, authority=authority)


# ---------------------------------------------------------------------- the route

_ROUTE_OWNER_ATTRIBUTE: Final = "__h3_context_clip_transition_v1__"


def _keeper(loopback: bool, cancelled: Callable[[], bool]) -> Keeper:
    """Keep through the retained-media service, for a loopback caller only, as its own route."""

    def keep(claim: ClipTransitionOutputClaim, deadline: float) -> str:
        from .composition_root import RETAINED_ASSETS, get
        from .retained_asset_service import RetainedAssetService

        if not loopback:
            return "unavailable"
        service = get(RETAINED_ASSETS)
        if not isinstance(service, RetainedAssetService):
            return "unavailable"
        try:
            owner = service.qualify()
        except ValueError:
            return "unavailable"
        return service.keep_transition(
            claim, deadline=deadline, cancelled=cancelled, admitted_owner=owner
        )

    return keep


def dispatch_clip_transition(
    request: ClipTransitionRequest,
    *,
    cancelled: Callable[[], bool] = _never,
    loopback: bool = False,
) -> dict[str, object]:
    from .composition_root import CLIP_TRANSITION, get

    service = cast(ClipTransitionService, get(CLIP_TRANSITION))
    if isinstance(request, CheckRequest):
        return service.check(request)
    if isinstance(request, BeginRequest):
        return service.begin(request, cancelled=cancelled)
    if isinstance(request, CancelRequest):
        return service.cancel(request)
    return service.complete(request, cancelled=cancelled, keep=_keeper(loopback, cancelled))


@dataclass(frozen=True, slots=True)
class _RouteContext:
    cancelled: Callable[[], bool]
    loopback: bool


def _prelude(request: object) -> _RouteContext:
    transport = getattr(request, "transport", None)

    def cancelled() -> bool:
        closing = getattr(transport, "is_closing", None)
        return bool(closing()) if callable(closing) else False

    return _RouteContext(cancelled=cancelled, loopback=request_is_loopback(request))


async def _act(payload: bytes, context: object) -> RouteResult:
    if type(context) is not _RouteContext:
        raise ClipTransitionError("internal_invariant")
    request = decode_request(payload)
    # IMPORTANT: dispatch blocks (media probes, private copies, a waiting operation lock); on the
    # host event loop it would stall every other request for up to the deadline.
    answer = await asyncio.to_thread(
        dispatch_clip_transition,
        request,
        cancelled=context.cancelled,
        loopback=context.loopback,
    )
    return RouteResult(200, answer)


def _refusal_body(_status: int, _reason: str) -> None:
    return None


def _refuse(error: BaseException) -> RouteResult:
    code = getattr(error, "code", "internal_invariant")
    status, body = refused_answer(code)
    return RouteResult(status, body)


_ROUTE_POLICY = RoutePolicy(
    path=ROUTE,
    owner=REQUEST_SCHEMA,
    owner_attribute=_ROUTE_OWNER_ATTRIBUTE,
    max_bytes=MAX_REQUEST_BYTES,
    refusals=(ClipTransitionError, ClipTransitionRequestError),
)


def ensure_clip_transition_route_registered() -> bool:
    """Register the strict same-origin route without importing optional host modules."""

    return register_owned_route(
        _ROUTE_POLICY,
        __name__,
        _act,
        _refusal_body,
        refusal_mapper=_refuse,
        prelude=_prelude,
    )


__all__ = [
    "DEADLINE_SECONDS",
    "LIFE_SECONDS",
    "ClipTransitionService",
    "build_clip_transition_service",
    "dispatch_clip_transition",
    "ensure_clip_transition_route_registered",
]
