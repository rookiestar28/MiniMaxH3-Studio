"""Owned automatic planning actions; source facts and materializers never come from a client."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import cast

from ..core.canonical import canonical_bytes, canonical_fingerprint
from ..core.errors import SidebarWorkspaceError
from ..core.production_duration import ProductionDurationIntentV1, SegmentationPolicyV1
from ..core.production_import import ProductionImportRequestV1
from ..core.production_semantics import ProductionSemanticError
from ..core.production_storyboard import (
    DEFAULT_SEGMENT_JOINS,
    ProductionPlanningContextV2,
    ProductionStoryboardAdmissionRequestV1,
    ProductionStoryboardAdmissionService,
    ProductionStoryboardAdmissionV2,
    ProductionStoryboardError,
    SegmentationProposalRefusalCodeV1,
    SegmentationProposalRefusalV1,
    SegmentationProposalV2,
    SegmentationProposalV3,
    SegmentJoinSettingV1,
    StoryboardShotV1,
    StoryboardSourceKindV1,
    build_segmentation_proposal,
)
from ..core.reference_segment_execution import (
    ReferenceSegmentExecutionError,
    reference_prompts_fit,
)
from ..core.reference_still import (
    ReferenceStillError,
    ReferenceStillRecipeV1,
    derive_reference_still_text,
    require_subject_text,
)
from ..core.segment_workspace import MultiSegmentWorkspace
from ..core.sequence_continuation import CONTINUOUS_TASK_MODES
from ..core.sequence_execution import ExecutionOriginV1, SequenceExecutionDescriptorV1
from .comfyui_input_geometry import GeometryPreflightError, InputVideoIdentityReceipt
from .comfyui_production_workspace import ProductionWorkbenchError, ProductionWorkspaceRegistry
from .comfyui_route_seam import (
    RoutePolicy,
    RouteResult,
    offload_route_handler,
    register_owned_route,
)
from .comfyui_sidebar_workspace import SidebarWorkspaceRegistry
from .production_planning_source import (
    ProductionPlanningSourceError,
    ProductionPlanningSourceSnapshot,
    build_production_planning_context,
)
from .reference_still_operation import (
    ReferenceStillStateV1,
    begin_reference_still,
    build_host_reference_still_store,
    cancel_reference_still,
    complete_reference_still,
    reference_still_members,
)

PRODUCTION_PLANNING_ACTION_SCHEMA = "h3.context.production_planning.action.v1"
PRODUCTION_PLANNING_PROJECTION_SCHEMA = "h3.context.production_planning.projection.v1"
PRODUCTION_PLANNING_ROUTE = "/h3-context/v1/production/planning/action"
MAX_PLANNING_ACTION_BYTES = 262_144
MAX_PLANNING_RESPONSE_BYTES = 1_048_576
MAX_PLANNING_RETAINED_BYTES = 16_777_216
MAX_PLANNING_ENTRIES = 16
MAX_PLANNING_REQUESTS = 256
PLANNING_TTL_SECONDS = 900

_IDENTIFIER = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,127}\Z")
_HASH = re.compile(r"sha256:[0-9a-f]{64}\Z")
_WORKSPACE = re.compile(r"pw_[A-Za-z0-9_-]{32,96}\Z")
_SOURCE = re.compile(r"ws_[A-Za-z0-9_-]{32,96}\Z")
_CAS_KEYS = {"workspace_handle", "expected_workspace_revision", "expected_workspace_fingerprint"}
_PLAN_KEYS = _CAS_KEYS | {"planning_context_id", "expected_planning_revision"}
_KEYS = {
    "prepare_context": _CAS_KEYS
    | {
        "context_workspace_handle",
        "expected_report_revision",
        "expected_report_fingerprint",
        "expected_planning_revision",
        "target_seconds",
        "policy",
    },
    "admit_storyboard": _PLAN_KEYS | {"source_kind", "typed_rows", "user_reviewed"},
    "propose": _PLAN_KEYS | {"admission_id"},
    "import_plan": _PLAN_KEYS | {"proposal_id"},
    "begin_reference_still": _PLAN_KEYS | {"proposal_id"},
    "complete_reference_still": _PLAN_KEYS
    | {"proposal_id", "operation_id", "filename", "subfolder"},
    "cancel_reference_still": _PLAN_KEYS | {"proposal_id", "operation_id"},
    "read_plan": _PLAN_KEYS,
    "prepare_managed_readiness": _CAS_KEYS | {"expected_plan_fingerprint"},
    "read_managed_readiness": _CAS_KEYS
    | {"expected_plan_fingerprint", "qualification_fingerprint"},
}
# IMPORTANT: optional members keep every existing payload decoding unchanged (F5). Absent
# ``opening_source`` means the film starts from nothing; absent
# ``segment_joins`` means the plan's default join; absent ``cut_boundaries_milliseconds``
# means no boundary has been switched to a cut; absent ``reference_route`` means the plan runs
# in the task mode it was planned in.
_OPTIONAL_KEYS: dict[str, frozenset[str]] = {
    "prepare_context": frozenset({"segment_joins", "opening_source"}),
    "propose": frozenset({"cut_boundaries_milliseconds", "reference_route"}),
}
_STILL_ACTIONS = frozenset(
    {"begin_reference_still", "complete_reference_still", "cancel_reference_still"}
)
MAX_SWITCHED_BOUNDARIES = 14
MAX_OPENING_LOCATOR_LENGTH = 512
MAX_REFERENCE_STILL_STEPS = 200
# A text-only film also says what its still is made with: the browser resolves the model files and
# the sampling steps, so the card's recipe cannot be computed without them.
_REFERENCE_ROUTE_KEYS = {
    ExecutionOriginV1.TEXT_ONLY.value: frozenset(
        {"origin", "asset_binding_fingerprint", "steps", "fast_generation"}
    ),
    ExecutionOriginV1.USER_REFERENCES.value: frozenset({"origin"}),
}
# IMPORTANT: the subject text is the one optional member of a route request, and only of the
# text-only origin. The browser's codec applies the same closed set and the same text rule from
# the shared wire fixture; if one end accepted a request the other refuses, a plan would be
# proposed and then refused at its first still.
_REFERENCE_ROUTE_OPTIONAL_KEYS = {
    ExecutionOriginV1.TEXT_ONLY.value: frozenset({"subject_text"}),
    ExecutionOriginV1.USER_REFERENCES.value: frozenset(),
}


def _reject(code: str = "invalid_planning_action", status: int = 400) -> ProductionWorkbenchError:
    return ProductionWorkbenchError(code, status)


#: Why a selected video cannot be continued, with its status. Closed: the browser holds one
#: sentence for each.
OPENING_VIDEO_REFUSALS: dict[str, int] = {
    "opening_source_too_short": 422,
    "opening_source_colour_unsupported": 422,
    "opening_source_mode": 422,
    "opening_source_unreadable": 422,
    "reference_codec_unsupported": 422,
    "reference_container_unsupported": 422,
    "media_tools_unavailable": 503,
    "host_input_unavailable": 503,
    "geometry_identity_unavailable": 503,
    "geometry_capacity": 429,
    "geometry_receipt_stale": 409,
    "geometry_receipt_mismatch": 422,
    "input_unavailable": 404,
    "input_changed": 409,
    "input_unsafe": 422,
    "input_too_large": 413,
    "media_type_rejected": 415,
}


@dataclass(frozen=True, slots=True)
class OpeningVideoFacts:
    """What the user is told about the selected video. No name, path or locator."""

    width: int
    height: int
    duration_milliseconds: int
    has_sound: bool

    def to_wire(self) -> dict[str, object]:
        return {
            "width": self.width,
            "height": self.height,
            "duration_milliseconds": self.duration_milliseconds,
            "has_sound": self.has_sound,
        }


class _OpeningVideoRefusal(ProductionWorkbenchError):
    """A refused opening video: the one planning refusal whose code the browser is told."""


class OpeningVideoError(ValueError):
    """A selected video was refused; ``code`` is one of ``OPENING_VIDEO_REFUSALS``."""

    def __init__(self, code: str) -> None:
        if code not in OPENING_VIDEO_REFUSALS:
            raise ValueError("opening video refusal code")
        super().__init__(code)
        self.code = code


#: Codes from the identity and excerpt modules that are answered under another name. Every other
#: code they raise for a file is one of ``OPENING_VIDEO_REFUSALS`` already.
_OPENING_VIDEO_ALIASES: dict[str, str] = {
    "source_unavailable": "input_unavailable",
    "decode_failed": "opening_source_unreadable",
    "input_locator_unsafe": "input_unsafe",
}


def opening_video_error(code: str) -> OpeningVideoError:
    """The refusal for ``code`` as the identity or excerpt module raised it."""

    if code == "invalid_request":
        # IMPORTANT: a programming error, not something wrong with the user's file. A `ValueError`
        # here would be answered as the browser's malformed request.
        raise RuntimeError("the opening video was asked for in an impossible way")
    return OpeningVideoError(_OPENING_VIDEO_ALIASES.get(code, code))


#: Claims the identity receipt and reads the video's facts while the file is the claimed one.
OpeningVideoInspector = Callable[[InputVideoIdentityReceipt, str], OpeningVideoFacts]


def _inspector_unavailable(
    _identity: InputVideoIdentityReceipt, _locator: str
) -> OpeningVideoFacts:
    raise OpeningVideoError("media_tools_unavailable")


def _opening_source(value: object) -> tuple[str, InputVideoIdentityReceipt]:
    """The locator and identity of a ``prepare_context`` request's opening video."""

    if type(value) is not dict or set(value) != {"locator", "source_identity"}:
        raise _reject()
    locator = value["locator"]
    if type(locator) is not str or not 1 <= len(locator) <= MAX_OPENING_LOCATOR_LENGTH:
        raise _reject()
    try:
        identity = InputVideoIdentityReceipt.from_wire(value["source_identity"])
    except GeometryPreflightError:
        raise _reject() from None
    return locator, identity


