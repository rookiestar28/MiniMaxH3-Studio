"""the authoring-workspace adapter — one bounded door for reference and timeline commands.

The Production editor needs the accepted reference-set domain and timeline domain
reachable from the sidebar.  This adapter is that single door, and three rules shape it:

* **The domains stay canonical.**  Every mutation is decoded, bounded, and handed verbatim to
  `core.reference_set_authoring` / `core.timeline_authoring`; the adapter never re-implements a
  label, pairing, capacity or geometry rule.  A domain rejection returns HTTP 409 *with* the
  current projection and the machine-readable code, so the UI can discard its draft, announce
  the reason and re-render accepted truth — no partial state, no silent drop.

* **Seeding is a claim, not a copy of content.**  A workspace is created from one exact live
  Context workspace through `claim_sidebar_authoring_seed`; each accepted registry asset maps to
  an admitted source with a canonical identity fingerprint and a duration fact. A timed
  source without a duration fact — or one the H3-Base aggregate cannot hold — is recorded as
  not-admissible with its exact reason and shown, never guessed at and never dropped.

* **Availability has one producer.**  Only the frozen producer identity
  ``frontend.host.graphReferenceQualification`` may post availability facts, with a monotonic
  producer revision, through `apply_availability_facts`.  No UI command can author availability,
  and `unknown` keeps blocking the queue instead of collapsing either way.

The route follows the accepted adapter pattern: lazy idempotent registration against an already
imported host, strict origin/content-type/size guards, a closed action vocabulary, a replaying
request ledger, TTL-pruned entries and tombstones, and a content-free wire in both directions.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, cast

from ..core import length
from ..core.authoring_media import CreateLeaseRequest
from ..core.authoring_preview_protocol import AuthoringPreviewRequest
from ..core.authoring_reference_conversion_protocol import CONVERSION_LISTED_SOURCE_CODES
from ..core.av_reconstruction import qualified_av_limits
from ..core.canonical import canonical_fingerprint
from ..core.clip_transition import ClipTransitionError
from ..core.composition_contract import PublicAsset, PublicCompositionSnapshot
from ..core.contracts import MediaKind
from ..core.durable_workspace_state import RecordIdentityMap, StateRecord, decode_record
from ..core.errors import ContractValidationError
from ..core.nle_authoring_contract import (
    NLE_AUTHORING_PROFILE_ID,
    NLE_AUTHORING_SCHEMA,
    NLE_OPERATION_PROFILE_ID,
    TIMELINE_TRANSACTION_SCHEMA_V2,
    NleAuthoringState,
    materialize_render_snapshot,
)
from ..core.production_authoring_import import (
    PRODUCTION_AUTHORING_IMPORT_RECEIPT_SCHEMA,
    PRODUCTION_AUTHORING_IMPORT_RECEIPT_SCHEMA_V2,
    PRODUCTION_AUTHORING_IMPORT_REQUEST_SCHEMA,
    PRODUCTION_AUTHORING_IMPORT_REQUEST_SCHEMA_V2,
    ProductionAuthoringImportReceipt,
    ProductionAuthoringImportReceiptV2,
    ProductionAuthoringImportRequest,
    ProductionAuthoringImportRequestV2,
    ProductionAuthoringImportResponse,
    ProductionAuthoringImportResponseV2,
    ProductionAuthoringImportRow,
)
from ..core.reference_set_authoring import (
    AddSource,
    AdmittedSourceInput,
    AvailabilityFact,
    AvailabilityFactSet,
    ExcludeSoundtrack,
    IncludeSoundtrack,
    ReferenceSetState,
    RemoveSource,
    ReorderSource,
    SoundtrackAvailability,
    TimedReferenceLimits,
    apply_availability_facts,
    apply_video_source_batch,
    build_h3_base_capacity,
    canonical_projection,
    capacity_projection,
    create_reference_set,
    derived_soundtrack_state,
)
from ..core.reference_set_authoring import (
    apply_command as apply_reference_command,
)
from ..core.segment_artifacts import SegmentArtifactReceipt
from ..core.temporal_profile import build_temporal_profile
from ..core.timeline_authoring import (
    AddClip,
    EnvelopePoint,
    LinkClips,
    MergeClips,
    MoveClip,
    MoveGroup,
    NleCommand,
    RemoveClip,
    SelectClips,
    SetEnvelope,
    SplitClip,
    TimelineState,
    TrimClip,
    TrimEdge,
    UnlinkClips,
    build_h3_timeline_limits,
    build_h3_timeline_profile,
    create_timeline,
    reference_view,
    snap_candidates,
    timeline_blockers,
)
from ..core.timeline_authoring import (
    apply_command as apply_timeline_command,
)
from ..core.timeline_history import (
    MAX_TRANSACTION_BYTES,
    MAX_TRANSACTION_COMMANDS,
    TIMELINE_TRANSACTION_SCHEMA,
    TimelineHistoryState,
    apply_timeline_transaction,
    decode_timeline_transaction,
    refresh_timeline_asset_catalog,
    release_timeline_history,
)
from ..core.timeline_history_v2 import (
    TimelineHistoryStateV2,
    apply_timeline_transaction_v2,
    decode_timeline_transaction_v2,
    refresh_authoring_asset_catalog_v2,
    release_timeline_history_v2,
    timeline_history_projection_v2,
)
from .authoring_fonts import (
    AuthoringFontError,
    load_packaged_font_manifest,
    require_text_coverage,
)
from .authoring_generated_source import (
    GENERATED_AUTHORING_SOURCE_SCHEMA,
    CompositeAuthoringSourceBindingReceipt,
    GeneratedAuthoringVideoSource,
    stage_generated_authoring_source,
)
from .authoring_render_source import (
    BoundAuthoringRenderPlan,
    PreparedAuthoringHistory,
    claim_render_source,
    prepare_authoring_history,
    prepare_bound_render_plan,
)
from .authoring_source_binding import (
    AuthoringSourceBindingError,
    AuthoringSourceBindingReceipt,
    authoring_source_preview_capability,
    claim_transferred_authoring_source,
)
from .clip_transition_claim import ClipTransitionOutputClaim, EditorLife
from .comfyui_route_seam import (
    RoutePolicy,
    RouteResult,
    offload_route_handler,
    register_owned_route,
)
from .comfyui_sidebar_workspace import (
    SidebarAuthoringSeed,
    SidebarAuthoringWorkspaceClaim,
    claim_sidebar_authoring_workspace,
)
from .composition_root import AUTHORING_WORKSPACE, component
from .segment_artifact_store import PrivateSegmentArtifactStore

_LOGGER = logging.getLogger(__name__)

AUTHORING_ACTION_SCHEMA = "h3.context.authoring_workbench.action.v1"
AUTHORING_PROJECTION_SCHEMA = "h3.context.authoring_workbench.projection.v1"
AUTHORING_SNAP_SCHEMA = "h3.context.authoring_workbench.snap.v1"
if TYPE_CHECKING:
    from .authoring_derivative_generator import AuthoringDerivativeGenerator
    from .authoring_derivative_source import AuthoringDerivativeClaim
    from .av_reconstruction_media import QualifiedAVMediaAdapter
    from .comfyui_production_workspace import (
        ProductionAuthoringOutputClaim,
        ProductionWorkspaceRegistry,
    )

AUTHORING_ACTION_ROUTE = "/h3-context/v1/authoring/action"
AUTHORING_AVAILABILITY_PRODUCER = "frontend.host.graphReferenceQualification"
TIMELINE_HISTORY_PROJECTION_SCHEMA = "h3.context.timeline_history_projection.v1"

# IMPORTANT: the outer route repeats action/request metadata around the bounded transaction.
# Removing this fixed framing headroom refuses a valid near-ceiling core envelope at transport.
MAX_AUTHORING_ACTION_BYTES = MAX_TRANSACTION_BYTES + 1_024
MAX_AUTHORING_ACTION_DEPTH = 36
MAX_AUTHORING_ACTION_NODES = 8_192
MAX_AUTHORING_ACTION_ARRAY = 128
MAX_LEGACY_AUTHORING_ACTION_ARRAY = 64
MAX_AUTHORING_WORKSPACES = 16
AUTHORING_WORKSPACE_TTL_SECONDS = 900
MAX_AUTHORING_REQUEST_LEDGER = 256
MAX_AUTHORING_IMPORT_LEDGER = 64
MAX_AUTHORING_TOMBSTONES = 256
AUTHORING_TOMBSTONE_TTL_SECONDS = 900
MAX_AUTHORING_PREVIEW_CLIP_FRAMES = 900

_ROUTE_OWNER_ATTRIBUTE = "__h3_context_authoring_action_v1__"
_ROUTE_REGISTERED = False

_ROOT_KEYS = {"schema", "request_id", "action", "payload"}
_LEGACY_TIMELINE_TRANSACTION_KEYS = {
    "schema",
    "request_id",
    "transaction_id",
    "workspace_handle",
    "expected_workspace_revision",
    "expected_timeline_revision",
    "expected_timeline_fingerprint",
    "commands",
}
_TIMELINE_TRANSACTION_KEYS = {
    "schema",
    "authoring_schema",
    "profile_id",
    "operation_profile_id",
    "request_id",
    "transaction_id",
    "workspace_handle",
    "expected_workspace_revision",
    "expected_timeline_revision",
    "expected_timeline_fingerprint",
    "expected_authoring_fingerprint",
    "commands",
}

_REFERENCE_ACTIONS = {
    "add_source": {"workspace_handle", "expected_reference_revision", "source_id"},
    "remove_source": {"workspace_handle", "expected_reference_revision", "source_id"},
    "reorder_source": {
        "workspace_handle",
        "expected_reference_revision",
        "source_id",
        "new_index",
    },
    "include_soundtrack": {
        "workspace_handle",
        "expected_reference_revision",
        "video_id",
        "audio_id",
    },
    "exclude_soundtrack": {"workspace_handle", "expected_reference_revision", "video_id"},
}
_TIMELINE_ACTIONS = {
    "add_clip": {
        "workspace_handle",
        "expected_timeline_revision",
        "asset_id",
        "lane",
        "start_frame",
        "frames",
        "source_start_frame",
    },
    "remove_clip": {"workspace_handle", "expected_timeline_revision", "clip_id"},
    "move_clip": {
        "workspace_handle",
        "expected_timeline_revision",
        "clip_id",
        "delta_frames",
        "delta_lanes",
    },
    "move_group": {
        "workspace_handle",
        "expected_timeline_revision",
        "clip_ids",
        "delta_frames",
    },
    "trim_clip": {
        "workspace_handle",
        "expected_timeline_revision",
        "clip_id",
        "edge",
        "delta_frames",
    },
    "split_clip": {
        "workspace_handle",
        "expected_timeline_revision",
        "clip_id",
        "at_offset_frames",
    },
    "merge_clips": {
        "workspace_handle",
        "expected_timeline_revision",
        "first_clip_id",
        "second_clip_id",
    },
    "link_clips": {
        "workspace_handle",
        "expected_timeline_revision",
        "video_clip_id",
        "audio_clip_id",
    },
    "unlink_clips": {"workspace_handle", "expected_timeline_revision", "video_clip_id"},
    "set_envelope": {"workspace_handle", "expected_timeline_revision", "clip_id", "points"},
    "select_clips": {"workspace_handle", "expected_timeline_revision", "clip_ids"},
}
_ACTIONS: dict[str, set[str]] = {
    "create_authoring_workspace": {"context_workspace_handle"},
    "ensure_authoring_from_production": {
        "production_workspace_handle",
        "production_workspace_id",
        "preferred_authoring_handle",
    },
    "read_projection": {"workspace_handle"},
    "read_snap": {"workspace_handle", "frame", "playhead_frame", "exclude_clip_id"},
    "read_timeline_history": {"workspace_handle"},
    "initialize_timeline_history": {
        "workspace_handle",
        "expected_reference_revision",
        "expected_timeline_revision",
        "authoring_schema",
        "profile_id",
        "operation_profile_id",
    },
    "apply_timeline_transaction": _TIMELINE_TRANSACTION_KEYS,
    "release_workspace": {"workspace_handle"},
    "set_availability": {
        "workspace_handle",
        "producer",
        "producer_revision",
        "fingerprint",
        "facts",
    },
    **_REFERENCE_ACTIONS,
    **_TIMELINE_ACTIONS,
}
_MUTATIONS = (
    set(_REFERENCE_ACTIONS)
    | set(_TIMELINE_ACTIONS)
    | {"set_availability", "apply_timeline_transaction", "release_workspace"}
)


class AuthoringWorkbenchError(Exception):
    """One typed transport outcome; ``projection`` rides along only on 409 conflicts."""

    def __init__(self, status: int, code: str, projection: dict[str, object] | None = None) -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.projection = projection


def _expect_dict(value: object) -> dict[str, object]:
    if type(value) is not dict:
        raise ValueError("authoring payload shape drifted after validation")
    return value


def _expect_list(value: object) -> list[object]:
    if type(value) is not list:
        raise ValueError("authoring payload shape drifted after validation")
    return value


def _pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("authoring action repeats an object key")
        result[key] = value
    return result


def _reject_constant(_: str) -> object:
    raise ValueError("authoring action contains a non-finite constant")


def _shape(value: object, *, depth: int = 0) -> int:
    if depth > MAX_AUTHORING_ACTION_DEPTH:
        raise ValueError("authoring action exceeds the depth bound")
    if type(value) is dict:
        return 1 + sum(_shape(item, depth=depth + 1) for item in value.values())
    if type(value) is list:
        if len(value) > MAX_AUTHORING_ACTION_ARRAY:
            raise ValueError("authoring action exceeds the array bound")
        return 1 + sum(_shape(item, depth=depth + 1) for item in value)
    if type(value) in (str, int, float, bool) or value is None:
        return 1
    raise ValueError("authoring action holds an unsupported value type")


# The same character class the core domains and the frontend codec enforce; checking it
# here keeps every layer's identifier rule identical instead of merely compatible.
_WIRE_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z")


def _bounded_identifier(value: object, field_name: str) -> str:
    if type(value) is not str or _WIRE_IDENTIFIER.fullmatch(value) is None:
        raise ValueError(f"{field_name} is invalid")
    return value


def _bounded_int(value: object, field_name: str, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{field_name} is invalid")
    return value


def _validate_action(value: object) -> dict[str, object]:
    if type(value) is not dict or set(value) != _ROOT_KEYS:
        raise ValueError("authoring action must be one closed object")
    if value["schema"] != AUTHORING_ACTION_SCHEMA:
        raise ValueError("authoring action schema is unsupported")
    _bounded_identifier(value["request_id"], "request_id")
    action = value["action"]
    if type(action) is not str or action not in _ACTIONS:
        raise ValueError("authoring action is unsupported")
    payload = value["payload"]
    if type(payload) is not dict:
        raise ValueError("authoring action payload is not closed")
    if action == "apply_timeline_transaction":
        transaction_schema = payload.get("schema")
        if transaction_schema == TIMELINE_TRANSACTION_SCHEMA:
            if set(payload) != _LEGACY_TIMELINE_TRANSACTION_KEYS:
                raise ValueError("legacy timeline transaction payload is not closed")
        elif transaction_schema == TIMELINE_TRANSACTION_SCHEMA_V2:
            if set(payload) != _TIMELINE_TRANSACTION_KEYS:
                raise ValueError("versioned timeline transaction payload is not closed")
            if (
                payload["authoring_schema"] != NLE_AUTHORING_SCHEMA
                or payload["profile_id"] != NLE_AUTHORING_PROFILE_ID
                or payload["operation_profile_id"] != NLE_OPERATION_PROFILE_ID
            ):
                raise ValueError("authoring profile negotiation is unsupported")
        else:
            raise ValueError("timeline transaction schema is unsupported")
        if payload["request_id"] != value["request_id"]:
            raise ValueError("timeline transaction request_id differs from the outer action")
        _bounded_identifier(payload["transaction_id"], "transaction_id")
        _bounded_int(
            payload["expected_workspace_revision"],
            "expected_workspace_revision",
            0,
            1_000_000,
        )
        _bounded_int(
            payload["expected_timeline_revision"],
            "expected_timeline_revision",
            0,
            1_000_000,
        )
        timeline_fingerprint = payload["expected_timeline_fingerprint"]
        if (
            type(timeline_fingerprint) is not str
            or re.fullmatch(r"sha256:[0-9a-f]{64}", timeline_fingerprint) is None
        ):
            raise ValueError("expected_timeline_fingerprint is invalid")
        if transaction_schema == TIMELINE_TRANSACTION_SCHEMA_V2:
            authoring_fingerprint = payload["expected_authoring_fingerprint"]
            if (
                type(authoring_fingerprint) is not str
                or re.fullmatch(r"sha256:[0-9a-f]{64}", authoring_fingerprint) is None
            ):
                raise ValueError("expected_authoring_fingerprint is invalid")
        commands = payload["commands"]
        if type(commands) is not list or not 1 <= len(commands) <= MAX_TRANSACTION_COMMANDS:
            raise ValueError("timeline transaction commands are invalid")
    elif set(payload) != _ACTIONS[action]:
        raise ValueError("authoring action payload is not closed")
    if action == "initialize_timeline_history" and (
        payload["authoring_schema"] != NLE_AUTHORING_SCHEMA
        or payload["profile_id"] != NLE_AUTHORING_PROFILE_ID
        or payload["operation_profile_id"] != NLE_OPERATION_PROFILE_ID
    ):
        raise ValueError("authoring profile negotiation is unsupported")
    for key in ("workspace_handle", "context_workspace_handle"):
        if key in payload:
            _bounded_identifier(payload[key], key)
    for key in ("production_workspace_handle", "production_workspace_id"):
        if key in payload:
            _bounded_identifier(payload[key], key)
    if (
        "preferred_authoring_handle" in payload
        and payload["preferred_authoring_handle"] is not None
    ):
        _bounded_identifier(payload["preferred_authoring_handle"], "preferred_authoring_handle")
    for key in ("expected_reference_revision", "expected_timeline_revision", "producer_revision"):
        if key in payload:
            minimum = 0 if action == "apply_timeline_transaction" else 1
            _bounded_int(payload[key], key, minimum, 1_000_000)
    for key in (
        "source_id",
        "video_id",
        "audio_id",
        "clip_id",
        "asset_id",
        "first_clip_id",
        "second_clip_id",
        "video_clip_id",
        "audio_clip_id",
    ):
        if key in payload:
            _bounded_identifier(payload[key], key)
    for key in ("new_index", "lane", "start_frame", "frames", "source_start_frame"):
        if key in payload:
            _bounded_int(payload[key], key, 0 if key != "frames" else 1, 1_000_000)
    for key in ("delta_frames", "delta_lanes", "at_offset_frames"):
        if key in payload:
            _bounded_int(payload[key], key, -1_000_000, 1_000_000)
    if "frame" in payload:
        _bounded_int(payload["frame"], "frame", 0, 1_000_000)
    if "playhead_frame" in payload and payload["playhead_frame"] is not None:
        _bounded_int(payload["playhead_frame"], "playhead_frame", 0, 1_000_000)
    if "exclude_clip_id" in payload and payload["exclude_clip_id"] is not None:
        _bounded_identifier(payload["exclude_clip_id"], "exclude_clip_id")
    if "edge" in payload and payload["edge"] not in ("start", "end"):
        raise ValueError("edge is invalid")
    if "clip_ids" in payload:
        clip_ids = payload["clip_ids"]
        if type(clip_ids) is not list or len(clip_ids) > MAX_LEGACY_AUTHORING_ACTION_ARRAY:
            raise ValueError("clip_ids is invalid")
        for index, item in enumerate(clip_ids):
            _bounded_identifier(item, f"clip_ids[{index}]")
    if "points" in payload:
        points = payload["points"]
        if type(points) is not list or len(points) > MAX_LEGACY_AUTHORING_ACTION_ARRAY:
            raise ValueError("points is invalid")
        for index, item in enumerate(points):
            if type(item) is not dict or set(item) != {"offset_frames", "strength_per_mille"}:
                raise ValueError(f"points[{index}] is not closed")
            _bounded_int(item["offset_frames"], f"points[{index}].offset_frames", 0, 1_000_000)
            _bounded_int(
                item["strength_per_mille"], f"points[{index}].strength_per_mille", 0, 1_000
            )
    if "producer" in payload and payload["producer"] != AUTHORING_AVAILABILITY_PRODUCER:
        raise ValueError("producer is not the qualified availability producer")
    if "fingerprint" in payload:
        fingerprint = payload["fingerprint"]
        if type(fingerprint) is not str or not fingerprint.startswith("sha256:"):
            raise ValueError("fingerprint is invalid")
    if "facts" in payload:
        facts = payload["facts"]
        if type(facts) is not list or len(facts) > MAX_LEGACY_AUTHORING_ACTION_ARRAY:
            raise ValueError("facts is invalid")
        for index, item in enumerate(facts):
            if type(item) is not dict or set(item) != {"video_id", "availability"}:
                raise ValueError(f"facts[{index}] is not closed")
            _bounded_identifier(item["video_id"], f"facts[{index}].video_id")
            if item["availability"] not in ("available", "unavailable", "unknown"):
                raise ValueError(f"facts[{index}].availability is invalid")
    return value


def decode_authoring_action_json(data: bytes) -> dict[str, object]:
    """Decode the only action wire with strict bytes, UTF-8, JSON, depth and node bounds."""

    if type(data) is not bytes or not data or len(data) > MAX_AUTHORING_ACTION_BYTES:
        raise ValueError("authoring action bytes are invalid")
    try:
        text = data.decode("utf-8", errors="strict")
        value = json.loads(text, object_pairs_hook=_pairs, parse_constant=_reject_constant)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("authoring action JSON is invalid") from exc
    if _shape(value) > MAX_AUTHORING_ACTION_NODES:
        raise ValueError("authoring action exceeds the node bound")
    return _validate_action(value)


@dataclass(slots=True)
class _AuthoringEntry:
    seed: SidebarAuthoringSeed
    universe: OrderedDict[str, AdmittedSourceInput]
    not_admissible: dict[str, str]
    reference: ReferenceSetState
    timeline: TimelineState
    clip_counter: int
    touched_at: float
    source_binding: AuthoringSourceBindingReceipt | None
    timeline_history: TimelineHistoryState | None
    timeline_history_v2: TimelineHistoryStateV2 | None = None
    initialized_sources: PreparedAuthoringHistory | None = None
    initialization_fingerprint: str | None = None
    initializing: object | None = None
    lineage_token: object | None = field(default=None, repr=False)
    imported_outputs: dict[tuple[str, str], _ImportedOutput] = field(
        default_factory=dict, repr=False
    )
    importing: object | None = field(default=None, repr=False)
    production_owner: tuple[str, str] | None = field(default=None, repr=False)
    project_created: bool = field(default=False, repr=False)
    document_reference_json: str | None = field(default=None, repr=False)
    #: Ends with the editor and is carried through every replacement of this entry.
    life: EditorLife = field(default_factory=EditorLife, repr=False)
    # CRITICAL: transitions are not ``imported_outputs``. Those are keyed by the Production
    # workspace handle and ``ensure_from_production`` compares every key with it, so a
    # transition there would make the next open start an empty editor.
    transition_outputs: dict[str, _TransitionOutput] = field(default_factory=dict, repr=False)
    # CRITICAL: sources the editor can never use, with their code. `not_admissible` alone is not
    # enough: adding a source clears its mark there, and the next initialization would claim the
    # file again and take the whole editor away. Every field-by-field copy of an entry carries it.
    refused_sources: dict[str, str] = field(default_factory=dict, repr=False)


@dataclass(frozen=True, slots=True)
class _Tombstone:
    reason: str
    terminated_at: float
    recoverable_empty: bool = False


@dataclass(frozen=True, slots=True)
class _LedgerEntry:
    workspace_handle: str
    status: int
    body: dict[str, object] | None
    # A replay is only a replay when it is the same logical request; the entry binds the
    # cached outcome to the action+payload that produced it so a reused id with different
    # content is refused instead of silently answered with the old result.
    request_fingerprint: str


@dataclass(frozen=True, slots=True, repr=False)
class _ImportedOutput:
    asset_id: str
    segment_id: str
    claim: ProductionAuthoringOutputClaim = field(repr=False, compare=False)
    source: GeneratedAuthoringVideoSource = field(repr=False, compare=False)


@dataclass(frozen=True, slots=True, repr=False)
class _TransitionOutput:
    asset_id: str
    claim: ClipTransitionOutputClaim = field(repr=False, compare=False)
    source: GeneratedAuthoringVideoSource = field(repr=False, compare=False)


@dataclass(frozen=True, slots=True, repr=False)
class TransitionView:
    """What a clip transition reads of one editor at one moment."""

    state: NleAuthoringState
    reference: ReferenceSetState
    binding: AuthoringSourceBindingReceipt | None
    prepared: PreparedAuthoringHistory
    life: EditorLife


@dataclass(frozen=True, slots=True, repr=False)
class TransitionAdmission:
    """A transition's video in the editor: placed as ``clip_id``, or only listed, for ``reason``."""

    asset_id: str
    clip_id: str | None
    reason: str | None
    claim: ClipTransitionOutputClaim


#: ``(state with the new video, the sources before it, asset id, clip id)`` to the commands that
#: place it, or the closed reason it is not placed.
TransitionPlacer = Callable[
    [NleAuthoringState, PreparedAuthoringHistory, str, str], "tuple[NleCommand, ...] | str"
]
#: An edit that lands while the video is admitted starts the admission over, this often at most.
_TRANSITION_ATTEMPTS = 3


def _placement_transaction(
    history: TimelineHistoryStateV2, operation_id: str, commands: tuple[NleCommand, ...]
) -> dict[str, object]:
    """One transaction, so that one undo takes the whole placement back."""

    authoring = history.authoring
    return {
        "schema": TIMELINE_TRANSACTION_SCHEMA_V2,
        "authoring_schema": NLE_AUTHORING_SCHEMA,
        "profile_id": NLE_AUTHORING_PROFILE_ID,
        "operation_profile_id": NLE_OPERATION_PROFILE_ID,
        "request_id": operation_id,
        "transaction_id": operation_id,
        "workspace_handle": authoring.workspace_handle,
        "expected_workspace_revision": authoring.workspace_revision,
        "expected_timeline_revision": authoring.timeline_revision,
        "expected_timeline_fingerprint": authoring.timeline_fingerprint,
        "expected_authoring_fingerprint": authoring.authoring_fingerprint,
        "commands": [command.to_wire() for command in commands],
    }


@dataclass(frozen=True, slots=True, repr=False)
class _ImportLedgerEntry:
    workspace_handle: str
    request_digest: str
    response: ProductionAuthoringImportResponse | ProductionAuthoringImportResponseV2
    output_keys: tuple[tuple[str, str], ...]