def _text(value: object, pattern: re.Pattern[str]) -> str:
    if type(value) is not str or pattern.fullmatch(value) is None:
        raise _reject()
    return value


def _integer(value: object, minimum: int = 1, maximum: int = 1_000_000) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise _reject()
    return value


def _pairs(values: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in values:
        if key in result:
            raise _reject()
        result[key] = value
    return result


def _shape(value: object, depth: int = 0) -> int:
    if depth > 6:
        raise _reject()
    if type(value) is dict:
        if len(value) > 24:
            raise _reject()
        return 1 + sum(_shape(item, depth + 1) for item in value.values())
    if type(value) is list:
        if len(value) > 64:
            raise _reject()
        return 1 + sum(_shape(item, depth + 1) for item in value)
    if value is None or type(value) in (str, int, bool):
        return 1
    raise _reject()


def _check_reference_route(value: object) -> None:
    """The closed shape of a request to run the plan on the reference route."""
    if type(value) is not dict or type(value.get("origin")) is not str:
        raise _reject()
    required = _REFERENCE_ROUTE_KEYS.get(value["origin"])
    if required is None:
        raise _reject()
    members = frozenset(value)
    if not required <= members <= required | _REFERENCE_ROUTE_OPTIONAL_KEYS[value["origin"]]:
        raise _reject()
    if value["origin"] == ExecutionOriginV1.TEXT_ONLY.value:
        _text(value["asset_binding_fingerprint"], _HASH)
        _integer(value["steps"], 1, MAX_REFERENCE_STILL_STEPS)
        if type(value["fast_generation"]) is not bool:
            raise _reject()
        # Only the type is a shape here. The text rule is checked where the other 422 refusals of
        # this route are, because the JSON decoder turns every value error raised at this stage into
        # a plain 400 and a rule refusal must keep its own code.
        if "subject_text" in value and type(value["subject_text"]) is not str:
            raise _reject()


def _on_reference_route(
    context: ProductionPlanningContextV2,
    plan: SegmentationProposalV2,
    request: dict[str, object],
) -> tuple[SegmentationProposalV3, ReferenceStillStateV1 | None]:
    """``plan``, unchanged, with the descriptor of the run the request asks for."""
    from . import production_context_materializer as lowering

    # "Cuts only" keeps today's children, and a plan of one segment has nothing to join.
    if context.segment_joins is SegmentJoinSettingV1.CUTS or len(plan.segments) < 2:
        raise _reject("planning_reference_route_unsupported", 422)
    try:
        subject_text = cast("str | None", request.get("subject_text"))
        if subject_text is not None:
            try:
                require_subject_text(subject_text)
            except ReferenceStillError:
                raise _reject("planning_reference_subject_text", 422) from None
        if request["origin"] == ExecutionOriginV1.USER_REFERENCES.value:
            return (
                SegmentationProposalV3.over(plan, SequenceExecutionDescriptorV1.user_references()),
                None,
            )
        still = derive_reference_still_text(plan, subject_text)
        recipe = ReferenceStillRecipeV1(
            still.text_digest,
            still.still_text_rule,
            cast(str, request["asset_binding_fingerprint"]),
            cast(int, request["steps"]),
            cast(bool, request["fast_generation"]),
        )
        # CRITICAL: the bound is the lowering's own, read here and never copied. A plan accepted
        # with a longer prompt would make its still and then fail at its first segment.
        if not reference_prompts_fit(
            plan, max_prompt_length=lowering.MAX_PRODUCTION_CANONICAL_LOWERING_PROMPT_LENGTH
        ):
            raise _reject("planning_reference_prompt_too_long", 422)
        pending = SequenceExecutionDescriptorV1.pending_text_only(recipe.key)
        return SegmentationProposalV3.over(plan, pending), ReferenceStillStateV1(
            recipe, subject_text=subject_text
        )
    except (ReferenceStillError, ReferenceSegmentExecutionError, ProductionStoryboardError):
        raise _reject("planning_reference_route_unsupported", 422) from None


def decode_production_planning_action(value: object) -> dict[str, object]:
    """Validate the same closed contract for HTTP and internal application callers."""
    if _shape(value) > 12_000 or len(canonical_bytes(value)) > MAX_PLANNING_ACTION_BYTES:
        raise _reject("planning_action_capacity", 413)
    if type(value) is not dict or set(value) != {"schema", "request_id", "action", "payload"}:
        raise _reject()
    action = cast(dict[str, object], value)
    if action["schema"] != PRODUCTION_PLANNING_ACTION_SCHEMA:
        raise _reject()
    _text(action["request_id"], _IDENTIFIER)
    kind = action["action"]
    if type(kind) is not str or kind not in _KEYS:
        raise _reject()
    payload = action["payload"]
    if type(payload) is not dict or not (
        _KEYS[kind] <= set(payload) <= _KEYS[kind] | _OPTIONAL_KEYS.get(kind, frozenset())
    ):
        raise _reject()
    _text(payload["workspace_handle"], _WORKSPACE)
    _integer(payload["expected_workspace_revision"])
    _text(payload["expected_workspace_fingerprint"], _HASH)
    if kind in ("prepare_managed_readiness", "read_managed_readiness"):
        _text(payload["expected_plan_fingerprint"], _HASH)
        if kind == "read_managed_readiness":
            _text(payload["qualification_fingerprint"], _HASH)
        return cast(dict[str, object], json.loads(canonical_bytes(action)))
    _integer(payload["expected_planning_revision"], 0 if kind == "prepare_context" else 1)
    if kind == "prepare_context":
        _text(payload["context_workspace_handle"], _SOURCE)
        _integer(payload["expected_report_revision"], 0)
        _text(payload["expected_report_fingerprint"], _HASH)
        _integer(payload["target_seconds"], 4, 60)
        if type(payload["policy"]) is not str:
            raise _reject()
        try:
            SegmentationPolicyV1(payload["policy"])
        except ValueError:
            raise _reject() from None
        if "segment_joins" in payload:
            if type(payload["segment_joins"]) is not str:
                raise _reject()
            try:
                SegmentJoinSettingV1(payload["segment_joins"])
            except ValueError:
                raise _reject() from None
        if "opening_source" in payload:
            _opening_source(payload["opening_source"])
    else:
        _text(payload["planning_context_id"], _IDENTIFIER)
    if kind == "admit_storyboard":
        if type(payload["source_kind"]) is not str or type(payload["user_reviewed"]) is not bool:
            raise _reject()
        try:
            source_kind = StoryboardSourceKindV1(payload["source_kind"])
            rows = payload["typed_rows"]
            if type(rows) is not list:
                raise ValueError()
            for row in rows:
                StoryboardShotV1.from_wire(row)
            canonical = source_kind is StoryboardSourceKindV1.CANONICAL_OPTIMIZED_PROMPT
            if canonical and (rows or payload["user_reviewed"]):
                raise ValueError()
            if not canonical and (not rows or payload["user_reviewed"] is not True):
                raise ValueError()
        except ValueError:
            raise _reject() from None
    if kind == "complete_reference_still":
        # Bounded text only: the still store decides whether it names this run's file.
        for key, limit in (("filename", 128), ("subfolder", 256)):
            if type(payload[key]) is not str or len(cast(str, payload[key])) > limit:
                raise _reject()
    for key in ("admission_id", "proposal_id", "operation_id"):
        if key in payload:
            _text(payload[key], _IDENTIFIER)
    if "reference_route" in payload:
        _check_reference_route(payload["reference_route"])
    if "cut_boundaries_milliseconds" in payload:
        switched = payload["cut_boundaries_milliseconds"]
        if type(switched) is not list or len(switched) > MAX_SWITCHED_BOUNDARIES:
            raise _reject()
        values = [_integer(value, 1, 59_999) for value in switched]
        if values != sorted(set(values)):
            raise _reject()
    # Never retain an alias to caller-mutable dictionaries or reviewed rows.
    result = cast(dict[str, object], json.loads(canonical_bytes(action)))
    if kind == "prepare_context" and "opening_source" in payload:
        # CRITICAL: canonical text normalizes Unicode, and the locator's raw spelling is what
        # reaches the file system. The copy keeps it; the request digest pins it (``dispatch``).
        cast(dict[str, object], result["payload"])["opening_source"] = dict(
            cast(dict[str, object], payload["opening_source"])
        )
    return result


def decode_production_planning_json(payload: bytes) -> dict[str, object]:
    if type(payload) is not bytes or len(payload) > MAX_PLANNING_ACTION_BYTES:
        raise _reject("planning_action_capacity", 413)
    try:
        value = json.loads(payload.decode("utf-8"), object_pairs_hook=_pairs)
        return decode_production_planning_action(value)
    except (UnicodeError, ValueError, RecursionError):
        raise _reject() from None


@dataclass(frozen=True, slots=True)
class PlanningActionResult:
    status: int
    body: bytes

    def to_wire(self) -> dict[str, object]:
        return cast(dict[str, object], json.loads(self.body))


@dataclass(frozen=True, slots=True)
class _PlanningEntry:
    source: ProductionPlanningSourceSnapshot
    context: ProductionPlanningContextV2
    revision: int
    expires_at: float
    workspace_id: str
    workspace_revision: int
    workspace_fingerprint: str
    admission: ProductionStoryboardAdmissionV2 | None = None
    proposal: SegmentationProposalV2 | None = None
    # Only a text-only plan on the reference route has one.
    still: ReferenceStillStateV1 | None = None
    # Only a plan that continues a video has one.
    opening: OpeningVideoFacts | None = None


@dataclass(frozen=True, slots=True)
class _Replay:
    digest: str
    expires_at: float
    result: PlanningActionResult | None
    context_id: str
    workspace_handle: str
    import_request: ProductionImportRequestV1 | None = None


class ProductionPlanningService:
    """Bounded fixed-lifetime owner above the existing atomic Production import transaction."""

    def __init__(
        self,
        *,
        sidebar_registry: SidebarWorkspaceRegistry,
        production_registry: ProductionWorkspaceRegistry,
        clock: Callable[[], float] = time.monotonic,
        max_entries: int = MAX_PLANNING_ENTRIES,
        max_requests: int = MAX_PLANNING_REQUESTS,
        inspect_opening_video: OpeningVideoInspector = _inspector_unavailable,
    ) -> None:
        if (
            not 1 <= max_entries <= MAX_PLANNING_ENTRIES
            or not 1 <= max_requests <= MAX_PLANNING_REQUESTS
        ):
            raise ValueError("planning capacity is invalid")
        self._sidebar = sidebar_registry
        self._production = production_registry
        self._clock = clock
        self._max_entries = max_entries
        self._max_requests = max_requests
        self._entries: dict[str, _PlanningEntry] = {}
        self._requests: dict[str, _Replay] = {}
        self._lock = threading.RLock()
        self._stills = build_host_reference_still_store()
        self._inspect_opening_video = inspect_opening_video

    def _prune(self) -> None:
        now = self._clock()
        self._entries = {key: row for key, row in self._entries.items() if row.expires_at > now}
        self._requests = {key: row for key, row in self._requests.items() if row.expires_at > now}

    def _workspace(self, payload: dict[str, object]) -> MultiSegmentWorkspace:
        return self._production.claim_workspace_authority(
            str(payload["workspace_handle"]),
            expected_workspace_revision=cast(int, payload["expected_workspace_revision"]),
            expected_workspace_fingerprint=str(payload["expected_workspace_fingerprint"]),
        )

    def _current(self, payload: dict[str, object]) -> _PlanningEntry:
        entry = self._entries.get(str(payload["workspace_handle"]))
        if entry is None:
            raise _reject("planning_unavailable", 410)
        if (
            entry.context.planning_context_id != payload["planning_context_id"]
            or entry.revision != payload["expected_planning_revision"]
            or entry.workspace_revision != payload["expected_workspace_revision"]
            or entry.workspace_fingerprint != payload["expected_workspace_fingerprint"]
        ):
            raise _reject("planning_stale", 409)
        self._workspace(payload)
        with self._sidebar.guard_production_planning_source(entry.source):
            pass
        return entry

    def _still(
        self, entry: _PlanningEntry, kind: str, payload: dict[str, object]
    ) -> _PlanningEntry:
        """Begin, complete or cancel the still of the entry's proposal, as one new revision."""
        proposal = entry.proposal
        if proposal is None or proposal.proposal_id != payload["proposal_id"]:
            raise _reject("planning_proposal_stale", 409)
        if kind == "begin_reference_still":
            still = begin_reference_still(proposal, entry.still)
        elif kind == "cancel_reference_still":
            still = cancel_reference_still(proposal, entry.still, str(payload["operation_id"]))
        else:
            proposal, still = complete_reference_still(
                proposal,
                entry.still,
                operation_id=str(payload["operation_id"]),
                filename=str(payload["filename"]),
                subfolder=str(payload["subfolder"]),
                store=self._stills,
            )
        return replace(entry, revision=entry.revision + 1, proposal=proposal, still=still)

    @staticmethod
    def _result(request_id: str, handle: str, entry: _PlanningEntry) -> PlanningActionResult:
        proposal = entry.proposal
        wire: dict[str, object] = {
            "schema": PRODUCTION_PLANNING_PROJECTION_SCHEMA,
            "request_id": request_id,
            "workspace_handle": handle,
            "workspace_id": entry.workspace_id,
            "workspace_revision": entry.workspace_revision,
            "workspace_fingerprint": entry.workspace_fingerprint,
            "planning_context_id": entry.context.planning_context_id,
            "planning_revision": entry.revision,
            "source_duration_seconds": entry.context.source_context_duration_seconds,
            "target_seconds": entry.context.production_target_duration_seconds,
            "policy": entry.context.production_duration_intent.policy.value,
            "segment_joins": entry.context.segment_joins.value,
            # Only a plan that continues a video says so, so every other projection keeps its keys.
            **({"opening_source": entry.opening.to_wire()} if entry.opening is not None else {}),
            "admission_id": entry.admission.admission_id if entry.admission else None,
            "proposal": None
            if proposal is None
            else {
                "proposal_id": proposal.proposal_id,
                "revision": proposal.revision,
                "fingerprint": proposal.fingerprint,
                "importable": proposal.importable,
                "blocker_codes": [code.value for code in proposal.blocker_codes],
                "start_hold_codes": [code.value for code in proposal.start_hold_codes],
                "segments": [
                    {
                        "segment_id": segment.segment_id,
                        "ordinal": segment.ordinal,
                        "task_mode": segment.task_mode.value,
                        "duration_seconds": segment.duration.requested_seconds,
                        "join_policy": segment.join_policy,
                        "local_prompt": segment.local_prompt,
                    }
                    for segment in proposal.segments
                ],
                # Only a plan that asked for the reference route says how it runs, so every
                # other projection keeps its keys.
                **(
                    {"execution": proposal.execution.to_wire()}
                    if isinstance(proposal, SegmentationProposalV3)
                    else {}
                ),
                **reference_still_members(proposal, entry.still),
            },
        }
        body = canonical_bytes(wire)
        if len(body) > MAX_PLANNING_RESPONSE_BYTES:
            raise _reject("planning_response_capacity", 429)
        return PlanningActionResult(200, body)

    def _capacity(
        self,
        result: PlanningActionResult,
        handle: str,
        entry: _PlanningEntry,
        *,
        importing: bool,
    ) -> None:
        entries = {**self._entries, handle: entry}
        retained_bytes = sum(
            len(
                json.dumps(
                    {
                        "source": row.source.report.to_wire(),
                        "context": row.context.to_wire(),
                        "admission": row.admission.to_wire() if row.admission else None,
                        "proposal": row.proposal.to_wire() if row.proposal else None,
                    },
                    ensure_ascii=False,
                    allow_nan=False,
                ).encode("utf-8")
            )
            for row in entries.values()
        )
        # Reserve the bounded import response before its transaction commits. A post-commit
        # response budget failure would strand the caller without a retained replay key.
        response_bytes = MAX_PLANNING_RESPONSE_BYTES if importing else len(result.body)
        if len(self._requests) >= self._max_requests or (
            retained_bytes
            + sum(
                len(row.result.body) if row.result else MAX_PLANNING_RESPONSE_BYTES
                for row in self._requests.values()
            )
            + response_bytes
            > MAX_PLANNING_RETAINED_BYTES
        ):
            raise _reject("planning_request_capacity", 429)

    def _prepare(self, payload: dict[str, object]) -> _PlanningEntry:
        handle = str(payload["workspace_handle"])
        workspace = self._workspace(payload)
        source = self._sidebar.snapshot_production_planning_source(
            str(payload["context_workspace_handle"]),
            expected_report_revision=cast(int, payload["expected_report_revision"]),
            expected_report_fingerprint=str(payload["expected_report_fingerprint"]),
        )
        # IMPORTANT: join the source before comparing the planning revision. A project that holds
        # an imported plan admits no Prepare at any revision. The import keeps the planning
        # binding, so a reloaded page, which sends revision 0, would otherwise be refused for the
        # revision, without a code, and be told to prepare again each time.
        self._production.assert_planning_context_source(workspace, source.workspace_id)
        previous = self._entries.get(handle)
        if payload["expected_planning_revision"] != (previous.revision if previous else 0):
            raise _reject("planning_stale", 409)
        if previous is None and len(self._entries) >= self._max_entries:
            raise _reject("planning_capacity", 429)
        try:
            context = build_production_planning_context(
                source,
                planning_context_id="planning_" + secrets.token_hex(16),
                revision=1,
                duration_intent=ProductionDurationIntentV1(
                    target_seconds=cast(int, payload["target_seconds"]),
                    policy=SegmentationPolicyV1(payload["policy"]),
                ),
                segment_joins=SegmentJoinSettingV1(
                    payload.get("segment_joins", DEFAULT_SEGMENT_JOINS.value)
                ),
            )
        except (ProductionSemanticError, ProductionPlanningSourceError):
            # GUARD: these are `ValueError`s, which the route policy answers as a malformed
            # request (400). The request is well formed; the retained Context is one whole-video
            # planning cannot use (a clip length that is not a whole 4-15 seconds, a timing
            # constraint without an end). Name that, so the client does not blame its rows.
            raise _reject("planning_source_unsupported", 422) from None
        opening: OpeningVideoFacts | None = None
        if "opening_source" in payload:
            context, opening = self._continue_from(context, payload["opening_source"])
        return _PlanningEntry(
            source,
            context,
            (previous.revision + 1) if previous else 1,
            min(source.expires_at_monotonic, self._clock() + PLANNING_TTL_SECONDS),
            workspace.workspace_id,
            workspace.revision,
            workspace.fingerprint,
            opening=opening,
        )

    def _continue_from(
        self, context: ProductionPlanningContextV2, source: object
    ) -> tuple[ProductionPlanningContextV2, OpeningVideoFacts]:
        """``context`` continuing the selected video, with what the video looks like."""

        # CRITICAL: decide the mode before the claim. The receipt is one-shot, and a plan that may
        # not join at all must not spend it.
        if (
            context.global_task_mode not in CONTINUOUS_TASK_MODES
            or context.segment_joins is not SegmentJoinSettingV1.CONTINUOUS
        ):
            raise _OpeningVideoRefusal(
                "opening_source_mode", OPENING_VIDEO_REFUSALS["opening_source_mode"]
            )
        locator, identity = _opening_source(source)
        try:
            facts = self._inspect_opening_video(identity, locator)
        except OpeningVideoError as error:
            raise _OpeningVideoRefusal(error.code, OPENING_VIDEO_REFUSALS[error.code]) from None
        return replace(context, opening_source_fingerprint=identity.source_fingerprint), facts

    def _admit(
        self, entry: _PlanningEntry, payload: dict[str, object], request_id: str
    ) -> _PlanningEntry:
        context = entry.context
        source_kind = StoryboardSourceKindV1(payload["source_kind"])
        request = ProductionStoryboardAdmissionRequestV1(
            request_id=request_id,
            planning_context_id=context.planning_context_id,
            planning_context_revision=context.revision,
            planning_context_fingerprint=context.fingerprint,
            optimized_candidate_id=context.optimized_candidate_id,
            optimized_candidate_text_fingerprint=context.optimized_candidate_text_fingerprint,
            production_duration_intent_fingerprint=context.duration_intent_fingerprint,
            source_kind=source_kind,
            candidate_text=(
                entry.source.report.prompt_document.text
                if source_kind is StoryboardSourceKindV1.CANONICAL_OPTIMIZED_PROMPT
                else None
            ),
            typed_rows=tuple(
                StoryboardShotV1.from_wire(row) for row in cast(list[object], payload["typed_rows"])
            ),
            user_reviewed=cast(bool, payload["user_reviewed"]),
        )
        admission = ProductionStoryboardAdmissionService().admit(context, request)
        if type(admission) is not ProductionStoryboardAdmissionV2:
            raise _reject("storyboard_review_required", 422)
        return replace(entry, revision=entry.revision + 1, admission=admission, proposal=None)

    def dispatch(self, action_value: object) -> PlanningActionResult:
        try:
            return self._dispatch(action_value)
        except SidebarWorkspaceError as error:
            code = (
                "planning_source_stale"
                if error.code == "planning_source_stale"
                else "planning_source_unavailable"
            )
            raise _reject(code, 409 if code == "planning_source_stale" else 404) from None
        except KeyError:
            raise _reject("planning_source_unavailable", 404) from None

    def _dispatch(self, action_value: object) -> PlanningActionResult:
        action = decode_production_planning_action(action_value)
        payload = cast(dict[str, object], action["payload"])
        request_id, kind = str(action["request_id"]), str(action["action"])
        if kind in ("prepare_managed_readiness", "read_managed_readiness"):
            from .composition_root import MANAGED_MODE_QUALIFICATION, get

            result = get(MANAGED_MODE_QUALIFICATION).readiness(action)
            return PlanningActionResult(200, canonical_bytes(result))
        handle, digest = str(payload["workspace_handle"]), canonical_fingerprint(action)
        if "opening_source" in payload:
            locator = _opening_source(payload["opening_source"])[0]
            digest = canonical_fingerprint(
                {
                    "action": digest,
                    "opening_source_locator": hashlib.sha256(
                        locator.encode("utf-8", "surrogatepass")
                    ).hexdigest(),
                }
            )
        with self._lock:
            self._prune()
            previous = self._requests.get(request_id)
            if previous is not None:
                if previous.digest != digest:
                    raise _reject("request_id_conflict", 409)
                # CRITICAL: a committed import survives source expiry, but only the Production
                # ledger can prove its current replay. Do not return a cached success blindly.
                if previous.import_request is not None:
                    replay = self._production.replay_automatic_plan_import(previous.import_request)
                    if replay is None:
                        raise _reject("planning_import_unavailable", 410)
                    return PlanningActionResult(200, canonical_bytes(replay.projection.to_wire()))
                current = self._entries.get(handle)
                if current is None or current.context.planning_context_id != previous.context_id:
                    raise _reject("planning_stale", 409)
                with self._sidebar.guard_production_planning_source(current.source):
                    pass
                if previous.result is None:
                    raise _reject("planning_unavailable", 410)
                return previous.result
            if kind == "prepare_context":
                entry = self._prepare(payload)
            else:
                entry = self._current(payload)
                if kind == "admit_storyboard":
                    entry = self._admit(entry, payload, request_id)
                elif kind == "propose":
                    if (
                        entry.admission is None
                        or entry.admission.admission_id != payload["admission_id"]
                    ):
                        raise _reject("planning_admission_stale", 409)
                    candidate = build_segmentation_proposal(
                        entry.context,
                        entry.admission,
                        cut_boundaries_milliseconds=frozenset(
                            cast(list[int], payload.get("cut_boundaries_milliseconds", []))
                        ),
                    )
                    if type(candidate) is not SegmentationProposalV2:
                        # A switch that names no continuous boundary of this plan is stale:
                        # the plan changed under the client, as any other 409 says.
                        if (
                            type(candidate) is SegmentationProposalRefusalV1
                            and candidate.code
                            is SegmentationProposalRefusalCodeV1.SOURCE_BINDING_STALE
                            and "cut_boundaries_milliseconds" in payload
                        ):
                            raise _reject("planning_join_switch_stale", 409)
                        raise _reject("planning_semantic_review_required", 422)
                    still = None
                    if "reference_route" in payload:
                        candidate, still = _on_reference_route(
                            entry.context,
                            candidate,
                            cast(dict[str, object], payload["reference_route"]),
                        )
                    entry = replace(
                        entry, revision=entry.revision + 1, proposal=candidate, still=still
                    )
                elif kind in _STILL_ACTIONS:
                    entry = self._still(entry, kind, payload)
            result = self._result(request_id, handle, entry)
            if kind == "read_plan":
                return result
            self._capacity(result, handle, entry, importing=kind == "import_plan")
            import_request = None
            if kind == "import_plan":
                proposal = entry.proposal
                if proposal is None or proposal.proposal_id != payload["proposal_id"]:
                    raise _reject("planning_proposal_stale", 409)
                from .production_context_materializer import CanonicalProductionMaterializer

                import_request = ProductionImportRequestV1(
                    request_id=request_id,
                    workspace_handle=handle,
                    workspace_id=entry.workspace_id,
                    expected_workspace_revision=entry.workspace_revision,
                    expected_workspace_fingerprint=entry.workspace_fingerprint,
                    proposal_id=proposal.proposal_id,
                    proposal_revision=proposal.revision,
                    proposal_fingerprint=proposal.fingerprint,
                    planning_context_fingerprint=entry.context.fingerprint,
                    source_request_fingerprint=entry.context.source_request_fingerprint,
                    source_profile_fingerprint=entry.context.source_profile_fingerprint,
                )
                # CRITICAL: retain the exact request before invoking the transaction. A lost
                # return after commit must consult its ledger before stale source/CAS checks.
                self._requests[request_id] = _Replay(
                    digest,
                    self._clock() + PLANNING_TTL_SECONDS,
                    None,
                    entry.context.planning_context_id,
                    handle,
                    import_request,
                )
                try:
                    imported = self._production.import_automatic_plan(
                        import_request,
                        planning_context=entry.context,
                        proposal=proposal,
                        materialize=CanonicalProductionMaterializer(
                            entry.source, workspace_registry=self._sidebar
                        ),
                        source_guard=lambda: self._sidebar.guard_production_planning_source(
                            entry.source
                        ),
                    )
                except Exception:
                    if self._production.replay_automatic_plan_import(import_request) is None:
                        del self._requests[request_id]
                    raise
                result = PlanningActionResult(200, canonical_bytes(imported.projection.to_wire()))
            else:
                # Publish only after the response is bounded and source/Production CAS are still
                # current. Reads never refresh this fixed expiry or create execution authority.
                with self._sidebar.guard_production_planning_source(entry.source):
                    self._workspace(payload)
                    self._entries[handle] = entry
            self._requests[request_id] = _Replay(
                digest,
                (self._clock() + PLANNING_TTL_SECONDS) if import_request else entry.expires_at,
                result,
                entry.context.planning_context_id,
                handle,
                import_request,
            )
            return result


def build_production_planning_service(
    *,
    sidebar_registry: SidebarWorkspaceRegistry,
    production_registry: ProductionWorkspaceRegistry,
) -> ProductionPlanningService:
    from .opening_video_media import inspect_opening_video

    return ProductionPlanningService(
        sidebar_registry=sidebar_registry,
        production_registry=production_registry,
        inspect_opening_video=inspect_opening_video,
    )


def dispatch_production_planning_action(action: object) -> PlanningActionResult:
    from .composition_root import PRODUCTION_PLANNING, get

    return cast(ProductionPlanningService, get(PRODUCTION_PLANNING)).dispatch(action)


def _refusal_body(_status: int, _reason: str) -> None:
    return None


def _refuse(error: BaseException) -> RouteResult:
    # IMPORTANT: every other planning refusal stays bodiless. Two carry their closed code, because
    # one status cannot say what the user has to do: a refused video, and a Prepare in a project
    # that holds an imported plan, where preparing again is refused again and a new project is the
    # way on.
    if isinstance(error, _OpeningVideoRefusal) or (
        isinstance(error, ProductionWorkbenchError) and error.code == "planning_source_mismatch"
    ):
        return RouteResult(error.status, {"error": error.code})
    return RouteResult(error.status if isinstance(error, ProductionWorkbenchError) else 400)


def _dispatch_body(payload: bytes) -> RouteResult:
    result = dispatch_production_planning_action(decode_production_planning_json(payload))
    return RouteResult(result.status, result.to_wire())


async def _act(payload: bytes, _context: object) -> RouteResult:
    return await offload_route_handler("planning", lambda: _dispatch_body(payload))


_ROUTE_POLICY = RoutePolicy(
    path=PRODUCTION_PLANNING_ROUTE,
    owner=PRODUCTION_PLANNING_ACTION_SCHEMA,
    owner_attribute="__h3_context_production_planning_action_v1__",
    max_bytes=MAX_PLANNING_ACTION_BYTES,
    refusals=(ProductionWorkbenchError, ValueError, KeyError),
)


def ensure_production_planning_route_registered() -> bool:
    return register_owned_route(
        _ROUTE_POLICY,
        __name__,
        _act,
        _refusal_body,
        refusal_mapper=_refuse,
    )