def _request_fingerprint(name: str, payload: dict[str, object]) -> str:
    if name == "apply_timeline_transaction":
        try:
            transaction = decode_timeline_transaction_v2(payload)
        except ContractValidationError:
            try:
                legacy = decode_timeline_transaction(payload)
            except ContractValidationError:
                pass
            else:
                return f"timeline:{legacy.fingerprint}"
        else:
            # CRITICAL: the outer ledger and pure history owner must identify the same canonical
            # transaction. Hashing raw list order or pre-NFC text here would reject a core-safe
            # replay before the idempotency authority can return its original receipt.
            return f"timeline:{transaction.fingerprint}"
    return hashlib.sha256(
        json.dumps(
            {"action": name, "payload": payload},
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()


@dataclass(frozen=True, slots=True)
class AuthoringDispatchResult:
    status: int
    body: dict[str, object] | None


@dataclass(frozen=True, slots=True, repr=False)
class AuthoringMediaPreviewClaim:
    """Opaque currentness claim; only content-free clip geometry is public."""

    request: AuthoringPreviewRequest
    source_id: str
    source_start_frame: int
    frames: int
    video_fps: int
    _entry: _AuthoringEntry
    _clip: object
    _source_binding: AuthoringSourceBindingReceipt
    _source: object

    def __repr__(self) -> str:
        return "<AuthoringMediaPreviewClaim opaque>"

    def render(
        self,
        adapter: object,
        *,
        deadline: float,
        cancellation: object | None = None,
    ) -> tuple[bytearray, str]:
        from .authoring_source_binding import execute_transferred_authoring_preview
        from .retained_asset_use import RetainedVideoSource

        body, disposition = execute_transferred_authoring_preview(
            self._source,
            adapter,
            source_start_frame=self.source_start_frame,
            frames=self.frames,
            source_fps=self.video_fps,
            deadline=deadline,
            cancellation=cancellation,
        )
        # CRITICAL: a relinked video's `current()` reads identity only, so the content behind this
        # body is proven here. Not in `media_preview_is_current`: the route calls that on the event
        # loop under the registry lock, where hashing two files stalls every request.
        if type(self._source) is RetainedVideoSource:
            proven = False
            try:
                proven = self._source.verify_artifact()
            finally:
                if not proven:
                    body.clear()
            if not proven:
                raise AuthoringSourceBindingError("source_stale")
        return body, disposition


def _clearly_over_the_reference_bound(duration_milliseconds: int | None) -> bool:
    """Whether a captured duration is over the claim's reference bound by over one 24 fps frame."""

    if duration_milliseconds is None:
        return False
    # IMPORTANT: capture reads the container's duration, which can include audio padding, so a
    # duration at the edge is left to the claim, which measures the video frames.
    over = duration_milliseconds - qualified_av_limits().max_duration_ms_per_segment
    return over * 24 > 1000


def _seed_reference_state(
    seed: SidebarAuthoringSeed,
    *,
    source_binding_available: bool = True,
) -> tuple[OrderedDict[str, AdmittedSourceInput], dict[str, str], ReferenceSetState]:
    capacity = build_h3_base_capacity(
        authority="core.registry",
        fingerprint=seed.registry_fingerprint,
        timed=TimedReferenceLimits(
            max_duration_milliseconds=length.MAX_ACCEPTED_MILLISECONDS,
            max_frames=length.MAX_FRAME_COUNT,
        ),
    )
    state = create_reference_set(capacity)
    universe: OrderedDict[str, AdmittedSourceInput] = OrderedDict()
    not_admissible: dict[str, str] = {}
    pairings: list[tuple[str, str]] = []
    for row in seed.sources:
        source = AdmittedSourceInput(
            source_id=row.asset_id,
            kind=row.kind,
            fingerprint=row.identity_fingerprint,
            duration_milliseconds=row.duration_milliseconds,
        )
        universe[row.asset_id] = source
        if not source_binding_available:
            # IMPORTANT: a project retains the original source identities, not the Context's
            # one-owner media receipt. Admit no original media without that exact binding.
            not_admissible[row.asset_id] = "source_not_bound"
            continue
        if row.refusal is not None:
            # IMPORTANT: capture already named why the editor cannot offer this video, so the
            # closed code reaches the editor instead of the generic missing-duration answer. The
            # source is never added: it has no duration, and `initialize` never claims it.
            not_admissible[row.asset_id] = _publishable_code(row.refusal)
            continue
        if row.kind is MediaKind.VIDEO and _clearly_over_the_reference_bound(
            row.duration_milliseconds
        ):
            # The claim would refuse it at initialization; listing it now spares the job.
            not_admissible[row.asset_id] = "reference_too_long"
            continue
        try:
            state, _receipt = apply_reference_command(state, AddSource(state.revision, source))
        except ContractValidationError as exc:
            not_admissible[row.asset_id] = _publishable_code(str(exc).split(":", 1)[0])
            continue
        if row.kind is MediaKind.AUDIO and row.paired_video_id is not None:
            pairings.append((row.paired_video_id, row.asset_id))
    for video_id, audio_id in pairings:
        if video_id in not_admissible or audio_id in not_admissible:
            continue
        try:
            state, _receipt = apply_reference_command(
                state, IncludeSoundtrack(state.revision, video_id, audio_id)
            )
        except ContractValidationError as exc:
            not_admissible[audio_id] = _publishable_code(str(exc).split(":", 1)[0])
    return universe, not_admissible, state


def _require_title_edit_coverage(
    before: TimelineHistoryState | TimelineHistoryStateV2,
    after: TimelineHistoryState | TimelineHistoryStateV2,
    payload: dict[str, object],
) -> None:
    # IMPORTANT: admit only edited titles, using the verified packaged manifest, never system
    # fonts. Keep this host check outside qualified renderer files or rendering loses qualification.
    # Core validation runs first; publish neither history nor render-source state on refusal.
    targets: set[str] = set()
    for command in cast(list[dict[str, object]], payload["commands"]):
        fields = cast(dict[str, object], command["payload"])
        if command["kind"] == "insert_title_clip":
            targets.add(cast(str, cast(dict[str, object], fields["clip"])["clip_id"]))
        elif command["kind"] in {"set_text_content", "set_text_style"}:
            targets.add(cast(str, fields["clip_id"]))
    if not targets:
        return
    old_clips = (
        before.authoring.clips
        if isinstance(before, TimelineHistoryStateV2)
        else before.snapshot.clips
    )
    new_clips = (
        after.authoring.clips if isinstance(after, TimelineHistoryStateV2) else after.snapshot.clips
    )
    old_text = {clip.clip_id: clip.text for clip in old_clips}
    edited = [
        clip.text
        for clip in new_clips
        if clip.clip_id in targets
        and clip.text is not None
        and clip.text != old_text.get(clip.clip_id)
    ]
    if not edited:
        return
    manifest = load_packaged_font_manifest()
    for text in edited:
        require_text_coverage(manifest, text.font_asset_id, text.weight, text.style, text.content)


class AuthoringWorkspaceRegistry:
    """Finite process-local holder for authoring state; never persisted or logged."""

    def __init__(
        self,
        *,
        seed_claim: Callable[[str], SidebarAuthoringSeed] | None = None,
        workspace_claim: Callable[
            [str], SidebarAuthoringWorkspaceClaim
        ] = claim_sidebar_authoring_workspace,
        max_entries: int = MAX_AUTHORING_WORKSPACES,
        ttl_seconds: int = AUTHORING_WORKSPACE_TTL_SECONDS,
        max_ledger_entries: int = MAX_AUTHORING_REQUEST_LEDGER,
        max_tombstones: int = MAX_AUTHORING_TOMBSTONES,
        terminal_ttl_seconds: int = AUTHORING_TOMBSTONE_TTL_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        history_preparer: Callable[
            [dict[str, object], AuthoringSourceBindingReceipt | None], PreparedAuthoringHistory
        ] = prepare_authoring_history,
    ) -> None:
        if type(max_entries) is not int or not 1 <= max_entries <= MAX_AUTHORING_WORKSPACES:
            raise ValueError("authoring entry limit is invalid")
        if type(ttl_seconds) is not int or not 1 <= ttl_seconds <= 86_400:
            raise ValueError("authoring TTL is invalid")
        self._seed_claim = seed_claim
        self._workspace_claim = workspace_claim
        self._max_entries = max_entries
        self._ttl_seconds = ttl_seconds
        self._max_ledger_entries = max_ledger_entries
        self._max_tombstones = max_tombstones
        self._terminal_ttl_seconds = terminal_ttl_seconds
        self._clock = clock
        self._history_preparer = history_preparer
        self._entries: OrderedDict[str, _AuthoringEntry] = OrderedDict()
        self._ledger: OrderedDict[str, _LedgerEntry] = OrderedDict()
        self._import_ledger: OrderedDict[str, _ImportLedgerEntry] = OrderedDict()
        self._tombstones: OrderedDict[str, _Tombstone] = OrderedDict()
        self._lock = threading.RLock()
        self._recovery_ids = RecordIdentityMap()
        self._editor_recovery_changed: Callable[[str, bool, str | None], None] | None = None
        self._editor_recovery_protected: Callable[[str], bool] | None = None

    def configure_editor_recovery(
        self,
        changed: Callable[[str, bool, str | None], None] | None,
        protected: Callable[[str], bool] | None,
    ) -> None:
        with self._lock:
            self._editor_recovery_changed, self._editor_recovery_protected = changed, protected

    def _editor_recovery_stamp(self, handle: str) -> object:
        entry = self._entries.get(handle)
        if entry is None:
            return None
        history = entry.timeline_history_v2
        return (
            entry.reference.revision,
            entry.timeline.revision,
            None
            if history is None
            else (
                history.authoring.authoring_fingerprint,
                history.selection,
                tuple(row.cursor for row in history.undo_entries),
                tuple(row.cursor for row in history.redo_entries),
            ),
        )

    def _notify_editor_recovery(self, handle: str) -> None:
        if self._editor_recovery_changed is not None:
            entry = self._entries.get(handle)
            production_handle = (
                None
                if entry is None or entry.production_owner is None
                else entry.production_owner[0]
            )
            self._editor_recovery_changed(handle, entry is None, production_handle)

    def recovery_metadata(self) -> tuple[StateRecord, ...]:
        """A no-prose read: no source probe, timeline materialization, pruning or disk IO."""
        with self._lock:
            identities = self._recovery_ids.reconcile(tuple(self._entries))
            rows = []
            for handle, entry in self._entries.items():
                identifier, created = identities[handle]
                history = entry.timeline_history
                if entry.timeline_history_v2 is not None:
                    workspace_revision = entry.timeline_history_v2.authoring.workspace_revision
                    timeline_revision = entry.timeline_history_v2.authoring.timeline_revision
                elif history is not None:
                    workspace_revision = history.snapshot.workspace_revision
                    timeline_revision = history.snapshot.timeline_revision
                else:
                    workspace_revision = entry.reference.revision
                    timeline_revision = entry.timeline.revision
                # CRITICAL: edited clips, labels and source handles stay with their owner.
                # Recovery records only revisions, never history.to_wire() or source probes.
                rows.append(
                    decode_record(
                        {
                            "record_id": identifier,
                            "kind": "authoring",
                            "created_at_ms": created,
                            "closed_at_ms": None,
                            "segment_count": 0,
                            "state": "workspace_active",
                            "last_transition": None,
                            "revisions": {
                                "workspace": workspace_revision,
                                "reference": entry.reference.revision,
                                "timeline": timeline_revision,
                                "context": None,
                                "transition": 0,
                            },
                        }
                    )
                )
            return tuple(rows)

    def _record_tombstone(self, handle: str, tombstone: _Tombstone) -> None:
        self._tombstones[handle] = tombstone
        self._tombstones.move_to_end(handle)
        while len(self._tombstones) > self._max_tombstones:
            self._tombstones.popitem(last=False)

    def _prune(self, now: float) -> None:
        expired = [
            handle
            for handle, entry in self._entries.items()
            if now - entry.touched_at >= self._ttl_seconds
            # CRITICAL: signal a dirty save before removal; failures retain the actual owner.
            and not (
                self._editor_recovery_protected is not None
                and self._editor_recovery_protected(handle)
            )
        ]
        for handle in expired:
            entry = self._entries.pop(handle, None)
            if entry is not None:
                entry.life.end()
            self._notify_editor_recovery(handle)
            recoverable_empty = False
            if entry is not None and entry.project_created:
                _universe, _unavailable, initial_reference = _seed_reference_state(
                    entry.seed, source_binding_available=False
                )
                initial_timeline = create_timeline(
                    build_h3_timeline_profile(build_temporal_profile()),
                    build_h3_timeline_limits(),
                    reference_view(initial_reference),
                )
                history = entry.timeline_history_v2 or entry.timeline_history
                history_clips = (
                    history.authoring.clips
                    if isinstance(history, TimelineHistoryStateV2)
                    else history.snapshot.clips
                    if history is not None
                    else ()
                )
                recoverable_empty = (
                    entry.reference == initial_reference
                    and entry.timeline == initial_timeline
                    and entry.clip_counter == 0
                    and not entry.imported_outputs
                    and not entry.transition_outputs
                    and entry.importing is None
                    and entry.initializing is None
                    and (
                        history is None
                        or (
                            not history.undo_entries
                            and not history.redo_entries
                            and not history_clips
                        )
                    )
                )
            if entry is not None and entry.source_binding is not None:
                entry.source_binding.release()
            if entry is not None and entry.timeline_history is not None:
                entry.timeline_history = release_timeline_history(entry.timeline_history)
            if entry is not None and entry.timeline_history_v2 is not None:
                entry.timeline_history_v2 = release_timeline_history_v2(entry.timeline_history_v2)
            if entry is not None and entry.initialized_sources is not None:
                entry.initialized_sources.discard()
            self._record_tombstone(handle, _Tombstone("expired", now, recoverable_empty))
        dead = [
            handle
            for handle, item in self._tombstones.items()
            if now - item.terminated_at >= self._terminal_ttl_seconds
        ]
        for handle in dead:
            self._tombstones.pop(handle, None)
        retained = set(self._entries) | set(self._tombstones)
        for request_id in tuple(self._ledger):
            if self._ledger[request_id].workspace_handle not in retained:
                self._ledger.pop(request_id, None)
        for request_id in tuple(self._import_ledger):
            if self._import_ledger[request_id].workspace_handle not in retained:
                self._import_ledger.pop(request_id, None)

    def _entry(self, handle: str) -> _AuthoringEntry:
        entry = self._entries.get(handle)
        if entry is None:
            if handle in self._tombstones:
                raise AuthoringWorkbenchError(410, "workspace_gone")
            raise AuthoringWorkbenchError(404, "workspace_unavailable")
        # IMPORTANT: every request finds its workspace here. A still's copy has its own short
        # clock, so without this it dies 900 s after the Context run while the editor is in use.
        if entry.source_binding is not None:
            entry.source_binding.renew()
        return entry

    def ensure_from_production(
        self,
        production_registry: ProductionWorkspaceRegistry,
        *,
        workspace_handle: str,
        workspace_id: str,
        preferred_authoring_handle: str | None,
    ) -> AuthoringDispatchResult:
        """Reuse or create one target under the live Production owner's original seed."""

        from .comfyui_production_workspace import (
            ProductionWorkbenchError,
            ProductionWorkspaceRegistry,
        )

        if type(production_registry) is not ProductionWorkspaceRegistry:
            raise AuthoringWorkbenchError(400, "request_invalid")
        owner = (workspace_handle, workspace_id)
        now = self._clock()
        try:
            # CRITICAL: Authoring then Production is the import lock order. Reversing it can
            # deadlock generated-source currentness checks; releasing Production before binding
            # permits a released project to acquire a newly created editor.
            with self._lock:
                self._prune(now)
                with production_registry.authoring_anchor_for_project(*owner) as anchor:
                    if anchor.target_handle is not None:
                        target = self._entries.get(anchor.target_handle)
                        if target is None:
                            tombstone = self._tombstones.get(anchor.target_handle)
                            if tombstone is None or not tombstone.recoverable_empty:
                                raise AuthoringWorkbenchError(410, "associated_editor_gone")
                            # IMPORTANT: only an expired, provably empty project-created editor
                            # may be replaced. A lost edited target must never become a blank one.
                            anchor.target_handle = None
                        else:
                            if target.production_owner != owner:
                                raise AuthoringWorkbenchError(409, "associated_editor_mismatch")
                            target.touched_at = now
                            if target.source_binding is not None:
                                target.source_binding.renew()
                            self._entries.move_to_end(anchor.target_handle)
                            return AuthoringDispatchResult(
                                200, self._projection(anchor.target_handle, target)
                            )
                    seed = anchor.seed
                    if preferred_authoring_handle is not None:
                        preferred = self._entries.get(preferred_authoring_handle)
                        if (
                            preferred is not None
                            and preferred.production_owner is None
                            and preferred.lineage_token is seed.lineage_token
                            and preferred.seed.source_id == seed.source_id
                            and preferred.seed.registry_fingerprint == seed.registry_fingerprint
                            and all(
                                output_key[0] == workspace_handle
                                for output_key in preferred.imported_outputs
                            )
                        ):
                            preferred.production_owner = owner
                            preferred.touched_at = now
                            if preferred.source_binding is not None:
                                preferred.source_binding.renew()
                            anchor.target_handle = preferred_authoring_handle
                            self._entries.move_to_end(preferred_authoring_handle)
                            return AuthoringDispatchResult(
                                200, self._projection(preferred_authoring_handle, preferred)
                            )
                    if len(self._entries) >= self._max_entries:
                        raise AuthoringWorkbenchError(429, "workspace_capacity")
                    universe, not_admissible, reference = _seed_reference_state(
                        seed, source_binding_available=False
                    )
                    timeline = create_timeline(
                        build_h3_timeline_profile(build_temporal_profile()),
                        build_h3_timeline_limits(),
                        reference_view(reference),
                    )
                    handle = "authoring-" + secrets.token_hex(16)
                    target = _AuthoringEntry(
                        seed=seed,
                        universe=universe,
                        not_admissible=not_admissible,
                        reference=reference,
                        timeline=timeline,
                        clip_counter=0,
                        touched_at=now,
                        source_binding=None,
                        timeline_history=None,
                        lineage_token=seed.lineage_token,
                        production_owner=owner,
                        project_created=True,
                    )
                    projection = self._projection(handle, target)
                    self._entries[handle] = target
                    anchor.target_handle = handle
                    return AuthoringDispatchResult(201, projection)
        except ProductionWorkbenchError as exc:
            raise AuthoringWorkbenchError(exc.status, exc.code) from None

    @staticmethod
    def _history_projection(
        handle: str,
        history: TimelineHistoryState | TimelineHistoryStateV2,
        rejection: str | None = None,
    ) -> dict[str, object]:
        if isinstance(history, TimelineHistoryStateV2):
            return timeline_history_projection_v2(handle, history, rejection)
        undo_cursor = history.undo_entries[-1].cursor if history.undo_entries else None
        redo_cursor = history.redo_entries[-1].cursor if history.redo_entries else None
        return {
            "schema": TIMELINE_HISTORY_PROJECTION_SCHEMA,
            "workspace_handle": handle,
            "snapshot": history.snapshot.to_wire(),
            "selection": list(history.selection),
            # CRITICAL: expose only the backend-owned branch heads. A browser-retained receipt may
            # be stale after reload, undo, or quota eviction and must never reconstruct a cursor.
            "undo_cursor": undo_cursor,
            "redo_cursor": redo_cursor,
            "rejection": None if rejection is None else {"code": rejection},
        }

    @staticmethod
    def _history(entry: _AuthoringEntry) -> TimelineHistoryState | TimelineHistoryStateV2:
        history = entry.timeline_history_v2 or entry.timeline_history
        if history is None:
            raise AuthoringWorkbenchError(422, "timeline_history_unavailable")
        return history

    @staticmethod
    def _owns_history(
        entry: _AuthoringEntry,
        history: TimelineHistoryState | TimelineHistoryStateV2,
    ) -> bool:
        if isinstance(history, TimelineHistoryStateV2):
            return entry.timeline_history_v2 is history
        return entry.timeline_history is history

    @staticmethod
    def _render_snapshot(
        history: TimelineHistoryState | TimelineHistoryStateV2,
    ) -> PublicCompositionSnapshot | None:
        if isinstance(history, TimelineHistoryStateV2):
            return materialize_render_snapshot(history.authoring)
        return history.snapshot

    def bind_timeline_history_snapshot(self, snapshot: PublicCompositionSnapshot) -> None:
        """Bind one backend-accepted M25 snapshot to its existing authoring workspace."""

        if not isinstance(snapshot, PublicCompositionSnapshot):
            raise AuthoringWorkbenchError(422, "timeline_snapshot_invalid")
        now = self._clock()
        with self._lock:
            self._prune(now)
            entry = self._entry(snapshot.workspace_handle)
            current = entry.timeline_history_v2 or entry.timeline_history
            # CRITICAL: browser input must never initialize or replace this state. Only an exact
            # backend-accepted snapshot may bind once; replacement here would bypass CAS and
            # let a later integration silently erase history.
            if current is not None:
                current_snapshot = self._render_snapshot(current)
                if current_snapshot == snapshot and not current.released:
                    return
                raise AuthoringWorkbenchError(409, "timeline_history_already_bound")
            entry.timeline_history = TimelineHistoryState.initialize(snapshot)
            entry.touched_at = now
            self._entries.move_to_end(snapshot.workspace_handle)

    def _projection(
        self, handle: str, entry: _AuthoringEntry, rejection: str | None = None
    ) -> dict[str, object]:
        reference = entry.reference
        projected = canonical_projection(reference)
        capacity = capacity_projection(reference)
        labels: dict[str, dict[str, object]] = {
            str(asset.to_wire()["source_id"]): asset.to_wire() for asset in projected.assets
        }
        sources: list[dict[str, object]] = []
        for source_id, source in entry.universe.items():
            admitted = reference.entry(source_id) is not None
            wire_label = labels.get(source_id)
            derived: str | None = None
            if admitted and source.kind is MediaKind.VIDEO:
                derived = derived_soundtrack_state(reference, source_id).value
            sources.append(
                {
                    "source_id": source_id,
                    "kind": source.kind.value,
                    "admitted": admitted,
                    "admissible": source_id not in entry.not_admissible,
                    "reason": entry.not_admissible.get(source_id),
                    "duration_milliseconds": source.duration_milliseconds,
                    "label": None if wire_label is None else wire_label["label"],
                    "paired_with": None if wire_label is None else wire_label["paired_with"],
                    "derived_soundtrack": derived,
                    "preview": authoring_source_preview_capability(
                        entry.source_binding, source_id
                    ).to_wire(),
                }
            )
        view = reference_view(reference)
        return {
            "schema": AUTHORING_PROJECTION_SCHEMA,
            "workspace_handle": handle,
            "context_source_id": entry.seed.source_id,
            "task_mode": entry.seed.task_mode.value,
            "registry_fingerprint": entry.seed.registry_fingerprint,
            "reference": {
                "revision": reference.revision,
                "sources": sources,
                "canonical": [asset.to_wire() for asset in projected.assets],
                "soundtracks": [row.to_wire() for row in projected.soundtracks],
                "queue_blockers": [row.to_wire() for row in projected.queue_blockers],
                "capacity": capacity.to_wire(),
            },
            "availability": {
                "producer": reference.availability_producer,
                "revision": reference.availability_revision,
            },
            "timeline": {
                "revision": entry.timeline.revision,
                "content_fingerprint": entry.timeline.content_fingerprint(),
                "profile": {
                    "video_fps": entry.timeline.profile.video_fps,
                    "frame_grid": entry.timeline.profile.frame_grid,
                    "audio_period_frames": entry.timeline.profile.audio_period_frames,
                    "max_extent_frames": entry.timeline.profile.max_extent_frames,
                },
                "clips": [clip.to_wire() for clip in entry.timeline.clips],
                "links": [link.to_wire() for link in entry.timeline.links],
                "selection": list(entry.timeline.selection),
                "blockers": [row.to_wire() for row in timeline_blockers(entry.timeline, view)],
            },
            "rejection": None if rejection is None else {"code": rejection},
        }

    @staticmethod
    def _require_import_deadline(deadline: float, cancelled: Callable[[], bool]) -> None:
        if cancelled():
            raise AuthoringWorkbenchError(408, "cancelled")
        if type(deadline) is not float or deadline <= time.monotonic():
            raise AuthoringWorkbenchError(408, "timed_out")

    @staticmethod
    def _prepared_with_catalog(
        previous: PreparedAuthoringHistory,
        binding: AuthoringSourceBindingReceipt,
        history: TimelineHistoryState | TimelineHistoryStateV2,
        *,
        source_reference_revision: int,
        source_timeline_revision: int,
    ) -> PreparedAuthoringHistory:
        if isinstance(history, TimelineHistoryStateV2):
            authoring_state = history.authoring
            snapshot = materialize_render_snapshot(authoring_state)
            catalog = authoring_state.assets
        else:
            snapshot = history.snapshot
            authoring_state = None
            catalog = snapshot.assets
        claims = tuple(
            claim_render_source(binding, asset.asset_id)
            for asset in catalog
            if asset.kind != "font"
        )
        if {claim.asset.asset_id: claim.asset for claim in claims} != {
            asset.asset_id: asset for asset in catalog if asset.kind != "font"
        }:
            raise AuthoringSourceBindingError("source_facts_mismatch")
        prepared = PreparedAuthoringHistory(
            snapshot,
            binding.generation,
            claims,
            previous.fonts,
            authoring_state,
            source_reference_revision,
            source_timeline_revision,
        )
        if not prepared.current():
            prepared.discard()
            raise AuthoringSourceBindingError("source_stale")
        return prepared

    def _catalogued(
        self,
        reference: ReferenceSetState,
        history: TimelineHistoryState | TimelineHistoryStateV2,
        prepared: PreparedAuthoringHistory,
        binding: AuthoringSourceBindingReceipt,
        batch: tuple[AdmittedSourceInput, ...],
        public_assets: tuple[PublicAsset, ...],
        *,
        source_timeline_revision: int,
        place: Callable[
            [TimelineHistoryState | TimelineHistoryStateV2],
            TimelineHistoryState | TimelineHistoryStateV2,
        ]
        | None = None,
    ) -> tuple[
        ReferenceSetState,
        TimelineHistoryState | TimelineHistoryStateV2,
        PreparedAuthoringHistory,
    ]:
        """The reference set, history and render sources with new videos in them, unpublished."""

        candidate_reference = apply_video_source_batch(reference, batch)
        candidate_history = (
            refresh_authoring_asset_catalog_v2(history, public_assets)
            if isinstance(history, TimelineHistoryStateV2)
            else refresh_timeline_asset_catalog(history, public_assets)
        )
        if place is not None:
            candidate_history = place(candidate_history)
        candidate_prepared = self._prepared_with_catalog(
            prepared,
            binding,
            candidate_history,
            source_reference_revision=candidate_reference.revision,
            source_timeline_revision=source_timeline_revision,
        )
        return candidate_reference, candidate_history, candidate_prepared

    @staticmethod
    def _with_video_row(
        document_reference_json: str | None, row: AdmittedSourceInput
    ) -> str | None:
        """A project editor's saved source list with one more video, its missing rows kept."""

        if document_reference_json is None:
            return None
        from ..core.project_document import project_bytes

        portable = json.loads(document_reference_json)
        portable["sources"].append(
            {
                "source_id": row.source_id,
                "kind": row.kind.value,
                "duration_milliseconds": row.duration_milliseconds,
            }
        )
        return project_bytes(portable).decode()

    def _unchanged_since_capture(
        self,
        handle: str,
        entry: _AuthoringEntry,
        token: object,
        reference: ReferenceSetState,
        timeline: TimelineState,
        history: TimelineHistoryState | TimelineHistoryStateV2,
        prepared: PreparedAuthoringHistory,
        binding: AuthoringSourceBindingReceipt | None,
    ) -> bool:
        current = self._entries.get(handle)
        return (
            current is entry
            and current.importing is token
            and current.reference is reference
            and current.timeline is timeline
            and self._owns_history(current, history)
            and current.initialized_sources is prepared
            and current.source_binding is binding
        )

    def _transition_entry(self, handle: str) -> _AuthoringEntry:
        """The editor of a transition action, under the lock, with the import's error names."""

        try:
            entry = self._entry(handle)
        except AuthoringWorkbenchError:
            raise AuthoringWorkbenchError(410, "authoring_gone") from None
        if entry.timeline_history_v2 is None or entry.initialized_sources is None:
            raise AuthoringWorkbenchError(422, "render_sources_unavailable")
        if entry.initializing is not None or entry.importing is not None:
            raise AuthoringWorkbenchError(423, "workspace_busy")
        return entry

    def transition_view(self, workspace_handle: str) -> TransitionView:
        """What a clip transition reads of the editor. Reads no media."""

        with self._lock:
            now = self._clock()
            self._prune(now)
            entry = self._transition_entry(workspace_handle)
            entry.touched_at = now
            self._entries.move_to_end(workspace_handle)
            history = entry.timeline_history_v2
            prepared = entry.initialized_sources
            if history is None or prepared is None:  # pragma: no cover - held by the line above
                raise AuthoringWorkbenchError(500, "internal_invariant")
            return TransitionView(
                history.authoring, entry.reference, entry.source_binding, prepared, entry.life
            )

    def admit_transition_output(
        self,
        workspace_handle: str,
        *,
        operation_id: str,
        receipt: SegmentArtifactReceipt,
        store: PrivateSegmentArtifactStore,
        media_adapter: QualifiedAVMediaAdapter,
        place: TransitionPlacer,
        deadline: float,
        cancelled: Callable[[], bool] = lambda: False,
    ) -> TransitionAdmission:
        """Admit a transition's video as a source and, when ``place`` answers commands, place it.

        Nothing is published when it raises. The transition's own refusals are
        ``ClipTransitionError``: they never pass the authoring route and are not its vocabulary.
        A source failure stays an ``AuthoringSourceBindingError`` for the caller to name.
        """

        self._require_import_deadline(deadline, cancelled)
        token = object()
        with self._lock:
            self._prune(self._clock())
            entry = self._transition_entry(workspace_handle)
            entry.importing = token
        source: GeneratedAuthoringVideoSource | None = None
        composite: CompositeAuthoringSourceBindingReceipt | None = None
        prepared: PreparedAuthoringHistory | None = None
        committed = False
        try:
            claim = ClipTransitionOutputClaim(receipt, store, entry.life)
            asset_id = "generated." + secrets.token_hex(16)
            try:
                source = stage_generated_authoring_source(
                    receipt=receipt,
                    store=store,
                    media_adapter=media_adapter,
                    scratch_root=media_adapter._scratch_root,
                    production_is_current=claim.current,
                    deadline=deadline,
                    cancelled=cancelled,
                )
            except AuthoringSourceBindingError as exc:
                if exc.code in {"timed_out", "cancelled", "source_stale"}:
                    raise
                # The video is not one the editor can admit: other extents, or not readable.
                # Only this step says so: a failure over another source is not the video's.
                raise ClipTransitionError("transition_output_refused") from None
            # CRITICAL: the generation graph always writes the finished sound
            # (clipTransitionGraph.ts, CreateVideo) and the placement mutes or fades that track.
            # A video without a bound track would be refused later as placement_unavailable, which
            # hides the fault, or, between two sounding clips at unit gain, be placed silent and
            # noticed only at the final render.
            if source.facts.embedded_audio.disposition != "present_bound":
                raise ClipTransitionError("transition_output_refused")
            admitted = AdmittedSourceInput(
                source_id=asset_id,
                kind=MediaKind.VIDEO,
                fingerprint=canonical_fingerprint(
                    {
                        "schema": GENERATED_AUTHORING_SOURCE_SCHEMA,
                        "clip_transition_operation": operation_id,
                    }
                ),
                duration_milliseconds=source.duration_milliseconds,
            )
            public_assets = (source.public_asset(asset_id),)
            for _ in range(_TRANSITION_ATTEMPTS):
                self._require_import_deadline(deadline, cancelled)
                with self._lock:
                    current = self._entries.get(workspace_handle)
                    if current is None or current.life is not entry.life:
                        raise AuthoringWorkbenchError(410, "authoring_gone")
                    if current is not entry:
                        # A relink replaced the entry of the same editor: nothing is kept, and the
                        # page asks again.
                        raise AuthoringWorkbenchError(423, "workspace_busy")
                    reference, timeline = entry.reference, entry.timeline
                    history = entry.timeline_history_v2
                    sources = entry.initialized_sources
                    binding = entry.source_binding
                if history is None or sources is None:  # pragma: no cover - never taken away
                    raise AuthoringWorkbenchError(500, "internal_invariant")
                composite = CompositeAuthoringSourceBindingReceipt(binding, {asset_id: source})
                clip_id = "transition-" + secrets.token_hex(8)
                outcome: dict[str, str] = {}

                def placed(
                    candidate: TimelineHistoryState | TimelineHistoryStateV2,
                    sources: PreparedAuthoringHistory = sources,
                    clip_id: str = clip_id,
                    outcome: dict[str, str] = outcome,
                ) -> TimelineHistoryState | TimelineHistoryStateV2:
                    if not isinstance(candidate, TimelineHistoryStateV2):
                        raise AuthoringWorkbenchError(500, "internal_invariant")
                    answer = place(candidate.authoring, sources, asset_id, clip_id)
                    if isinstance(answer, str):
                        outcome["reason"] = answer
                        return candidate
                    try:
                        updated, _ = apply_timeline_transaction_v2(
                            candidate, _placement_transaction(candidate, operation_id, answer)
                        )
                    except ContractValidationError:
                        outcome["reason"] = "placement_unavailable"
                        return candidate
                    outcome["clip_id"] = clip_id
                    return updated

                candidate_reference, candidate_history, prepared = self._catalogued(
                    reference,
                    history,
                    sources,
                    composite,
                    (admitted,),
                    public_assets,
                    source_timeline_revision=timeline.revision,
                    place=placed,
                )
                if not isinstance(candidate_history, TimelineHistoryStateV2):
                    raise AuthoringWorkbenchError(500, "internal_invariant")
                with self._lock:
                    self._prune(self._clock())
                    if not self._unchanged_since_capture(
                        workspace_handle,
                        entry,
                        token,
                        reference,
                        timeline,
                        history,
                        sources,
                        binding,
                    ):
                        # The user edited meanwhile: the unpublished candidate is dropped, its
                        # composite is not released (that would release the staged video).
                        prepared.discard()
                        prepared = composite = None
                        continue
                    universe = OrderedDict(entry.universe)
                    universe[asset_id] = admitted
                    candidate = replace(
                        entry,
                        universe=universe,
                        reference=candidate_reference,
                        source_binding=composite,
                        timeline_history_v2=candidate_history,
                        initialized_sources=prepared,
                        document_reference_json=self._with_video_row(
                            entry.document_reference_json, admitted
                        ),
                        transition_outputs={
                            **entry.transition_outputs,
                            asset_id: _TransitionOutput(asset_id, claim, source),
                        },
                        importing=None,
                        touched_at=self._clock(),
                    )
                    composite.activate()
                    # CRITICAL: as in the import, only the table swap follows the activation.
                    self._entries[workspace_handle] = candidate
                    self._entries.move_to_end(workspace_handle)
                    committed = True
                    self._notify_editor_recovery(workspace_handle)
                sources.discard()
                return TransitionAdmission(
                    asset_id, outcome.get("clip_id"), outcome.get("reason"), claim
                )
            raise AuthoringWorkbenchError(423, "workspace_busy")
        except ContractValidationError as exc:
            code = str(exc).split(":", 1)[0]
            if code.startswith("capacity_") or code == "resource_limit":
                raise ClipTransitionError("transition_source_limit") from None
            raise AuthoringWorkbenchError(500, "internal_invariant") from None
        finally:
            if not committed:
                if prepared is not None:
                    prepared.discard()
                if composite is not None:
                    composite.release()
                elif source is not None:
                    source.release()
                with self._lock:
                    if entry.importing is token:
                        entry.importing = None

    def import_production_outputs(
        self,
        request: ProductionAuthoringImportRequest | ProductionAuthoringImportRequestV2,
        *,
        production_registry: ProductionWorkspaceRegistry,
        media_adapter: QualifiedAVMediaAdapter,
        deadline: float,
        cancelled: Callable[[], bool] = lambda: False,
    ) -> ProductionAuthoringImportResponse | ProductionAuthoringImportResponseV2:
        """Atomically add current same-lineage raw Production artifacts to Authoring."""

        from .av_reconstruction_media import QualifiedAVMediaAdapter
        from .comfyui_production_workspace import (
            ProductionWorkbenchError,
            ProductionWorkspaceRegistry,
        )

        if (
            type(request)
            not in {ProductionAuthoringImportRequest, ProductionAuthoringImportRequestV2}
            or type(production_registry) is not ProductionWorkspaceRegistry
            or type(media_adapter) is not QualifiedAVMediaAdapter
            or not callable(cancelled)
        ):
            raise AuthoringWorkbenchError(400, "request_invalid")
        self._require_import_deadline(deadline, cancelled)
        token = object()
        entry: _AuthoringEntry | None = None
        captured_reference: ReferenceSetState | None = None
        captured_timeline: TimelineState | None = None
        captured_history: TimelineHistoryState | TimelineHistoryStateV2 | None = None
        captured_prepared: PreparedAuthoringHistory | None = None
        captured_binding: AuthoringSourceBindingReceipt | None = None
        captured_universe: OrderedDict[str, AdmittedSourceInput] | None = None
        captured_not_admissible: dict[str, str] | None = None
        claims: tuple[ProductionAuthoringOutputClaim, ...] = ()
        existing_by_output: dict[str, _ImportedOutput] = {}
        try:
            with self._lock:
                self._prune(self._clock())
                entry = self._entry(request.authoring_workspace_handle)
                replay = self._import_ledger.get(request.request_id)
                if replay is not None:
                    if (
                        replay.request_digest != request.digest
                        or replay.workspace_handle != request.authoring_workspace_handle
                    ):
                        raise AuthoringWorkbenchError(409, "request_replay_mismatch")
                    for key in replay.output_keys:
                        imported = entry.imported_outputs.get(key)
                        if (
                            imported is None
                            or not imported.source.owner_retained()
                            or not imported.claim.current()
                        ):
                            raise AuthoringWorkbenchError(409, "source_stale")
                    self._import_ledger.move_to_end(request.request_id)
                    return replay.response
                history = self._history(entry)
                if isinstance(request, ProductionAuthoringImportRequestV2) != isinstance(
                    history, TimelineHistoryStateV2
                ):
                    raise AuthoringWorkbenchError(409, "unsupported_profile")
                prepared = entry.initialized_sources
                if prepared is None:
                    raise AuthoringWorkbenchError(422, "render_sources_unavailable")
                if entry.initializing is not None or entry.importing is not None:
                    raise AuthoringWorkbenchError(423, "workspace_busy")
                timeline_fingerprint = entry.timeline.content_fingerprint()
                if isinstance(history, TimelineHistoryStateV2):
                    nle_authoring = history.authoring
                    snapshot = None
                else:
                    nle_authoring = None
                    snapshot = self._render_snapshot(history)
                identity_is_stale = (
                    entry.seed.registry_fingerprint
                    != request.expected_authoring_registry_fingerprint
                    or entry.reference.revision != request.expected_authoring_reference_revision
                    or entry.timeline.revision != request.expected_authoring_timeline_revision
                    or timeline_fingerprint
                    != request.expected_authoring_timeline_content_fingerprint
                )
                if isinstance(request, ProductionAuthoringImportRequestV2):
                    identity_is_stale = identity_is_stale or (
                        request.authoring_schema != NLE_AUTHORING_SCHEMA
                        or request.profile_id != NLE_AUTHORING_PROFILE_ID
                        or nle_authoring is None
                        or nle_authoring.workspace_revision
                        != request.expected_nle_workspace_revision
                        or nle_authoring.timeline_revision != request.expected_nle_timeline_revision
                        or nle_authoring.timeline_fingerprint
                        != request.expected_nle_timeline_fingerprint
                        or nle_authoring.authoring_fingerprint
                        != request.expected_nle_authoring_fingerprint
                    )
                else:
                    identity_is_stale = identity_is_stale or (
                        snapshot is None
                        or snapshot.workspace_revision != request.expected_nle_workspace_revision
                        or snapshot.timeline_revision != request.expected_nle_timeline_revision
                        or snapshot.timeline_fingerprint
                        != request.expected_nle_timeline_fingerprint
                        or snapshot.public_fingerprint != request.expected_nle_public_fingerprint
                    )
                if identity_is_stale:
                    raise AuthoringWorkbenchError(409, "authoring_stale")
                if entry.lineage_token is None:
                    raise AuthoringWorkbenchError(409, "lineage_mismatch")
                if entry.production_owner is not None and entry.production_owner != (
                    request.production_workspace_handle,
                    request.production_workspace_id,
                ):
                    raise AuthoringWorkbenchError(409, "production_owner_mismatch")
                # IMPORTANT: every dual-registry section takes Authoring first and Production
                # second. Reversing this order deadlocks generated-source currentness callbacks.
                claims = production_registry.claim_authoring_output_batch(
                    workspace_handle=request.production_workspace_handle,
                    workspace_id=request.production_workspace_id,
                    expected_workspace_revision=request.expected_production_workspace_revision,
                    expected_workspace_fingerprint=(
                        request.expected_production_workspace_fingerprint
                    ),
                    pairs=tuple((row.segment_id, row.output_handle) for row in request.entries),
                )
                if any(claim.lineage_token is not entry.lineage_token for claim in claims):
                    raise AuthoringWorkbenchError(409, "lineage_mismatch")
                for claim in claims:
                    imported = entry.imported_outputs.get(
                        (claim.workspace_handle, claim.output_handle)
                    )
                    if imported is None:
                        continue
                    if (
                        imported.segment_id != claim.segment_id
                        or imported.claim.receipt is not claim.receipt
                        or imported.claim.store is not claim.store
                        or not imported.claim.current()
                        or not imported.source.owner_retained()
                    ):
                        raise AuthoringWorkbenchError(409, "source_stale")
                    existing_by_output[claim.output_handle] = imported
                entry.importing = token
                captured_reference = entry.reference
                captured_timeline = entry.timeline
                captured_history = history
                captured_prepared = prepared
                captured_binding = entry.source_binding
                captured_universe = OrderedDict(entry.universe)
                captured_not_admissible = dict(entry.not_admissible)
        except ProductionWorkbenchError as exc:
            code = {
                "workspace_unavailable": "production_gone",
                "workspace_gone": "production_gone",
            }.get(exc.code, exc.code)
            raise AuthoringWorkbenchError(exc.status, code) from None
        except AuthoringWorkbenchError as exc:
            code = {
                "workspace_unavailable": "authoring_gone",
                "workspace_gone": "authoring_gone",
            }.get(exc.code, exc.code)
            if code == exc.code:
                raise
            raise AuthoringWorkbenchError(exc.status, code) from None

        if (
            entry is None
            or captured_reference is None
            or captured_timeline is None
            or captured_history is None
            or captured_prepared is None
            or captured_universe is None
            or captured_not_admissible is None
        ):  # pragma: no cover - assigned atomically above
            raise AuthoringWorkbenchError(500, "internal_invariant")

        staged_sources: dict[str, GeneratedAuthoringVideoSource] = {}
        assigned: dict[str, tuple[str, GeneratedAuthoringVideoSource]] = {}
        composite: CompositeAuthoringSourceBindingReceipt | None = None
        candidate_prepared: PreparedAuthoringHistory | None = None
        committed = False
        try:
            reserved_ids = set(captured_universe)
            for claim in claims:
                existing = existing_by_output.get(claim.output_handle)
                if existing is not None:
                    assigned[claim.output_handle] = (existing.asset_id, existing.source)
                    continue
                self._require_import_deadline(deadline, cancelled)
                for _ in range(8):
                    asset_id = "generated." + secrets.token_hex(16)
                    if asset_id not in reserved_ids:
                        break
                else:
                    raise AuthoringWorkbenchError(429, "capacity")
                source = stage_generated_authoring_source(
                    receipt=claim.receipt,
                    store=claim.store,
                    media_adapter=media_adapter,
                    scratch_root=media_adapter._scratch_root,
                    production_is_current=claim.current,
                    deadline=deadline,
                    cancelled=cancelled,
                )
                reserved_ids.add(asset_id)
                staged_sources[asset_id] = source
                assigned[claim.output_handle] = (asset_id, source)

            new_claims = tuple(
                claim for claim in claims if claim.output_handle not in existing_by_output
            )
            candidate_reference = captured_reference
            candidate_history = captured_history
            candidate_binding: AuthoringSourceBindingReceipt | None = captured_binding
            candidate_universe = OrderedDict(captured_universe)
            candidate_imported = dict(entry.imported_outputs)
            if new_claims:
                composite = CompositeAuthoringSourceBindingReceipt(captured_binding, staged_sources)
                candidate_binding = composite
                batch: list[AdmittedSourceInput] = []
                additions: list[GeneratedAuthoringVideoSource] = []
                asset_ids: list[str] = []
                for claim in new_claims:
                    asset_id, source = assigned[claim.output_handle]
                    batch.append(
                        AdmittedSourceInput(
                            source_id=asset_id,
                            kind=MediaKind.VIDEO,
                            fingerprint=canonical_fingerprint(
                                {
                                    "schema": GENERATED_AUTHORING_SOURCE_SCHEMA,
                                    "production_workspace_id": claim.workspace_id,
                                    "segment_id": claim.segment_id,
                                    "output_handle": claim.output_handle,
                                }
                            ),
                            duration_milliseconds=source.duration_milliseconds,
                        )
                    )
                    candidate_universe[asset_id] = batch[-1]
                    additions.append(source)
                    asset_ids.append(asset_id)
                    candidate_imported[(claim.workspace_handle, claim.output_handle)] = (
                        _ImportedOutput(asset_id, claim.segment_id, claim, source)
                    )
                public_assets = tuple(
                    source.public_asset(asset_id)
                    for source, asset_id in zip(additions, asset_ids, strict=True)
                )
                candidate_reference, candidate_history, candidate_prepared = self._catalogued(
                    captured_reference,
                    captured_history,
                    captured_prepared,
                    composite,
                    tuple(batch),
                    public_assets,
                    source_timeline_revision=captured_timeline.revision,
                )
            else:
                candidate_prepared = captured_prepared

            if candidate_binding is None:
                # IMPORTANT: a source-free T2V workspace has no base receipt until its first
                # generated import. Reaching this guard means no generated receipt was created.
                raise AuthoringWorkbenchError(500, "internal_invariant")

            if new_claims:
                candidate_entry = _AuthoringEntry(
                    seed=entry.seed,
                    universe=candidate_universe,
                    not_admissible=captured_not_admissible,
                    reference=candidate_reference,
                    timeline=captured_timeline,
                    clip_counter=entry.clip_counter,
                    touched_at=entry.touched_at,
                    source_binding=candidate_binding,
                    timeline_history=(
                        candidate_history
                        if isinstance(candidate_history, TimelineHistoryState)
                        else entry.timeline_history
                    ),
                    timeline_history_v2=(
                        candidate_history
                        if isinstance(candidate_history, TimelineHistoryStateV2)
                        else None
                    ),
                    initialized_sources=candidate_prepared,
                    initialization_fingerprint=entry.initialization_fingerprint,
                    lineage_token=entry.lineage_token,
                    imported_outputs=candidate_imported,
                    # IMPORTANT: an import swaps this entry; dropping the Production owner makes
                    # the next ensure reject the live editor and strands existing user edits.
                    production_owner=entry.production_owner,
                    project_created=entry.project_created,
                    # A transition's video stays claimed by this editor across the swap.
                    life=entry.life,
                    transition_outputs=dict(entry.transition_outputs),
                    refused_sources=dict(entry.refused_sources),
                )
            else:
                # CRITICAL: an already-imported request is a no-op on workspace authority. Keep
                # object identity or in-flight derivative claims become stale despite an unchanged
                # public snapshot and the media bin loses its thumbnail during idempotent import.
                candidate_entry = entry
            candidate_projection = self._projection(
                request.authoring_workspace_handle, candidate_entry
            )
            prior_reference_fingerprint = canonical_projection(captured_reference).fingerprint
            next_reference_fingerprint = canonical_projection(candidate_reference).fingerprint
            timeline_fingerprint = captured_timeline.content_fingerprint()
            rows = tuple(
                ProductionAuthoringImportRow(
                    segment_id=claim.segment_id,
                    output_handle=claim.output_handle,
                    asset_id=assigned[claim.output_handle][0],
                    source_kind="video",
                    disposition=(
                        "already_imported"
                        if claim.output_handle in existing_by_output
                        else "created"
                    ),
                )
                for claim in claims
            )
            if isinstance(request, ProductionAuthoringImportRequestV2):
                if not isinstance(captured_history, TimelineHistoryStateV2) or not isinstance(
                    candidate_history, TimelineHistoryStateV2
                ):
                    raise AuthoringWorkbenchError(409, "unsupported_profile")
                receipt_v2 = ProductionAuthoringImportReceiptV2(
                    request_id=request.request_id,
                    disposition="created" if new_claims else "already_imported",
                    production_workspace_id=claims[0].workspace_id,
                    production_workspace_revision=claims[0].workspace_revision,
                    production_workspace_fingerprint=claims[0].workspace_fingerprint,
                    authoring_workspace_handle=request.authoring_workspace_handle,
                    authoring_registry_fingerprint=entry.seed.registry_fingerprint,
                    prior_reference_revision=captured_reference.revision,
                    next_reference_revision=candidate_reference.revision,
                    prior_reference_fingerprint=prior_reference_fingerprint,
                    next_reference_fingerprint=next_reference_fingerprint,
                    prior_timeline_revision=captured_timeline.revision,
                    next_timeline_revision=captured_timeline.revision,
                    prior_timeline_content_fingerprint=timeline_fingerprint,
                    next_timeline_content_fingerprint=timeline_fingerprint,
                    authoring_schema=NLE_AUTHORING_SCHEMA,
                    profile_id=NLE_AUTHORING_PROFILE_ID,
                    prior_nle_workspace_revision=captured_history.authoring.workspace_revision,
                    next_nle_workspace_revision=candidate_history.authoring.workspace_revision,
                    prior_nle_workspace_fingerprint=captured_history.authoring.workspace_fingerprint,
                    next_nle_workspace_fingerprint=candidate_history.authoring.workspace_fingerprint,
                    prior_nle_timeline_revision=captured_history.authoring.timeline_revision,
                    next_nle_timeline_revision=candidate_history.authoring.timeline_revision,
                    prior_nle_timeline_fingerprint=captured_history.authoring.timeline_fingerprint,
                    next_nle_timeline_fingerprint=candidate_history.authoring.timeline_fingerprint,
                    prior_nle_authoring_fingerprint=captured_history.authoring.authoring_fingerprint,
                    next_nle_authoring_fingerprint=candidate_history.authoring.authoring_fingerprint,
                    rows=rows,
                    authority_versions=(
                        PRODUCTION_AUTHORING_IMPORT_REQUEST_SCHEMA_V2,
                        PRODUCTION_AUTHORING_IMPORT_RECEIPT_SCHEMA_V2,
                        "h3.context.segment_artifact_receipt.v1",
                        GENERATED_AUTHORING_SOURCE_SCHEMA,
                        NLE_AUTHORING_SCHEMA,
                        NLE_AUTHORING_PROFILE_ID,
                    ),
                )
                history_projection = self._history_projection(
                    request.authoring_workspace_handle, candidate_history
                )
                response: (
                    ProductionAuthoringImportResponse | ProductionAuthoringImportResponseV2
                ) = ProductionAuthoringImportResponseV2(
                    receipt_v2, candidate_projection, history_projection
                )
            else:
                if not isinstance(captured_history, TimelineHistoryState) or not isinstance(
                    candidate_history, TimelineHistoryState
                ):
                    raise AuthoringWorkbenchError(409, "unsupported_profile")
                prior_nle = captured_history.snapshot
                next_nle = candidate_history.snapshot
                receipt = ProductionAuthoringImportReceipt(
                    request_id=request.request_id,
                    disposition="created" if new_claims else "already_imported",
                    production_workspace_id=claims[0].workspace_id,
                    production_workspace_revision=claims[0].workspace_revision,
                    production_workspace_fingerprint=claims[0].workspace_fingerprint,
                    authoring_workspace_handle=request.authoring_workspace_handle,
                    authoring_registry_fingerprint=entry.seed.registry_fingerprint,
                    prior_reference_revision=captured_reference.revision,
                    next_reference_revision=candidate_reference.revision,
                    prior_reference_fingerprint=prior_reference_fingerprint,
                    next_reference_fingerprint=next_reference_fingerprint,
                    prior_timeline_revision=captured_timeline.revision,
                    next_timeline_revision=captured_timeline.revision,
                    prior_timeline_content_fingerprint=timeline_fingerprint,
                    next_timeline_content_fingerprint=timeline_fingerprint,
                    prior_nle_workspace_revision=prior_nle.workspace_revision,
                    next_nle_workspace_revision=next_nle.workspace_revision,
                    prior_nle_workspace_fingerprint=prior_nle.workspace_fingerprint,
                    next_nle_workspace_fingerprint=next_nle.workspace_fingerprint,
                    prior_nle_timeline_revision=prior_nle.timeline_revision,
                    next_nle_timeline_revision=next_nle.timeline_revision,
                    prior_nle_timeline_fingerprint=prior_nle.timeline_fingerprint,
                    next_nle_timeline_fingerprint=next_nle.timeline_fingerprint,
                    prior_nle_public_fingerprint=prior_nle.public_fingerprint,
                    next_nle_public_fingerprint=next_nle.public_fingerprint,
                    rows=rows,
                    authority_versions=(
                        PRODUCTION_AUTHORING_IMPORT_REQUEST_SCHEMA,
                        PRODUCTION_AUTHORING_IMPORT_RECEIPT_SCHEMA,
                        "h3.context.segment_artifact_receipt.v1",
                        GENERATED_AUTHORING_SOURCE_SCHEMA,
                    ),
                )
                response = ProductionAuthoringImportResponse(receipt, candidate_projection)
            self._require_import_deadline(deadline, cancelled)
            if any(not source.current() for source in staged_sources.values()):
                raise AuthoringWorkbenchError(409, "source_stale")

            with self._lock:
                self._prune(self._clock())
                if (
                    not self._unchanged_since_capture(
                        request.authoring_workspace_handle,
                        entry,
                        token,
                        captured_reference,
                        captured_timeline,
                        captured_history,
                        captured_prepared,
                        captured_binding,
                    )
                    or entry.lineage_token is None
                    or any(claim.lineage_token is not entry.lineage_token for claim in claims)
                ):
                    raise AuthoringWorkbenchError(409, "authoring_stale")
                replay = self._import_ledger.get(request.request_id)
                if replay is not None:
                    if replay.request_digest != request.digest:
                        raise AuthoringWorkbenchError(409, "request_replay_mismatch")
                    return replay.response
                # CRITICAL: check private staged owners before retaining Production authority.
                # Generated borrowers acquire source -> Production; reversing that order here
                # can deadlock. These unpublished sources remain owned by this import attempt.
                if any(not source.owner_retained() for source in staged_sources.values()):
                    raise AuthoringWorkbenchError(409, "source_stale")
                with production_registry.authoring_output_commit_guard(claims) as current_batch:
                    if not current_batch:
                        raise AuthoringWorkbenchError(409, "source_stale")
                    self._require_import_deadline(deadline, cancelled)
                    candidate_entry.importing = None
                    candidate_entry.touched_at = self._clock()
                    candidate_entries = OrderedDict(self._entries)
                    candidate_entries[request.authoring_workspace_handle] = candidate_entry
                    candidate_entries.move_to_end(request.authoring_workspace_handle)
                    candidate_ledger = OrderedDict(self._import_ledger)
                    ledger = _ImportLedgerEntry(
                        request.authoring_workspace_handle,
                        request.digest,
                        response,
                        tuple(
                            (request.production_workspace_handle, row.output_handle)
                            for row in request.entries
                        ),
                    )
                    candidate_ledger[request.request_id] = ledger
                    candidate_ledger.move_to_end(request.request_id)
                    while len(candidate_ledger) > MAX_AUTHORING_IMPORT_LEDGER:
                        candidate_ledger.popitem(last=False)
                    if composite is not None:
                        composite.activate()
                    # CRITICAL: ownership activation is followed only by the prepared state-table
                    # swap. Adding fallible work here can release the still-live base receipt on
                    # rollback or publish a workspace without its replay receipt.
                    self._entries, self._import_ledger = candidate_entries, candidate_ledger
                    committed = True
                    self._notify_editor_recovery(request.authoring_workspace_handle)
            if candidate_prepared is not captured_prepared:
                captured_prepared.discard()
            return response
        except ContractValidationError as exc:
            code = str(exc).split(":", 1)[0]
            # IMPORTANT: the import client reads the status alone. A full reference set must not
            # share 422 with ineligible outputs, or the user is told to fix the wrong thing.
            if code.startswith("capacity_"):
                raise AuthoringWorkbenchError(429, "capacity") from None
            raise AuthoringWorkbenchError(422, "capacity" if "capacity" in code else code) from None
        except AuthoringSourceBindingError as exc:
            if exc.code in {"timed_out", "cancelled"}:
                raise AuthoringWorkbenchError(408, exc.code) from None
            if exc.code == "source_stale":
                raise AuthoringWorkbenchError(409, exc.code) from None
            raise AuthoringWorkbenchError(422, exc.code) from None
        finally:
            if not committed:
                if candidate_prepared is not None and candidate_prepared is not captured_prepared:
                    candidate_prepared.discard()
                if composite is not None:
                    composite.release()
                else:
                    for source in staged_sources.values():
                        source.release()
                with self._lock:
                    if entry is not None and entry.importing is token:
                        entry.importing = None

    def admit_media_preview(self, request: AuthoringPreviewRequest) -> AuthoringMediaPreviewClaim:
        """Atomically bind one closed request to the current exact clip and private source."""

        if type(request) is not AuthoringPreviewRequest:
            raise AuthoringWorkbenchError(400, "preview_request_invalid")
        now = self._clock()
        with self._lock:
            self._prune(now)
            entry = self._entry(request.workspace_handle)
            fingerprint = entry.timeline.content_fingerprint()
            if (
                entry.reference.revision != request.reference_revision
                or entry.timeline.revision != request.timeline_revision
                or fingerprint != request.timeline_content_fingerprint
            ):
                raise AuthoringWorkbenchError(409, "preview_stale")
            clip = next(
                (item for item in entry.timeline.clips if item.clip_id == request.clip_id),
                None,
            )
            if clip is None:
                raise AuthoringWorkbenchError(404, "preview_clip_unknown")
            if clip.kind is not MediaKind.VIDEO or entry.reference.entry(clip.asset_id) is None:
                raise AuthoringWorkbenchError(422, "preview_source_unsupported")
            fps = entry.timeline.profile.video_fps
            if clip.frames > MAX_AUTHORING_PREVIEW_CLIP_FRAMES or clip.frames * 1000 > 30_000 * fps:
                raise AuthoringWorkbenchError(422, "preview_source_too_long")
            binding = entry.source_binding
            if binding is None:
                raise AuthoringWorkbenchError(422, "preview_source_unsupported")
            try:
                source = claim_transferred_authoring_source(binding, clip.asset_id)
            except AuthoringSourceBindingError as exc:
                if exc.code in {"source_stale", "receipt_released"}:
                    raise AuthoringWorkbenchError(409, "preview_stale") from None
                if exc.code in {"source_unsupported", "invalid_receipt"}:
                    raise AuthoringWorkbenchError(422, "preview_source_unsupported") from None
                raise AuthoringWorkbenchError(404, "preview_authority_mismatch") from None
            entry.touched_at = now
            self._entries.move_to_end(request.workspace_handle)
            return AuthoringMediaPreviewClaim(
                request=request,
                source_id=clip.asset_id,
                source_start_frame=clip.source_start_frame,
                frames=clip.frames,
                video_fps=fps,
                _entry=entry,
                _clip=clip,
                _source_binding=binding,
                _source=source,
            )

    def media_preview_is_current(self, claim: AuthoringMediaPreviewClaim) -> bool:
        """Late CAS across workspace, revisions, clip relation, receipt and file identity."""

        if type(claim) is not AuthoringMediaPreviewClaim:
            return False
        with self._lock:
            entry = self._entries.get(claim.request.workspace_handle)
            if (
                entry is not claim._entry
                or entry.source_binding is not claim._source_binding
                or entry.reference.revision != claim.request.reference_revision
                or entry.timeline.revision != claim.request.timeline_revision
                or entry.timeline.content_fingerprint()
                != claim.request.timeline_content_fingerprint
                or not any(item is claim._clip for item in entry.timeline.clips)
            ):
                return False
            try:
                return (
                    claim_transferred_authoring_source(claim._source_binding, claim.source_id)
                    is claim._source
                )
            except AuthoringSourceBindingError:
                return False

    def dispatch(
        self,
        action: dict[str, object],
        *,
        production_registry: ProductionWorkspaceRegistry | None = None,
    ) -> AuthoringDispatchResult:
        request_id = str(action["request_id"])
        name = str(action["action"])
        payload: dict[str, object] = _expect_dict(action["payload"])
        if name == "ensure_authoring_from_production":
            _validate_action(action)
            if production_registry is None:
                from .composition_root import PRODUCTION_WORKSPACE, get

                production_registry = get(PRODUCTION_WORKSPACE)
            fingerprint = _request_fingerprint(name, payload)
            with self._lock:
                self._prune(self._clock())
                replay = self._ledger.get(request_id)
                if replay is not None and replay.request_fingerprint != fingerprint:
                    raise AuthoringWorkbenchError(422, "request_replay_mismatch")
                # A replay re-resolves instead of returning the ledger entry: the Production
                # owner's anchor, not this ledger, deduplicates targets, so a replay may answer a
                # different current status but can never create a second editor.
                result = self.ensure_from_production(
                    production_registry,
                    workspace_handle=str(payload["production_workspace_handle"]),
                    workspace_id=str(payload["production_workspace_id"]),
                    preferred_authoring_handle=(
                        None
                        if payload["preferred_authoring_handle"] is None
                        else str(payload["preferred_authoring_handle"])
                    ),
                )
                if replay is None:
                    if result.body is None:
                        raise AuthoringWorkbenchError(500, "internal_invariant")
                    self._ledger[request_id] = _LedgerEntry(
                        str(result.body["workspace_handle"]),
                        result.status,
                        None,
                        fingerprint,
                    )
                    while len(self._ledger) > self._max_ledger_entries:
                        self._ledger.popitem(last=False)
                return result
        if name == "initialize_timeline_history":
            _validate_action(action)
            return self._initialize_history(request_id, payload)
        if name == "apply_timeline_transaction" and payload.get("request_id") != request_id:
            raise AuthoringWorkbenchError(422, "timeline_request_mismatch")
        now = self._clock()
        request_fingerprint = _request_fingerprint(name, payload)
        with self._lock:
            self._prune(now)
            replay = self._ledger.get(request_id)
            if replay is not None:
                if replay.request_fingerprint != request_fingerprint:
                    raise AuthoringWorkbenchError(422, "request_replay_mismatch")
                # CRITICAL: release/expiry clears timeline history before the workspace becomes a
                # tombstone. Never let the outer request ledger resurrect an old receipt or
                # projection; only the bodiless terminal release acknowledgement stays replayable.
                if replay.workspace_handle in self._tombstones and name != "release_workspace":
                    raise AuthoringWorkbenchError(410, "workspace_gone")
                # CRITICAL: timeline receipts and cursor material belong only to the bounded core
                # history ledger. The outer ledger reserves the request ID but must delegate every
                # replay so core eviction cannot be bypassed by an older cached response.
                if name != "apply_timeline_transaction":
                    return AuthoringDispatchResult(replay.status, replay.body)
            before = self._editor_recovery_stamp(str(payload.get("workspace_handle", "")))
            status, body, handle = self._dispatch_locked(name, payload, now)
            if status < 300 and before != self._editor_recovery_stamp(handle):
                self._notify_editor_recovery(handle)
            # A timeline rejection has no core idempotency receipt and carries the then-current
            # accepted projection. Caching it here would replay stale state after another request
            # advances the workspace, so only accepted timeline mutations enter the outer ledger.
            should_record = name == "create_authoring_workspace" or (
                name in _MUTATIONS and not (name == "apply_timeline_transaction" and status != 200)
            )
            if should_record:
                # Timeline bodies can contain snapshots, inverses and cursors. Retaining another
                # copy here would outlive the core's 128-entry / 8 MiB eviction boundary.
                ledger_body = None if name == "apply_timeline_transaction" else body
                self._ledger[request_id] = _LedgerEntry(
                    handle, status, ledger_body, request_fingerprint
                )
                self._ledger.move_to_end(request_id)
                while len(self._ledger) > self._max_ledger_entries:
                    self._ledger.popitem(last=False)
            return AuthoringDispatchResult(status, body)

    def _initialize_history(
        self,
        request_id: str,
        payload: dict[str, object],
    ) -> AuthoringDispatchResult:
        handle = str(payload["workspace_handle"])
        fingerprint = _request_fingerprint("initialize_timeline_history", payload)
        with self._lock:
            self._prune(self._clock())
            replay = self._ledger.get(request_id)
            if replay is not None and replay.request_fingerprint != fingerprint:
                raise AuthoringWorkbenchError(422, "request_replay_mismatch")
            entry = self._entry(handle)
            if entry.timeline_history_v2 is not None:
                if entry.initialization_fingerprint != fingerprint:
                    raise AuthoringWorkbenchError(409, "timeline_history_already_bound")
                # CRITICAL: an init retry returns the current history, never its old seed snapshot.
                # Caching the first response here can roll the browser back after accepted edits.
                return AuthoringDispatchResult(
                    200, self._history_projection(handle, entry.timeline_history_v2)
                )
            if entry.timeline_history is not None:
                raise AuthoringWorkbenchError(409, "timeline_history_profile_mismatch")
            if entry.initializing is not None:
                raise AuthoringWorkbenchError(409, "timeline_initialization_busy")
            if (
                payload["expected_reference_revision"] != entry.reference.revision
                or payload["expected_timeline_revision"] != entry.timeline.revision
            ):
                raise AuthoringWorkbenchError(409, "initialization_revision_conflict")
            projection = self._projection(handle, entry)
            source_binding = entry.source_binding
            generation = source_binding.generation if source_binding else 0
            token = object()
            entry.initializing = token
        candidate: PreparedAuthoringHistory | None = None
        try:
            # CRITICAL: probing/copying/fonts run outside the registry lock. A release or reference
            # edit must remain executable during preparation and win the final compare-and-bind.
            candidate = self._history_preparer(projection, source_binding)
            with self._lock:
                self._prune(self._clock())
                current = self._entry(handle)
                if (
                    current is not entry
                    or current.initializing is not token
                    or current.source_binding is not source_binding
                    or current.timeline_history is not None
                    or current.timeline_history_v2 is not None
                    or payload["expected_reference_revision"] != current.reference.revision
                    or payload["expected_timeline_revision"] != current.timeline.revision
                    or generation != candidate.generation
                    or candidate.authoring_state is None
                    or candidate.authoring_state.workspace_handle != handle
                    or candidate.authoring_state.workspace_revision != current.reference.revision
                    or candidate.authoring_state.timeline_revision != current.timeline.revision
                    or (source_binding is not None and source_binding.released)
                    or not candidate.current()
                ):
                    raise AuthoringWorkbenchError(409, "initialization_currentness_conflict")
                # Construct the validated history and response before the one atomic state bind.
                history = TimelineHistoryStateV2.initialize(candidate.authoring_state)
                body = self._history_projection(handle, history)
                current.timeline_history_v2 = history
                self._notify_editor_recovery(handle)
                current.initialized_sources = candidate
                current.initialization_fingerprint = fingerprint
                current.initializing = None
                current.touched_at = self._clock()
                self._entries.move_to_end(handle)
                self._ledger[request_id] = _LedgerEntry(handle, 200, None, fingerprint)
                self._ledger.move_to_end(request_id)
                while len(self._ledger) > self._max_ledger_entries:
                    self._ledger.popitem(last=False)
                candidate = None
                return AuthoringDispatchResult(200, body)
        except (AuthoringSourceBindingError, ContractValidationError) as exc:
            raise AuthoringWorkbenchError(
                422, getattr(exc, "code", "initialization_unavailable")
            ) from None
        finally:
            if candidate is not None:
                candidate.discard()
            with self._lock:
                if entry.initializing is token:
                    entry.initializing = None

    def reference_conversion_inputs(
        self, workspace_handle: str
    ) -> tuple[dict[str, object], AuthoringSourceBindingReceipt]:
        """The projection and the exact binding a conversion job works on, read under the lock.

        CRITICAL: this only reads. The job converts outside the registry lock and attaches each
        copy to a source of this binding, so an initialization that follows finds the copies and
        still wins its compare-and-bind against a release or a reference edit.
        """

        with self._lock:
            self._prune(self._clock())
            entry = self._entry(workspace_handle)
            binding = entry.source_binding
            if binding is None or binding.released:
                raise AuthoringWorkbenchError(409, "source_not_bound")
            return self._projection(workspace_handle, entry), binding

    def refuse_reference_source(
        self,
        workspace_handle: str,
        receipt: AuthoringSourceBindingReceipt,
        source_id: str,
        code: str,
    ) -> bool:
        """Take a reference the conversion job can never use out of the set and list it.

        `False` changes nothing, and the job fails as it did before: the editor moved on (another
        binding, a release, an initialization or a history), the source left the set, or a clip
        already uses it.
        """

        with self._lock:
            self._prune(self._clock())
            entry = self._entries.get(workspace_handle)
            # CRITICAL: only before the first history. A history owns its clips and its asset
            # manifest; a source removed behind it would leave both naming a file that is gone.
            if (
                entry is None
                or entry.source_binding is not receipt
                or receipt.released
                or entry.initializing is not None
                or entry.timeline_history is not None
                or entry.timeline_history_v2 is not None
                or entry.reference.entry(source_id) is None
            ):
                return False
            if any(clip.asset_id == source_id for clip in entry.timeline.clips):
                return False
            try:
                # A video's included soundtrack returns to the standalone pool. It always fits:
                # the total audio ceiling of this editor equals the standalone one.
                reference, _receipt = apply_reference_command(
                    entry.reference, RemoveSource(entry.reference.revision, source_id)
                )
            except ContractValidationError:
                return False
            # IMPORTANT: not the `remove_source` action. That one also drops the row from a saved
            # project's document, and a file the editor cannot use today stays part of the project.
            entry.reference = reference
            published = _publishable_code(code)
            entry.not_admissible[source_id] = published
            entry.refused_sources[source_id] = published
            self._notify_editor_recovery(workspace_handle)
            return True

    def admit_media_derivative(
        self,
        request: CreateLeaseRequest,
        *,
        generator: AuthoringDerivativeGenerator | None,
        media_adapter: QualifiedAVMediaAdapter | None,
    ) -> AuthoringDerivativeClaim:
        """Mint a derivative consumer claim without disclosing the private registry or source."""
        from ..core.authoring_media import NLE_AUTHORING_ASSET_LEASE_REQUEST_SCHEMA
        from .authoring_derivative_source import AuthoringDerivativeClaim

        with self._lock:
            self._prune(self._clock())
            entry = self._entry(request.workspace_handle)
            history = self._history(entry)
            sources = entry.initialized_sources
            if sources is None:
                raise AuthoringWorkbenchError(422, "render_sources_unavailable")
            authoring_state = None
            if request.request_schema == NLE_AUTHORING_ASSET_LEASE_REQUEST_SCHEMA:
                if not isinstance(history, TimelineHistoryStateV2):
                    raise AuthoringWorkbenchError(409, "authoring_profile_mismatch")
                authoring_state = history.authoring
                snapshot = None
            else:
                snapshot = self._render_snapshot(history)
                if snapshot is None:
                    raise AuthoringWorkbenchError(409, "render_snapshot_unavailable")
            binding = entry.source_binding

        def current() -> bool:
            with self._lock:
                self._prune(self._clock())
                active = self._entries.get(request.workspace_handle)
                if active is None or active is not entry:
                    return False
                active_history = self._history(active)
                common = (
                    active.initialized_sources is sources
                    and active.source_binding is binding
                    and active.reference.revision == sources.source_reference_revision
                    and active.timeline.revision == sources.source_timeline_revision
                )
                if not common:
                    return False
                if authoring_state is not None:
                    return (
                        isinstance(active_history, TimelineHistoryStateV2)
                        and active_history.authoring.authoring_fingerprint
                        == authoring_state.authoring_fingerprint
                    )
                active_snapshot = self._render_snapshot(active_history)
                return (
                    snapshot is not None
                    and active_snapshot is not None
                    and active_snapshot.public_fingerprint == snapshot.public_fingerprint
                )

        # Source hashing/generation belongs outside the workspace lock. The claim repeats this
        # identity check after each I/O boundary, so a released or superseded authoring state
        # cannot return media.
        return AuthoringDerivativeClaim(
            request,
            snapshot,
            sources,
            binding,
            current,
            generator,
            media_adapter,
            authoring_state=authoring_state,
        )

    def prepare_render_plan(self, handle: str) -> BoundAuthoringRenderPlan:
        """Internal handoff; no browser route or renderer execution is introduced."""
        with self._lock:
            self._prune(self._clock())
            entry = self._entry(handle)
            history = self._history(entry)
            source_history = entry.initialized_sources
            if source_history is None:
                raise AuthoringWorkbenchError(422, "render_sources_unavailable")
            snapshot = self._render_snapshot(history)
            if snapshot is None:
                raise AuthoringWorkbenchError(409, "render_snapshot_unavailable")

        def current() -> bool:
            with self._lock:
                self._prune(self._clock())
                active = self._entries.get(handle)
                if active is None or active is not entry:
                    return False
                active_history = self._history(active)
                active_snapshot = self._render_snapshot(active_history)
                return (
                    active.initialized_sources is source_history
                    and active.reference.revision == source_history.source_reference_revision
                    and active.timeline.revision == source_history.source_timeline_revision
                    and active_snapshot is not None
                    and active_snapshot.public_fingerprint == snapshot.public_fingerprint
                )

        return prepare_bound_render_plan(source_history, snapshot, current)

    def _dispatch_locked(
        self, name: str, payload: dict[str, object], now: float
    ) -> tuple[int, dict[str, object] | None, str]:
        if name == "create_authoring_workspace":
            if len(self._entries) >= self._max_entries:
                raise AuthoringWorkbenchError(429, "workspace_capacity")
            try:
                context_handle = str(payload["context_workspace_handle"])
                if self._seed_claim is None:
                    workspace_claim = self._workspace_claim(context_handle)
                else:
                    workspace_claim = SidebarAuthoringWorkspaceClaim(
                        seed=self._seed_claim(context_handle), source_binding=None
                    )
            except KeyError:
                raise AuthoringWorkbenchError(404, "context_unavailable") from None
            source_binding = workspace_claim.source_binding
            try:
                seed = workspace_claim.seed
                universe, not_admissible, reference = _seed_reference_state(seed)
                timeline = create_timeline(
                    build_h3_timeline_profile(build_temporal_profile()),
                    build_h3_timeline_limits(),
                    reference_view(reference),
                )
                handle = "authoring-" + secrets.token_hex(16)
                entry = _AuthoringEntry(
                    seed=seed,
                    universe=universe,
                    not_admissible=not_admissible,
                    reference=reference,
                    timeline=timeline,
                    clip_counter=0,
                    touched_at=now,
                    source_binding=source_binding,
                    timeline_history=None,
                    lineage_token=seed.lineage_token,
                    refused_sources={
                        source_id: code
                        for source_id, code in not_admissible.items()
                        if code in CONVERSION_LISTED_SOURCE_CODES
                    },
                )
                projection = self._projection(handle, entry)
            except Exception:
                if source_binding is not None:
                    source_binding.release()
                raise
            self._entries[handle] = entry
            return 201, projection, handle
        handle = str(payload["workspace_handle"])
        if name == "release_workspace":
            if self._editor_recovery_protected is not None and self._editor_recovery_protected(
                handle
            ):
                raise AuthoringWorkbenchError(409, "dirty_recovery_protected")
            entry_or_none = self._entries.pop(handle, None)
            if entry_or_none is None and handle not in self._tombstones:
                raise AuthoringWorkbenchError(404, "workspace_unavailable")
            if entry_or_none is not None:
                entry_or_none.life.end()
            if entry_or_none is not None and entry_or_none.source_binding is not None:
                entry_or_none.source_binding.release()
            if entry_or_none is not None and entry_or_none.timeline_history is not None:
                entry_or_none.timeline_history = release_timeline_history(
                    entry_or_none.timeline_history
                )
            if entry_or_none is not None and entry_or_none.timeline_history_v2 is not None:
                entry_or_none.timeline_history_v2 = release_timeline_history_v2(
                    entry_or_none.timeline_history_v2
                )
            if entry_or_none is not None and entry_or_none.initialized_sources is not None:
                entry_or_none.initialized_sources.discard()
            self._record_tombstone(handle, _Tombstone("released", now))
            return 204, None, handle
        entry = self._entry(handle)
        entry.touched_at = now
        self._entries.move_to_end(handle)
        if name == "read_projection":
            return 200, self._projection(handle, entry), handle
        if name == "read_timeline_history":
            history = self._history(entry)
            return 200, self._history_projection(handle, history), handle
        if name == "read_snap":
            playhead = payload["playhead_frame"]
            exclude = payload["exclude_clip_id"]
            frame = min(int(str(payload["frame"])), entry.timeline.profile.max_extent_frames)
            candidates = snap_candidates(
                entry.timeline,
                frame=frame,
                playhead_frame=None if playhead is None else int(str(playhead)),
                exclude_clip_id=None if exclude is None else str(exclude),
            )
            return (
                200,
                {
                    "schema": AUTHORING_SNAP_SCHEMA,
                    "workspace_handle": handle,
                    "timeline_revision": entry.timeline.revision,
                    "candidates": [item.to_wire() for item in candidates],
                },
                handle,
            )
        if name == "apply_timeline_transaction":
            history = self._history(entry)
            try:
                if isinstance(history, TimelineHistoryStateV2):
                    updated_v2, receipt_v2 = apply_timeline_transaction_v2(history, payload)
                    _require_title_edit_coverage(history, updated_v2, payload)
                    entry.timeline_history_v2 = updated_v2
                    if entry.initialized_sources is not None:
                        entry.initialized_sources.authoring_state = updated_v2.authoring
                        entry.initialized_sources.snapshot = materialize_render_snapshot(
                            updated_v2.authoring
                        )
                    return 200, receipt_v2.to_wire(), handle
                updated_v1, receipt_v1 = apply_timeline_transaction(history, payload)
                _require_title_edit_coverage(history, updated_v1, payload)
                entry.timeline_history = updated_v1
                return 200, receipt_v1.to_wire(), handle
            except (ContractValidationError, AuthoringFontError) as exc:
                code = (
                    exc.code if isinstance(exc, AuthoringFontError) else str(exc).split(":", 1)[0]
                )
                return 409, self._history_projection(handle, history, rejection=code), handle
        try:
            if name == "set_availability":
                self._apply_availability(entry, payload)
            elif name in _REFERENCE_ACTIONS:
                self._apply_reference(entry, name, payload)
            else:
                self._apply_timeline(entry, name, payload)
        except ContractValidationError as exc:
            code = str(exc).split(":", 1)[0]
            return 409, self._projection(handle, entry, rejection=code), handle
        return 200, self._projection(handle, entry), handle

    def _apply_availability(self, entry: _AuthoringEntry, payload: dict[str, object]) -> None:
        facts_raw = _expect_list(payload["facts"])
        fact_set = AvailabilityFactSet(
            producer=AUTHORING_AVAILABILITY_PRODUCER,
            producer_revision=int(str(payload["producer_revision"])),
            fingerprint=str(payload["fingerprint"]),
            facts=tuple(
                AvailabilityFact(
                    video_id=str(item["video_id"]),
                    availability=SoundtrackAvailability(str(item["availability"])),
                )
                for item in map(_expect_dict, facts_raw)
            ),
        )
        entry.reference, _receipt = apply_availability_facts(entry.reference, fact_set)

    def _apply_reference(
        self, entry: _AuthoringEntry, name: str, payload: dict[str, object]
    ) -> None:
        expected = int(str(payload["expected_reference_revision"]))
        state = entry.reference
        if name == "add_source":
            source_id = str(payload["source_id"])
            source = entry.universe.get(source_id)
            if source is None:
                raise AuthoringWorkbenchError(422, "unknown_source")
            if source_id in entry.refused_sources:
                raise AuthoringWorkbenchError(422, entry.refused_sources[source_id])
            if (
                entry.project_created
                and entry.source_binding is None
                and any(row.asset_id == source_id for row in entry.seed.sources)
            ):
                # CRITICAL: a retained project seed names original media but owns no Context
                # receipt. Re-admitting that media would bypass the exact-source guard.
                raise AuthoringWorkbenchError(422, "source_not_bound")
            state, _receipt = apply_reference_command(state, AddSource(expected, source))
            entry.not_admissible.pop(source_id, None)
        elif name == "remove_source":
            state, _receipt = apply_reference_command(
                state, RemoveSource(expected, str(payload["source_id"]))
            )
        elif name == "reorder_source":
            state, _receipt = apply_reference_command(
                state,
                ReorderSource(expected, str(payload["source_id"]), int(str(payload["new_index"]))),
            )
        elif name == "include_soundtrack":
            state, _receipt = apply_reference_command(
                state,
                IncludeSoundtrack(expected, str(payload["video_id"]), str(payload["audio_id"])),
            )
        else:
            state, _receipt = apply_reference_command(
                state, ExcludeSoundtrack(expected, str(payload["video_id"]))
            )
        if entry.document_reference_json is not None:
            from ..core.project_document import project_bytes

            # IMPORTANT: missing rows retain intent but are not admitted sources. Preserve them
            # while updating only the explicitly committed Reference command in the file data.
            portable = json.loads(entry.document_reference_json)
            rows = portable["sources"]
            key = str(payload.get("source_id", payload.get("video_id", "")))
            if name == "remove_source":
                portable["sources"] = [row for row in rows if row["source_id"] != key]
                portable["soundtracks"] = [
                    row
                    for row in portable["soundtracks"]
                    if row["video_id"] != key and row["soundtrack_source_id"] != key
                ]
            elif name == "add_source" and not any(row["source_id"] == key for row in rows):
                source = entry.universe[key]
                rows.append(
                    {
                        "source_id": key,
                        "kind": source.kind.value,
                        "duration_milliseconds": source.duration_milliseconds,
                    }
                )
            elif name == "reorder_source":
                row = next(row for row in rows if row["source_id"] == key)
                same_kind = [
                    index for index, value in enumerate(rows) if value["kind"] == row["kind"]
                ]
                ordered = [rows[index] for index in same_kind]
                ordered.remove(row)
                ordered.insert(int(str(payload["new_index"])), row)
                for index, value in zip(same_kind, ordered, strict=True):
                    rows[index] = value
            elif name in {"include_soundtrack", "exclude_soundtrack"}:
                relation = state.relation_for(key)
                portable["soundtracks"] = [
                    row for row in portable["soundtracks"] if row["video_id"] != key
                ]
                if relation is not None:
                    portable["soundtracks"].append(relation.to_wire())
            entry.document_reference_json = project_bytes(portable).decode()
        entry.reference = state

    def _apply_timeline(
        self, entry: _AuthoringEntry, name: str, payload: dict[str, object]
    ) -> None:
        expected = int(str(payload["expected_timeline_revision"]))
        view = reference_view(entry.reference)
        state: TimelineState = entry.timeline
        if name == "add_clip":
            entry.clip_counter += 1
            command: object = AddClip(
                expected_revision=expected,
                clip_id=f"clip-{entry.clip_counter}",
                asset_id=str(payload["asset_id"]),
                lane=int(str(payload["lane"])),
                start_frame=int(str(payload["start_frame"])),
                frames=int(str(payload["frames"])),
                source_start_frame=int(str(payload["source_start_frame"])),
            )
        elif name == "remove_clip":
            command = RemoveClip(expected_revision=expected, clip_id=str(payload["clip_id"]))
        elif name == "move_clip":
            command = MoveClip(
                expected_revision=expected,
                clip_id=str(payload["clip_id"]),
                delta_frames=int(str(payload["delta_frames"])),
                delta_lanes=int(str(payload["delta_lanes"])),
            )
        elif name == "move_group":
            clip_ids_raw = _expect_list(payload["clip_ids"])
            command = MoveGroup(
                expected_revision=expected,
                clip_ids=tuple(str(item) for item in clip_ids_raw),
                delta_frames=int(str(payload["delta_frames"])),
            )
        elif name == "trim_clip":
            command = TrimClip(
                expected_revision=expected,
                clip_id=str(payload["clip_id"]),
                edge=TrimEdge(str(payload["edge"])),
                delta_frames=int(str(payload["delta_frames"])),
            )
        elif name == "split_clip":
            entry.clip_counter += 1
            command = SplitClip(
                expected_revision=expected,
                clip_id=str(payload["clip_id"]),
                at_offset_frames=int(str(payload["at_offset_frames"])),
                new_clip_id=f"clip-{entry.clip_counter}",
            )
        elif name == "merge_clips":
            command = MergeClips(
                expected_revision=expected,
                first_clip_id=str(payload["first_clip_id"]),
                second_clip_id=str(payload["second_clip_id"]),
            )
        elif name == "link_clips":
            command = LinkClips(
                expected_revision=expected,
                video_clip_id=str(payload["video_clip_id"]),
                audio_clip_id=str(payload["audio_clip_id"]),
            )
        elif name == "unlink_clips":
            command = UnlinkClips(
                expected_revision=expected, video_clip_id=str(payload["video_clip_id"])
            )
        elif name == "set_envelope":
            points_raw = _expect_list(payload["points"])
            command = SetEnvelope(
                expected_revision=expected,
                clip_id=str(payload["clip_id"]),
                points=tuple(
                    EnvelopePoint(
                        offset_frames=int(str(item["offset_frames"])),
                        strength_per_mille=int(str(item["strength_per_mille"])),
                    )
                    for item in map(_expect_dict, points_raw)
                ),
            )
        else:
            clip_ids_raw = _expect_list(payload["clip_ids"])
            command = SelectClips(
                expected_revision=expected,
                clip_ids=tuple(str(item) for item in clip_ids_raw),
            )
        entry.timeline, _receipt = apply_timeline_command(state, command, view)  # type: ignore[arg-type]


def build_registry() -> AuthoringWorkspaceRegistry:
    """Construct this adapter's process registry. Called only by the composition root."""

    return AuthoringWorkspaceRegistry()


_registry = component(AUTHORING_WORKSPACE, AuthoringWorkspaceRegistry)


def dispatch_authoring_action(action: dict[str, object]) -> AuthoringDispatchResult:
    return _registry().dispatch(action)


def bind_authoring_timeline_history_snapshot(snapshot: PublicCompositionSnapshot) -> None:
    """Bind backend-accepted composition truth into the process-local authoring registry."""

    _registry().bind_timeline_history_snapshot(snapshot)


def admit_authoring_media_preview(
    request: AuthoringPreviewRequest,
) -> AuthoringMediaPreviewClaim:
    return _registry().admit_media_preview(request)


def authoring_media_preview_is_current(claim: AuthoringMediaPreviewClaim) -> bool:
    return _registry().media_preview_is_current(claim)


def admit_authoring_media_derivative(
    request: CreateLeaseRequest,
    *,
    generator: AuthoringDerivativeGenerator | None,
    media_adapter: QualifiedAVMediaAdapter | None,
) -> AuthoringDerivativeClaim:
    """One additive application-service boundary for the private derivative route."""
    return _registry().admit_media_derivative(
        request, generator=generator, media_adapter=media_adapter
    )


_ROUTE_POLICY = RoutePolicy(
    path=AUTHORING_ACTION_ROUTE,
    owner=AUTHORING_ACTION_SCHEMA,
    owner_attribute=_ROUTE_OWNER_ATTRIBUTE,
    max_bytes=MAX_AUTHORING_ACTION_BYTES,
    refusals=(AuthoringWorkbenchError,),
)


#: The body of a typed refusal: one schema id and one code of the closed vocabulary below.
REFUSAL_SCHEMA = "h3.context.authoring_workbench.refusal.v1"
#: The one code every value outside the vocabulary becomes.
REFUSAL_FALLBACK_CODE = "refusal_unclassified"

# CRITICAL: the vocabulary below is the only set of codes this route publishes, in a refusal body,
# in its log line and as a source's "not admissible" reason. Several sites build a code from an
# exception (`str(exc).split(":", 1)[0]`, `getattr(exc, "code", ...)`, a forwarded `.code`); a
# contract-validation message can begin with a path or a user-supplied fragment, so a code that is
# not a member must never reach a response or a log. `classify_refusal` is the single gate. A new
# `AuthoringWorkbenchError` literal is added to a part here, and the completeness tests that read
# this module and its producers by `ast` fail until it is.
#: Literal codes of this module's own refusals, plus the two it maps (`production_gone`,
#: `authoring_gone`) and the default of a failed initialization.
_ROUTE_REFUSAL_CODES: frozenset[str] = frozenset(
    {
        "associated_editor_gone",
        "associated_editor_mismatch",
        "authoring_gone",
        "authoring_profile_mismatch",
        "authoring_stale",
        "cancelled",
        "capacity",
        "context_unavailable",
        "dirty_recovery_protected",
        "initialization_currentness_conflict",
        "initialization_revision_conflict",
        "initialization_unavailable",
        "internal_invariant",
        "lineage_mismatch",
        "preview_authority_mismatch",
        "preview_clip_unknown",
        "preview_request_invalid",
        "preview_source_too_long",
        "preview_source_unsupported",
        "preview_stale",
        "production_gone",
        "production_owner_mismatch",
        "render_snapshot_unavailable",
        "render_sources_unavailable",
        "request_invalid",
        "request_replay_mismatch",
        "source_not_bound",
        "source_stale",
        "timed_out",
        "timeline_history_already_bound",
        "timeline_history_profile_mismatch",
        "timeline_history_unavailable",
        "timeline_initialization_busy",
        "timeline_request_mismatch",
        "timeline_snapshot_invalid",
        "unknown_source",
        "unsupported_profile",
        "workspace_busy",
        "workspace_capacity",
        "workspace_gone",
        "workspace_unavailable",
    }
)

#: Codes of the Production registry's refusals that can reach this route
#: (`authoring_anchor_for_project` and `claim_authoring_output_batch`).
_PRODUCTION_REFUSAL_CODES: frozenset[str] = frozenset(
    {
        "accepted_authority_mismatch",
        "artifact_not_ready",
        "authoring_seed_unavailable",
        "destination_mismatch",
        "lineage_mismatch",
        "output_unknown",
        "output_unsupported",
        "production_request_invalid",
        "production_stale",
        "workspace_gone",
        "workspace_unavailable",
    }
)

#: Codes of `AuthoringSourceBindingError`, the exact-binding failures.
_SOURCE_BINDING_REFUSAL_CODES: frozenset[str] = frozenset(
    {
        "adapter_unavailable",
        "audio_editing_deferred",
        "cancelled",
        "font_glyph_unsupported",
        "font_manifest_changed",
        "generation_exhausted",
        "generation_mismatch",
        "image_capacity",
        "image_copy_busy",
        "image_runtime_unavailable",
        "initialization_projection_invalid",
        "invalid_receipt",
        "receipt_released",
        "reference_codec_unsupported",
        "reference_colour_unsupported",
        "reference_container_unsupported",
        "reference_conversion_failed",
        "reference_conversion_required",
        "reference_copy_too_large",
        "reference_too_long",
        "registry_mismatch",
        "source_cancelled",
        "source_capture_busy",
        "source_count_exceeded",
        "source_deadline_invalid",
        "source_facts_mismatch",
        "source_id_invalid",
        "source_mismatch",
        "source_not_bound",
        "source_not_found",
        "source_origin_unregistered",
        "source_release_failed",
        "source_replaced",
        "source_stale",
        "source_timeout",
        "source_unavailable",
        "source_unsupported",
        "store_closed",
        "timed_out",
    }
)

#: Codes of `AuthoringVideoFactsError`, which the source binding forwards.
_VIDEO_FACTS_REFUSAL_CODES: frozenset[str] = frozenset(
    {
        "preview_deadline",
        "resource_limit",
        "video_facts_invalid",
        "video_facts_unavailable",
        "video_facts_unsupported",
    }
)

#: Codes of the reference-set commands. They are also the reasons a project source is listed as
#: not admissible, so they stay published as they were.
_REFERENCE_SET_REFUSAL_CODES: frozenset[str] = frozenset(
    {
        "audio_already_bound",
        "availability_producer_conflict",
        "capacity_aggregate",
        "capacity_audio_total",
        "capacity_image",
        "capacity_paired_audio",
        "capacity_standalone_audio",
        "capacity_video",
        "duplicate_fact",
        "duplicate_source",
        "facts_bounds",
        "integer_bounds",
        "invalid_availability",
        "invalid_capacity",
        "invalid_command",
        "invalid_facts",
        "invalid_fingerprint",
        "invalid_identifier",
        "invalid_integer",
        "invalid_intent",
        "invalid_kind",
        "invalid_state",
        "kind_duration",
        "kind_mismatch",
        "legacy_prefix_bounds",
        "missing_duration",
        "relation_incomplete",
        "reorder_bounds",
        "revision_bounds",
        "soundtrack_already_included",
        "stale_availability",
        "stale_revision",
        "timed_duration",
        "unknown_audio",
        "unknown_source",
        "unknown_video",
    }
)

#: Every code a refusal of this route may publish, including the fallback itself.
REFUSAL_CODES: frozenset[str] = frozenset(
    {REFUSAL_FALLBACK_CODE}
    | _ROUTE_REFUSAL_CODES
    | _PRODUCTION_REFUSAL_CODES
    | _SOURCE_BINDING_REFUSAL_CODES
    | _VIDEO_FACTS_REFUSAL_CODES
    | _REFERENCE_SET_REFUSAL_CODES
)


def _publishable_code(code: object) -> str:
    """A member of the vocabulary as it is, anything else the fixed fallback."""

    return code if type(code) is str and code in REFUSAL_CODES else REFUSAL_FALLBACK_CODE


def classify_refusal(status: object, code: object) -> str:
    """The only place a code becomes publishable: a member of the closed set, or the fallback.

    A status that is not an error status (an integer from 400 to 599) is not a refusal this
    route answers, so it classifies to the fallback whatever the code.
    """

    if type(status) is not int or not 400 <= status <= 599:
        return REFUSAL_FALLBACK_CODE
    return _publishable_code(code)


def _refusal_body(_status: int, _reason: str) -> None:
    """The seam's own refusals (403, 413, 415, 400, 500 and a full worker pool) stay bodiless."""

    return None


def _refuse(error: BaseException) -> RouteResult:
    status = getattr(error, "status", 400)
    projection = getattr(error, "projection", None)
    # CRITICAL: a projection rides along only on a 409 conflict, because that is the one refusal the
    # client must reconcile against. Widening this to every status would publish workspace state on
    # refusals that answer with a code only. The code-only body below is not workspace state; it is
    # one member of the closed vocabulary, never built from the exception's own text: answering
    # `error.code` or `str(error)` unclassified puts a path or a user-supplied fragment into a
    # response, because a contract-validation message can begin with one.
    if status == 409 and projection is not None:
        return RouteResult(409, projection)
    answered = status if isinstance(status, int) else 400
    if answered == 409 or not isinstance(error, AuthoringWorkbenchError):
        return RouteResult(answered)
    return RouteResult(
        answered,
        {"schema": REFUSAL_SCHEMA, "code": classify_refusal(answered, error.code)},
        (("Cache-Control", "no-store"),),
    )


def _log_refusal(action: dict[str, object], refusal: AuthoringWorkbenchError) -> None:
    """One content-free line per refusal: a 409 answers a projection or nothing, the rest a code."""

    name = action.get("action")
    # SECURITY: only a name from the closed action set and a code of the closed vocabulary are
    # logged; a request's own text, a path or a file name never is, even when a code was built from
    # an exception message.
    _LOGGER.log(
        logging.INFO if refusal.status == 409 else logging.WARNING,
        "authoring action refused: action=%s code=%s status=%d",
        name if type(name) is str and name in _ACTIONS else "unknown",
        classify_refusal(refusal.status, refusal.code),
        refusal.status,
    )


def _dispatch_body(payload: bytes) -> RouteResult:
    action = decode_authoring_action_json(payload)
    try:
        result = dispatch_authoring_action(action)
    except AuthoringWorkbenchError as refusal:
        _log_refusal(action, refusal)
        raise
    return RouteResult(result.status, result.body)


async def _act(payload: bytes, _context: object) -> RouteResult:
    return await offload_route_handler("authoring", lambda: _dispatch_body(payload))


def ensure_authoring_route_registered() -> bool:
    """Register the strict action route only against modules already owned by the active host."""

    global _ROUTE_REGISTERED
    _ROUTE_REGISTERED = register_owned_route(
        _ROUTE_POLICY,
        __name__,
        _act,
        _refusal_body,
        refusal_mapper=_refuse,
    )
    return _ROUTE_REGISTERED


__all__ = [
    "AUTHORING_ACTION_ROUTE",
    "AUTHORING_ACTION_SCHEMA",
    "AUTHORING_AVAILABILITY_PRODUCER",
    "AUTHORING_PROJECTION_SCHEMA",
    "AUTHORING_SNAP_SCHEMA",
    "AUTHORING_TOMBSTONE_TTL_SECONDS",
    "AUTHORING_WORKSPACE_TTL_SECONDS",
    "AuthoringDispatchResult",
    "AuthoringMediaPreviewClaim",
    "AuthoringWorkbenchError",
    "AuthoringWorkspaceRegistry",
    "MAX_AUTHORING_ACTION_ARRAY",
    "MAX_AUTHORING_ACTION_BYTES",
    "MAX_AUTHORING_ACTION_DEPTH",
    "MAX_AUTHORING_ACTION_NODES",
    "MAX_AUTHORING_REQUEST_LEDGER",
    "MAX_AUTHORING_TOMBSTONES",
    "MAX_AUTHORING_PREVIEW_CLIP_FRAMES",
    "MAX_AUTHORING_WORKSPACES",
    "REFUSAL_CODES",
    "REFUSAL_FALLBACK_CODE",
    "REFUSAL_SCHEMA",
    "admit_authoring_media_preview",
    "authoring_media_preview_is_current",
    "bind_authoring_timeline_history_snapshot",
    "classify_refusal",
    "decode_authoring_action_json",
    "dispatch_authoring_action",
    "ensure_authoring_route_registered",
]
