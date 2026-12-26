"""Bounded process-local application service for M26 managed serial generation."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
import secrets
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager, nullcontext
from dataclasses import dataclass, field, replace
from typing import NoReturn, Protocol, TypedDict, cast

from comfyui_h3_context.core.canonical import (
    binary64_token,
    canonical_bytes,
    canonical_fingerprint,
    fingerprint_context_report,
)
from comfyui_h3_context.core.context_reporting import ContextReport
from comfyui_h3_context.core.contracts import (
    AssetRole,
    MediaKind,
    ProfileIdentity,
    PromptProfile,
    TaskMode,
)
from comfyui_h3_context.core.managed_sequence import (
    ELIGIBLE_SEGMENT_EXECUTION_CONTINUATION_SCHEMA,
    MAX_COORDINATOR_RESPONSE_BYTES,
    MAX_PREPARED_CONTEXT_RESPONSE_BYTES,
    CanvasParametersV1,
    EligibleSegmentExecutionV1,
    GenerationAccelerationV1,
    ManagedModeQualificationV1,
    ManagedProducerQualification,
    ManagedQualification,
    ManagedSequenceAuthorizationV1,
    ManagedSequenceCurrentProjectionV1,
    ManagedSequenceError,
    ManagedSequenceSegmentAuthorizationV1,
    ManagedSequenceStateV1,
    ManagedSequenceV1,
    SequenceSlotStateV1,
    authorize_managed_sequence,
    bind_prepared_child,
    cancel_managed_sequence,
    check_managed_sequence_canvas_authority,
    coordinator_ledger_rows,
    detach_managed_sequence_client,
    expire_managed_sequence_lease,
    fail_bound_sequence_child,
    fail_prepared_sequence_child,
    is_producer_qualification,
    mark_managed_sequence_invocation_unknown,
    mark_managed_sequence_unknown_ownership,
    mode_groups,
    prepare_sequence_child,
    read_managed_sequence_projection,
    record_managed_sequence_artifact,
    record_managed_sequence_canvas_rollback,
    record_managed_sequence_canvas_write,
    record_managed_sequence_reuse,
    record_managed_sequence_running,
    record_managed_sequence_submission,
    record_managed_sequence_terminal,
    resume_managed_sequence,
    retry_managed_sequence_segment,
    settle_cancelled_given_up_child,
    settleable_unknown_slot,
    settles_given_up_child,
    start_managed_sequence,
)
from comfyui_h3_context.core.production_accumulation import ProductionWorkbenchError
from comfyui_h3_context.core.production_import import (
    DegradedJoinRecordV1,
    ProductionAutomaticPlanAuthorityV2,
    ProductionImportError,
    SegmentContextMaterializationClaim,
    SegmentContextMaterializationReceiptV1,
    derive_degraded_join_record,
)
from comfyui_h3_context.core.production_storyboard import (
    MAX_PROMPT_LENGTH,
    ProposalBlockerCodeV1,
    SegmentationProposalV3,
    fingerprint_prompt_text,
)
from comfyui_h3_context.core.reference_segment_execution import (
    executed_segment,
    runs_on_the_card,
)
from comfyui_h3_context.core.reference_still import ReferenceStillError
from comfyui_h3_context.core.registry import ReferenceAsset, build_reference_registry
from comfyui_h3_context.core.segment_workspace import SegmentDuration, derive_segment_manifests
from comfyui_h3_context.core.sequence_continuation import (
    CONTEXT_CANVAS_AUDIO_CHANNELS,
    CONTEXT_CANVAS_HEIGHT,
    CONTEXT_CANVAS_WIDTH,
    CONTINUATION_ROUTE,
    DEGRADED_JOIN_REASONS,
    HANDLE_PATTERN,
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    MAX_TAIL_ENTRY_BYTES,
    PIN_FRAMES,
    PIN_GUIDE_ROLE,
    SequenceContinuationError,
    lattice_generation_frames,
    tail_entry_bytes,
)
from comfyui_h3_context.core.sequence_execution import SequenceExecutionError

from .comfyui_input_geometry import (
    GeometryPreflightError,
    InputGeometryReceipt,
    InputVideoIdentityReceipt,
    claim_input_geometry_source,
    claim_input_video_source,
)
from .comfyui_route_seam import (
    OriginRule,
    RoutePolicy,
    RouteResult,
    already_owned,
    host_web_and_routes,
    register_owned_route,
    route_method_available,
)
from .composition_root import (
    MANAGED_MODE_QUALIFICATION,
    MANAGED_SEQUENCE,
    component,
)
from .production_context_materializer import (
    _VISUAL_LOWERING_SETS,
    CanonicalProductionMaterializationSnapshot,
    ProductionCanonicalLoweringV1,
    ProductionCanonicalLoweringV2,
    claim_canonical_production_materialization,
)
from .reference_still_operation import build_host_reference_still_store
from .sequence_continuation_registry import SequenceContinuationRegistry, SlotHandles
from .sequence_media_bindings import (
    SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
    RetainedSequenceMediaBindings,
    SequenceMediaBindingError,
    SequenceMediaBindingSetV1,
    SequenceMediaBindingSetV2,
)
from .sequence_media_observation import (
    SEQUENCE_OBSERVATION_SCHEMAS,
    SEQUENCE_PREPARED_GRAPH_OBSERVATION_SCHEMA,
    SEQUENCE_VISUAL_PREPARED_GRAPH_OBSERVATION_SCHEMA,
    SequenceMediaSourceIdentityV1,
    SequenceMediaSourceIdentityV2,
    decode_sequence_observation_identities,
    validate_sequence_media_observation,
    validate_sequence_visual_observation,
)

MANAGED_SEQUENCE_ACTION_SCHEMA = "h3.context.managed_sequence_action.v1"
MANAGED_PREPARED_CONTEXT_ACTION_SCHEMA = "h3.context.managed_prepared_context_action.v1"
MANAGED_SEQUENCE_ACTION_ROUTE = "/h3-context/v1/managed-sequences"
MANAGED_SEQUENCE_PROJECTION_ROUTE = "/h3-context/v1/managed-sequences/{parent_sequence_id}"
MANAGED_SEQUENCE_RESULT_SCHEMA = "h3.context.managed_sequence_result.v1"
MANAGED_SEQUENCE_RESULT_V2_SCHEMA = "h3.context.managed_sequence_result.v2"
_SEQUENCE_MEDIA_FAILURE_CODES = frozenset({"sequence_media_changed", "sequence_media_unavailable"})
MANAGED_SEQUENCE_READ_RESULT_SCHEMA = "h3.context.managed_sequence_read_result.v1"
MANAGED_SEGMENT_MATERIALIZATION_CLAIM_SCHEMA = "h3.context.managed_segment_materialization_claim.v1"
MANAGED_SEGMENT_MATERIALIZATION_CLAIM_V2_SCHEMA = (
    "h3.context.managed_segment_materialization_claim.v2"
)
MANAGED_PREPARED_CONTEXT_SCHEMA = "h3.context.managed_prepared_context.v1"
MANAGED_PREPARED_CONTEXT_V2_SCHEMA = "h3.context.managed_prepared_context.v2"
MANAGED_PREPARED_CONTEXT_V3_SCHEMA = "h3.context.managed_prepared_context.v3"
MANAGED_CHILD_BINDING_CLAIM_SCHEMA = "h3.context.managed_child_binding_claim.v1"
MANAGED_SEQUENCE_CHILD_AUTHORITY_SCHEMA = "h3.context.managed_sequence_child_authority.v1"
MANAGED_CHILD_BINDING_REQUEST_SCHEMA = "h3.context.managed_child_binding_request.v1"
MANAGED_CHILD_CORRELATION_SCHEMA = "h3.context.managed_child_correlation.v1"
MANAGED_PREPARED_GRAPH_OBSERVATION_SCHEMA = "h3.context.prepared_graph_observation.v4"
MANAGED_INPUT_GEOMETRY_IDENTITY_SCHEMA = "h3.context.input_geometry.receipt.v2"
MANAGED_SEQUENCE_START_RESOURCE_REQUEST_SCHEMA = (
    "h3.context.managed_sequence_start_resource_request.v1"
)
MANAGED_SEQUENCE_START_RESOURCE_CLAIM_SCHEMA = "h3.context.managed_sequence_start_resource_claim.v1"

MAX_MANAGED_SEQUENCE_MUTATION_ROWS = 115
MAX_MANAGED_SEQUENCE_ACTION_BYTES = 32_768
MAX_MANAGED_SEQUENCE_ACTION_DEPTH = 5
MAX_MANAGED_SEQUENCE_ACTION_NODES = 256
MAX_MANAGED_SEQUENCE_ACTION_ARRAY = 32
MAX_MANAGED_SEQUENCE_OWNED_LINK_IDS = 40
MAX_MANAGED_PREPARED_CONTEXT_BYTES = 96 * 1024

_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z")
_WORKSPACE_HANDLE = re.compile(r"pw_[A-Za-z0-9_-]{32,96}\Z")
_CONTEXT_HANDLE = re.compile(r"ws_[A-Za-z0-9_-]{32,96}\Z")
_RUN_HANDLE = re.compile(r"mc_[A-Za-z0-9_-]{32,96}\Z")
_FINGERPRINT = re.compile(r"sha256:[0-9a-f]{64}\Z")
_GEOMETRY_RECEIPT_HANDLE = re.compile(r"igr_[A-Za-z0-9_-]{32,96}\Z")
_MANAGED_GRAPH_ROUTES = frozenset({"new", "replace", "existing"})
_MANAGED_ROUTE_OWNER_ATTRIBUTE = "__h3_context_managed_sequence_v1__"
_ROUTE_REGISTERED = False


class ManagedSequenceServiceError(ValueError):
    """Closed content-free application-service refusal."""

    def __init__(self, code: str, status: int = 409, reason: str | None = None) -> None:
        self.code = code
        self.status = status
        # A closed sub-reason for the few codes that have one (``continuation_tail_unavailable``:
        # ``tail_expired`` or ``tail_missing``). The body a client sees stays the code alone.
        self.reason = reason
        super().__init__(code)


def _identifier(value: object, field_name: str) -> str:
    if type(value) is not str or _IDENTIFIER.fullmatch(value) is None:
        raise ManagedSequenceServiceError(f"invalid_{field_name}", 400)
    return value


def _fingerprint(value: object, field_name: str) -> str:
    if type(value) is not str or _FINGERPRINT.fullmatch(value) is None:
        raise ManagedSequenceServiceError(f"invalid_{field_name}", 400)
    return value


def _revision(value: object) -> int:
    if type(value) is not int or not 0 <= value <= 1_000_000:
        raise ManagedSequenceServiceError("invalid_parent_revision", 400)
    return value


def _request_id(value: object) -> str:
    return _identifier(value, "request_id")


def _closed_value(value: object, fields: set[str], field_name: str) -> dict[str, object]:
    if type(value) is not dict or set(value) != fields:
        raise ManagedSequenceServiceError(f"invalid_{field_name}", 400)
    return value


@dataclass(frozen=True, slots=True)
class ManagedChildCorrelationV1:
    pending_correlation_id: str
    execution_node_id: str
    schema: str = MANAGED_CHILD_CORRELATION_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_CHILD_CORRELATION_SCHEMA:
            raise ManagedSequenceServiceError("child_correlation_schema", 400)
        pending = _identifier(
            self.pending_correlation_id,
            "child_pending_correlation_id",
        )
        if not pending.startswith("managed.pending."):
            raise ManagedSequenceServiceError("child_pending_correlation_id", 400)
        _identifier(self.execution_node_id, "child_correlation_execution_node_id")

    @classmethod
    def from_wire(cls, value: object) -> ManagedChildCorrelationV1:
        wire = _closed_value(
            value,
            {"schema", "pending_correlation_id", "execution_node_id"},
            "child_correlation",
        )
        return cls(
            schema=wire["schema"],  # type: ignore[arg-type]
            pending_correlation_id=wire["pending_correlation_id"],  # type: ignore[arg-type]
            execution_node_id=wire["execution_node_id"],  # type: ignore[arg-type]
        )

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "pending_correlation_id": self.pending_correlation_id,
            "execution_node_id": self.execution_node_id,
        }


@dataclass(frozen=True, slots=True)
class ManagedInputGeometryIdentityV1:
    receipt_handle: str
    source_fingerprint: str
    schema: str = MANAGED_INPUT_GEOMETRY_IDENTITY_SCHEMA

    def __post_init__(self) -> None:
        if (
            self.schema != MANAGED_INPUT_GEOMETRY_IDENTITY_SCHEMA
            or type(self.receipt_handle) is not str
            or _GEOMETRY_RECEIPT_HANDLE.fullmatch(self.receipt_handle) is None
        ):
            raise ManagedSequenceServiceError("invalid_child_source_identity", 400)
        _fingerprint(self.source_fingerprint, "child_source_fingerprint")

    @classmethod
    def from_wire(cls, value: object) -> ManagedInputGeometryIdentityV1:
        wire = _closed_value(
            value,
            {"schema", "receipt_handle", "source_fingerprint"},
            "child_source_identity",
        )
        return cls(
            schema=wire["schema"],  # type: ignore[arg-type]
            receipt_handle=wire["receipt_handle"],  # type: ignore[arg-type]
            source_fingerprint=wire["source_fingerprint"],  # type: ignore[arg-type]
        )

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "receipt_handle": self.receipt_handle,
            "source_fingerprint": self.source_fingerprint,
        }


@dataclass(frozen=True, slots=True)
class ManagedPreparedGraphObservationV1:
    route: str
    graph_fingerprint: str
    compiled_prompt_fingerprint: str
    owned_projection_fingerprint: str
    owned_node_ids: tuple[str, ...]
    owned_link_ids: tuple[str, ...]
    model_fingerprint: str
    runtime_fingerprint: str
    fingerprint_domain: str
    expected_frames: int
    source_identity: ManagedInputGeometryIdentityV1 | None
    timeout_ms: int
    native_anchor_node_id: str
    source_identities: tuple[SequenceMediaSourceIdentityV1 | SequenceMediaSourceIdentityV2, ...] = (
        field(default=(), kw_only=True)
    )
    media_binding_fingerprint: str | None = field(default=None, kw_only=True)
    schema: str = MANAGED_PREPARED_GRAPH_OBSERVATION_SCHEMA

    def __post_init__(self) -> None:
        if self.schema not in {
            MANAGED_PREPARED_GRAPH_OBSERVATION_SCHEMA,
            *SEQUENCE_OBSERVATION_SCHEMAS,
        }:
            raise ManagedSequenceServiceError("prepared_graph_observation_schema", 400)
        if self.schema in SEQUENCE_OBSERVATION_SCHEMAS:
            if self.source_identity is not None:
                raise ManagedSequenceServiceError("invalid_child_source_identity", 400)
            decode_sequence_observation_identities(
                self.schema, [row.to_wire() for row in self.source_identities]
            )
            if self.media_binding_fingerprint is not None:
                _fingerprint(self.media_binding_fingerprint, "media_binding_fingerprint")
            if bool(self.source_identities) != (self.media_binding_fingerprint is not None):
                raise ManagedSequenceServiceError("invalid_child_source_identity", 400)
        elif self.source_identities or self.media_binding_fingerprint is not None:
            raise ManagedSequenceServiceError("invalid_child_source_identity", 400)
        if self.route not in _MANAGED_GRAPH_ROUTES:
            raise ManagedSequenceServiceError("prepared_graph_observation_route", 422)
        for value, field_name in (
            (self.graph_fingerprint, "child_graph_fingerprint"),
            (self.compiled_prompt_fingerprint, "child_compiled_prompt_fingerprint"),
            (self.owned_projection_fingerprint, "child_owned_projection_fingerprint"),
            (self.model_fingerprint, "child_model_fingerprint"),
            (self.runtime_fingerprint, "child_runtime_fingerprint"),
        ):
            _fingerprint(value, field_name)
        if (
            type(self.owned_node_ids) is not tuple
            or not 1 <= len(self.owned_node_ids) <= MAX_MANAGED_SEQUENCE_ACTION_ARRAY
            or type(self.owned_link_ids) is not tuple
            or len(self.owned_link_ids) > MAX_MANAGED_SEQUENCE_OWNED_LINK_IDS
        ):
            raise ManagedSequenceServiceError("invalid_child_owned_graph_identity", 400)
        for value in self.owned_node_ids:
            _identifier(value, "child_owned_node_id")
        for value in self.owned_link_ids:
            _identifier(value, "child_owned_link_id")
        if self.fingerprint_domain != "output_producing_graph":
            raise ManagedSequenceServiceError("child_fingerprint_domain", 400)
        if type(self.expected_frames) is not int or not 1 <= self.expected_frames <= 512:
            raise ManagedSequenceServiceError("child_expected_frames", 400)
        if type(self.timeout_ms) is not int or not 1 <= self.timeout_ms <= 86_400_000:
            raise ManagedSequenceServiceError("child_timeout_ms", 400)
        if (
            self.source_identity is not None
            and type(self.source_identity) is not ManagedInputGeometryIdentityV1
        ):
            raise ManagedSequenceServiceError("invalid_child_source_identity", 400)
        _identifier(self.native_anchor_node_id, "child_native_anchor_node_id")

    @classmethod
    def from_wire(cls, value: object) -> ManagedPreparedGraphObservationV1:
        is_sequence = type(value) is dict and value.get("schema") in SEQUENCE_OBSERVATION_SCHEMAS
        wire = _closed_value(
            value,
            {
                "schema",
                "route",
                "graph_fingerprint",
                "compiled_prompt_fingerprint",
                "owned_projection_fingerprint",
                "owned_node_ids",
                "owned_link_ids",
                "model_fingerprint",
                "runtime_fingerprint",
                "fingerprint_domain",
                "expected_frames",
                *(
                    {"source_identities", "media_binding_fingerprint"}
                    if is_sequence
                    else {"source_identity"}
                ),
                "timeout_ms",
                "native_anchor_node_id",
            },
            "prepared_graph_observation",
        )
        node_ids = wire["owned_node_ids"]
        link_ids = wire["owned_link_ids"]
        if type(node_ids) is not list or type(link_ids) is not list:
            raise ManagedSequenceServiceError("invalid_child_owned_graph_identity", 400)
        source = None if is_sequence else wire["source_identity"]
        return cls(
            schema=wire["schema"],  # type: ignore[arg-type]
            route=wire["route"],  # type: ignore[arg-type]
            graph_fingerprint=wire["graph_fingerprint"],  # type: ignore[arg-type]
            compiled_prompt_fingerprint=wire["compiled_prompt_fingerprint"],  # type: ignore[arg-type]
            owned_projection_fingerprint=wire["owned_projection_fingerprint"],  # type: ignore[arg-type]
            owned_node_ids=tuple(node_ids),
            owned_link_ids=tuple(link_ids),
            model_fingerprint=wire["model_fingerprint"],  # type: ignore[arg-type]
            runtime_fingerprint=wire["runtime_fingerprint"],  # type: ignore[arg-type]
            fingerprint_domain=wire["fingerprint_domain"],  # type: ignore[arg-type]
            expected_frames=wire["expected_frames"],  # type: ignore[arg-type]
            source_identity=(
                None if source is None else ManagedInputGeometryIdentityV1.from_wire(source)
            ),
            timeout_ms=wire["timeout_ms"],  # type: ignore[arg-type]
            native_anchor_node_id=wire["native_anchor_node_id"],  # type: ignore[arg-type]
            source_identities=decode_sequence_observation_identities(
                wire["schema"], wire["source_identities"]
            )
            if is_sequence
            else (),
            media_binding_fingerprint=cast(str, wire["media_binding_fingerprint"])
            if is_sequence
            else None,
        )

    def to_wire(self) -> dict[str, object]:
        wire = {
            "schema": self.schema,
            "route": self.route,
            "graph_fingerprint": self.graph_fingerprint,
            "compiled_prompt_fingerprint": self.compiled_prompt_fingerprint,
            "owned_projection_fingerprint": self.owned_projection_fingerprint,
            "owned_node_ids": list(self.owned_node_ids),
            "owned_link_ids": list(self.owned_link_ids),
            "model_fingerprint": self.model_fingerprint,
            "runtime_fingerprint": self.runtime_fingerprint,
            "fingerprint_domain": self.fingerprint_domain,
            "expected_frames": self.expected_frames,
            "source_identity": (
                None if self.source_identity is None else self.source_identity.to_wire()
            ),
            "timeout_ms": self.timeout_ms,
            "native_anchor_node_id": self.native_anchor_node_id,
        }
        if self.schema in SEQUENCE_OBSERVATION_SCHEMAS:
            wire.pop("source_identity")
            wire.update(
                source_identities=[row.to_wire() for row in self.source_identities],
                media_binding_fingerprint=self.media_binding_fingerprint,
            )
        return wire


@dataclass(frozen=True, slots=True)
class AuthorizeManagedSequenceRequestV1:
    request_id: str
    workspace_handle: str
    expected_workspace_revision: int
    expected_workspace_fingerprint: str
    expected_plan_fingerprint: str
    generation_plan_fingerprint: str
    compiler_fingerprint: str
    host_capability_fingerprint: str
    generation_acceleration: GenerationAccelerationV1
    explicit_intent: str
    schema: str = MANAGED_SEQUENCE_ACTION_SCHEMA
    asset_choice_fingerprint: str | None = field(default=None, kw_only=True)
    canvas_parameters: CanvasParametersV1 | None = field(default=None, kw_only=True)

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_ACTION_SCHEMA:
            raise ManagedSequenceServiceError("authorization_request_schema", 400)
        if type(self.generation_acceleration) is not GenerationAccelerationV1:
            raise ManagedSequenceServiceError("generation_acceleration", 422)
        if self.asset_choice_fingerprint is not None:
            _fingerprint(self.asset_choice_fingerprint, "asset_choice_fingerprint")
        if (
            self.canvas_parameters is not None
            and type(self.canvas_parameters) is not CanvasParametersV1
        ):
            raise ManagedSequenceServiceError("canvas_parameters", 422)
        _request_id(self.request_id)
        if (
            type(self.workspace_handle) is not str
            or _WORKSPACE_HANDLE.fullmatch(self.workspace_handle) is None
        ):
            raise ManagedSequenceServiceError("invalid_workspace_handle", 400)
        _revision(self.expected_workspace_revision)
        for value, name in (
            (self.expected_workspace_fingerprint, "workspace_fingerprint"),
            (self.expected_plan_fingerprint, "plan_fingerprint"),
            (self.generation_plan_fingerprint, "generation_plan_fingerprint"),
            (self.compiler_fingerprint, "compiler_fingerprint"),
            (self.host_capability_fingerprint, "host_capability_fingerprint"),
        ):
            _fingerprint(value, name)
        if self.explicit_intent != "generate_approved_sequence":
            raise ManagedSequenceServiceError("explicit_intent", 422)

    def to_wire(self) -> dict[str, object]:
        wire: dict[str, object] = {
            "schema": self.schema,
            "request_id": self.request_id,
            "workspace_handle": self.workspace_handle,
            "expected_workspace_revision": self.expected_workspace_revision,
            "expected_workspace_fingerprint": self.expected_workspace_fingerprint,
            "expected_plan_fingerprint": self.expected_plan_fingerprint,
            "generation_plan_fingerprint": self.generation_plan_fingerprint,
            "compiler_fingerprint": self.compiler_fingerprint,
            "host_capability_fingerprint": self.host_capability_fingerprint,
            "generation_acceleration": self.generation_acceleration.to_wire(),
            "explicit_intent": self.explicit_intent,
        }
        if self.asset_choice_fingerprint is not None:
            wire["asset_choice_fingerprint"] = self.asset_choice_fingerprint
        if self.canvas_parameters is not None:
            wire["canvas_parameters"] = self.canvas_parameters.to_wire()
        return wire


@dataclass(frozen=True, slots=True)
class OpeningVideoSourceV1:
    """The video segment 1 continues: a volatile locator and the identity the server issued for it.

    Neither is ever stored in a plan, an authorization or a record; a plan holds the content
    fingerprint alone.
    """

    locator: str = field(repr=False)
    source_identity: InputVideoIdentityReceipt

    def __post_init__(self) -> None:
        if type(self.locator) is not str or not 1 <= len(self.locator) <= 512:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        if type(self.source_identity) is not InputVideoIdentityReceipt:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)

    @classmethod
    def from_wire(cls, value: object) -> OpeningVideoSourceV1:
        if type(value) is not dict or set(value) != {"locator", "source_identity"}:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        try:
            identity = InputVideoIdentityReceipt.from_wire(value["source_identity"])
        except GeometryPreflightError as exc:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422) from exc
        return cls(cast(str, value["locator"]), identity)

    def to_wire(self) -> dict[str, object]:
        return {"locator": self.locator, "source_identity": self.source_identity.to_wire()}

    @property
    def locator_digest(self) -> str:
        # CRITICAL: canonical text normalizes Unicode. The raw spelling is what reaches the file
        # system, so a request digest must pin it or another path could replay a Start.
        return "sha256:" + hashlib.sha256(self.locator.encode("utf-8", "surrogatepass")).hexdigest()


@dataclass(frozen=True, slots=True)
class StartManagedSequenceRequestV1:
    request_id: str
    parent_sequence_id: str
    expected_revision: int
    authorization_fingerprint: str
    schema: str = MANAGED_SEQUENCE_ACTION_SCHEMA
    media_bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None = field(
        default=None, repr=False
    )
    #: The video segment 1 continues, sent again at Start so the server can claim it.
    opening_source: OpeningVideoSourceV1 | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_ACTION_SCHEMA:
            raise ManagedSequenceServiceError("start_request_schema", 400)
        if (
            self.opening_source is not None
            and type(self.opening_source) is not OpeningVideoSourceV1
        ):
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        _request_id(self.request_id)
        _identifier(self.parent_sequence_id, "parent_sequence_id")
        _revision(self.expected_revision)
        _fingerprint(self.authorization_fingerprint, "authorization_fingerprint")
        if self.media_bindings is not None and type(self.media_bindings) not in (
            SequenceMediaBindingSetV1,
            SequenceMediaBindingSetV2,
        ):
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)

    def to_wire(self) -> dict[str, object]:
        wire = {
            "schema": self.schema,
            "request_id": self.request_id,
            "parent_sequence_id": self.parent_sequence_id,
            "expected_revision": self.expected_revision,
            "authorization_fingerprint": self.authorization_fingerprint,
        }
        if self.media_bindings is not None:
            wire["media_bindings"] = self.media_bindings.to_wire()
        if self.opening_source is not None:
            wire["opening_source"] = self.opening_source.to_wire()
        return wire


@dataclass(frozen=True, slots=True)
class PrepareManagedSequenceChildRequestV1:
    request_id: str
    parent_sequence_id: str
    expected_revision: int
    authorization_fingerprint: str
    segment_id: str
    predecessor_terminal_fingerprint: str | None
    schema: str = MANAGED_SEQUENCE_ACTION_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_ACTION_SCHEMA:
            raise ManagedSequenceServiceError("prepare_request_schema", 400)
        _request_id(self.request_id)
        _identifier(self.parent_sequence_id, "parent_sequence_id")
        _revision(self.expected_revision)
        _fingerprint(self.authorization_fingerprint, "authorization_fingerprint")
        _identifier(self.segment_id, "segment_id")
        if self.predecessor_terminal_fingerprint is not None:
            _fingerprint(
                self.predecessor_terminal_fingerprint,
                "predecessor_terminal_fingerprint",
            )

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "request_id": self.request_id,
            "parent_sequence_id": self.parent_sequence_id,
            "expected_revision": self.expected_revision,
            "authorization_fingerprint": self.authorization_fingerprint,
            "segment_id": self.segment_id,
            "predecessor_terminal_fingerprint": self.predecessor_terminal_fingerprint,
        }


@dataclass(frozen=True, slots=True)
class ReadManagedPreparedContextRequestV1:
    request_id: str
    parent_sequence_id: str
    expected_revision: int
    authorization_fingerprint: str
    segment_id: str
    eligible_execution_fingerprint: str
    materialization_receipt_fingerprint: str
    context_workspace_handle: str
    schema: str = MANAGED_PREPARED_CONTEXT_ACTION_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_PREPARED_CONTEXT_ACTION_SCHEMA:
            raise ManagedSequenceServiceError("prepared_context_request_schema", 400)
        _request_id(self.request_id)
        _identifier(self.parent_sequence_id, "parent_sequence_id")
        _revision(self.expected_revision)
        _fingerprint(self.authorization_fingerprint, "authorization_fingerprint")
        _identifier(self.segment_id, "segment_id")
        _fingerprint(self.eligible_execution_fingerprint, "eligible_execution_fingerprint")
        _fingerprint(
            self.materialization_receipt_fingerprint,
            "materialization_receipt_fingerprint",
        )
        if (
            type(self.context_workspace_handle) is not str
            or _CONTEXT_HANDLE.fullmatch(self.context_workspace_handle) is None
        ):
            raise ManagedSequenceServiceError("invalid_context_workspace_handle", 400)

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "request_id": self.request_id,
            "parent_sequence_id": self.parent_sequence_id,
            "expected_revision": self.expected_revision,
            "authorization_fingerprint": self.authorization_fingerprint,
            "segment_id": self.segment_id,
            "eligible_execution_fingerprint": self.eligible_execution_fingerprint,
            "materialization_receipt_fingerprint": (self.materialization_receipt_fingerprint),
            "context_workspace_handle": self.context_workspace_handle,
        }


@dataclass(frozen=True, slots=True)
class BindManagedSequenceChildRequestV1:
    request_id: str
    parent_sequence_id: str
    expected_revision: int
    authorization_fingerprint: str
    segment_id: str
    eligible_execution_fingerprint: str
    materialization_receipt_fingerprint: str
    graph_fingerprint: str
    compiled_prompt_fingerprint: str
    owned_projection_fingerprint: str
    previous_owned_projection_fingerprint: str
    active_workflow_fingerprint: str
    correlation: ManagedChildCorrelationV1
    observation: ManagedPreparedGraphObservationV1
    schema: str = MANAGED_SEQUENCE_ACTION_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_ACTION_SCHEMA:
            raise ManagedSequenceServiceError("bind_request_schema", 400)
        _request_id(self.request_id)
        _identifier(self.parent_sequence_id, "parent_sequence_id")
        _revision(self.expected_revision)
        _identifier(self.segment_id, "segment_id")
        for value, name in (
            (self.authorization_fingerprint, "authorization_fingerprint"),
            (self.eligible_execution_fingerprint, "eligible_execution_fingerprint"),
            (
                self.materialization_receipt_fingerprint,
                "materialization_receipt_fingerprint",
            ),
            (self.graph_fingerprint, "graph_fingerprint"),
            (self.compiled_prompt_fingerprint, "compiled_prompt_fingerprint"),
            (self.owned_projection_fingerprint, "owned_projection_fingerprint"),
            (
                self.previous_owned_projection_fingerprint,
                "previous_owned_projection_fingerprint",
            ),
            (self.active_workflow_fingerprint, "active_workflow_fingerprint"),
        ):
            _fingerprint(value, name)
        if type(self.correlation) is not ManagedChildCorrelationV1:
            raise ManagedSequenceServiceError("bind_child_correlation", 400)
        if type(self.observation) is not ManagedPreparedGraphObservationV1:
            raise ManagedSequenceServiceError("bind_child_observation", 400)
        if (
            self.graph_fingerprint != self.observation.graph_fingerprint
            or self.compiled_prompt_fingerprint != self.observation.compiled_prompt_fingerprint
            or self.owned_projection_fingerprint != self.observation.owned_projection_fingerprint
        ):
            raise ManagedSequenceServiceError("bind_observation_drift", 409)

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "request_id": self.request_id,
            "parent_sequence_id": self.parent_sequence_id,
            "expected_revision": self.expected_revision,
            "authorization_fingerprint": self.authorization_fingerprint,
            "segment_id": self.segment_id,
            "eligible_execution_fingerprint": self.eligible_execution_fingerprint,
            "materialization_receipt_fingerprint": self.materialization_receipt_fingerprint,
            "graph_fingerprint": self.graph_fingerprint,
            "compiled_prompt_fingerprint": self.compiled_prompt_fingerprint,
            "owned_projection_fingerprint": self.owned_projection_fingerprint,
            "previous_owned_projection_fingerprint": (self.previous_owned_projection_fingerprint),
            "active_workflow_fingerprint": self.active_workflow_fingerprint,
            "correlation": self.correlation.to_wire(),
            "observation": self.observation.to_wire(),
        }


@dataclass(frozen=True, slots=True)
class ManagedSequenceMutationAuthorityV1:
    request_id: str
    parent_sequence_id: str
    expected_revision: int
    authorization_fingerprint: str
    schema: str = MANAGED_SEQUENCE_ACTION_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_ACTION_SCHEMA:
            raise ManagedSequenceServiceError("mutation_authority_schema", 400)
        _request_id(self.request_id)
        _identifier(self.parent_sequence_id, "parent_sequence_id")
        _revision(self.expected_revision)
        _fingerprint(self.authorization_fingerprint, "authorization_fingerprint")

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "request_id": self.request_id,
            "parent_sequence_id": self.parent_sequence_id,
            "expected_revision": self.expected_revision,
            "authorization_fingerprint": self.authorization_fingerprint,
        }


def _transition_wire(
    authority: ManagedSequenceMutationAuthorityV1,
    **values: object,
) -> dict[str, object]:
    if type(authority) is not ManagedSequenceMutationAuthorityV1:
        raise ManagedSequenceServiceError("mutation_authority_type", 400)
    return {**authority.to_wire(), **values}


@dataclass(frozen=True, slots=True)
class FailPreparedManagedSequenceChildRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    eligible_execution_fingerprint: str
    failure_fingerprint: str
    failure_code: str | None = field(default=None, kw_only=True)

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        _fingerprint(
            self.eligible_execution_fingerprint,
            "eligible_execution_fingerprint",
        )
        _fingerprint(self.failure_fingerprint, "failure_fingerprint")
        if self.failure_code is not None and (
            type(self.failure_code) is not str
            or self.failure_code not in _SEQUENCE_MEDIA_FAILURE_CODES
        ):
            raise ManagedSequenceServiceError("invalid_prepared_failure_code", 400)

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            eligible_execution_fingerprint=self.eligible_execution_fingerprint,
            failure_fingerprint=self.failure_fingerprint,
            **({"failure_code": self.failure_code} if self.failure_code is not None else {}),
        )


@dataclass(frozen=True, slots=True)
class FailBoundManagedSequenceChildRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    child_run_handle: str
    failure_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        if (
            type(self.child_run_handle) is not str
            or _RUN_HANDLE.fullmatch(self.child_run_handle) is None
        ):
            raise ManagedSequenceServiceError("invalid_child_run_handle", 400)
        _fingerprint(self.failure_fingerprint, "failure_fingerprint")

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            child_run_handle=self.child_run_handle,
            failure_fingerprint=self.failure_fingerprint,
        )


@dataclass(frozen=True, slots=True)
class MarkManagedSequenceInvocationUnknownRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    child_run_handle: str
    timeout_ms: int
    active_workflow_fingerprint: str
    previous_owned_projection_fingerprint: str
    written_owned_projection_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        if (
            type(self.child_run_handle) is not str
            or _RUN_HANDLE.fullmatch(self.child_run_handle) is None
        ):
            raise ManagedSequenceServiceError("invalid_child_run_handle", 400)
        if type(self.timeout_ms) is not int or not 1 <= self.timeout_ms <= 86_400_000:
            raise ManagedSequenceServiceError("invalid_timeout", 400)
        for value, name in (
            (self.active_workflow_fingerprint, "active_workflow_fingerprint"),
            (
                self.previous_owned_projection_fingerprint,
                "previous_owned_projection_fingerprint",
            ),
            (
                self.written_owned_projection_fingerprint,
                "written_owned_projection_fingerprint",
            ),
        ):
            _fingerprint(value, name)

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            child_run_handle=self.child_run_handle,
            timeout_ms=self.timeout_ms,
            active_workflow_fingerprint=self.active_workflow_fingerprint,
            previous_owned_projection_fingerprint=(self.previous_owned_projection_fingerprint),
            written_owned_projection_fingerprint=(self.written_owned_projection_fingerprint),
        )


@dataclass(frozen=True, slots=True)
class RecordManagedSequenceSubmissionRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    child_run_handle: str
    child_state_fingerprint: str
    queue_prompt_id: str
    timeout_ms: int
    active_workflow_fingerprint: str
    previous_owned_projection_fingerprint: str
    written_owned_projection_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        if (
            type(self.child_run_handle) is not str
            or _RUN_HANDLE.fullmatch(self.child_run_handle) is None
        ):
            raise ManagedSequenceServiceError("invalid_child_run_handle", 400)
        _identifier(self.queue_prompt_id, "queue_prompt_id")
        if type(self.timeout_ms) is not int or not 1 <= self.timeout_ms <= 86_400_000:
            raise ManagedSequenceServiceError("invalid_timeout", 400)
        for value, name in (
            (self.child_state_fingerprint, "child_state_fingerprint"),
            (self.active_workflow_fingerprint, "active_workflow_fingerprint"),
            (
                self.previous_owned_projection_fingerprint,
                "previous_owned_projection_fingerprint",
            ),
            (
                self.written_owned_projection_fingerprint,
                "written_owned_projection_fingerprint",
            ),
        ):
            _fingerprint(value, name)

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            child_run_handle=self.child_run_handle,
            child_state_fingerprint=self.child_state_fingerprint,
            queue_prompt_id=self.queue_prompt_id,
            timeout_ms=self.timeout_ms,
            active_workflow_fingerprint=self.active_workflow_fingerprint,
            previous_owned_projection_fingerprint=(self.previous_owned_projection_fingerprint),
            written_owned_projection_fingerprint=(self.written_owned_projection_fingerprint),
        )


@dataclass(frozen=True, slots=True)
class RecordManagedSequenceRunningRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    queue_prompt_id: str
    child_state_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        _identifier(self.queue_prompt_id, "queue_prompt_id")
        _fingerprint(self.child_state_fingerprint, "child_state_fingerprint")

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            queue_prompt_id=self.queue_prompt_id,
            child_state_fingerprint=self.child_state_fingerprint,
        )


@dataclass(frozen=True, slots=True)
class RecordManagedSequenceArtifactRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    queue_prompt_id: str
    artifact_receipt_fingerprint: str
    artifact_bytes: int

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        _identifier(self.queue_prompt_id, "queue_prompt_id")
        _fingerprint(self.artifact_receipt_fingerprint, "artifact_receipt_fingerprint")
        if type(self.artifact_bytes) is not int or not 1 <= self.artifact_bytes <= 2**31:
            raise ManagedSequenceServiceError("invalid_artifact_bytes", 400)

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            queue_prompt_id=self.queue_prompt_id,
            artifact_receipt_fingerprint=self.artifact_receipt_fingerprint,
            artifact_bytes=self.artifact_bytes,
        )


@dataclass(frozen=True, slots=True)
class RecordManagedSequenceTerminalRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    queue_prompt_id: str
    kind: str
    terminal_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        _identifier(self.queue_prompt_id, "queue_prompt_id")
        if self.kind not in {"success", "error", "interrupted"}:
            raise ManagedSequenceServiceError("invalid_terminal_kind", 400)
        _fingerprint(self.terminal_fingerprint, "terminal_fingerprint")

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            queue_prompt_id=self.queue_prompt_id,
            kind=self.kind,
            terminal_fingerprint=self.terminal_fingerprint,
        )


@dataclass(frozen=True, slots=True)
class RecordManagedSequenceReuseRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    artifact_receipt_fingerprint: str
    artifact_bytes: int
    terminal_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        _fingerprint(self.artifact_receipt_fingerprint, "artifact_receipt_fingerprint")
        _fingerprint(self.terminal_fingerprint, "terminal_fingerprint")
        if type(self.artifact_bytes) is not int or not 1 <= self.artifact_bytes <= 2**31:
            raise ManagedSequenceServiceError("invalid_artifact_bytes", 400)

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            artifact_receipt_fingerprint=self.artifact_receipt_fingerprint,
            artifact_bytes=self.artifact_bytes,
            terminal_fingerprint=self.terminal_fingerprint,
        )


@dataclass(frozen=True, slots=True)
class ResumeManagedSequenceRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    active_workflow_fingerprint: str
    owned_projection_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _fingerprint(self.active_workflow_fingerprint, "active_workflow_fingerprint")
        _fingerprint(self.owned_projection_fingerprint, "owned_projection_fingerprint")

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            active_workflow_fingerprint=self.active_workflow_fingerprint,
            owned_projection_fingerprint=self.owned_projection_fingerprint,
        )


@dataclass(frozen=True, slots=True)
class RecordManagedSequenceCanvasRollbackRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    active_workflow_fingerprint: str
    drifted_owned_projection_fingerprint: str
    restored_owned_projection_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        for value, name in (
            (self.active_workflow_fingerprint, "active_workflow_fingerprint"),
            (
                self.drifted_owned_projection_fingerprint,
                "drifted_owned_projection_fingerprint",
            ),
            (
                self.restored_owned_projection_fingerprint,
                "restored_owned_projection_fingerprint",
            ),
        ):
            _fingerprint(value, name)

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            active_workflow_fingerprint=self.active_workflow_fingerprint,
            drifted_owned_projection_fingerprint=(self.drifted_owned_projection_fingerprint),
            restored_owned_projection_fingerprint=(self.restored_owned_projection_fingerprint),
        )


@dataclass(frozen=True, slots=True)
class UnknownManagedSequenceOwnershipRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    queue_prompt_id: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        _identifier(self.queue_prompt_id, "queue_prompt_id")

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            queue_prompt_id=self.queue_prompt_id,
        )


@dataclass(frozen=True, slots=True)
class ManagedSequenceSegmentMutationRequestV1:
    authority: ManagedSequenceMutationAuthorityV1
    segment_id: str
    active_workflow_fingerprint: str
    owned_projection_fingerprint: str

    def __post_init__(self) -> None:
        _transition_wire(self.authority)
        _identifier(self.segment_id, "segment_id")
        _fingerprint(self.active_workflow_fingerprint, "active_workflow_fingerprint")
        _fingerprint(self.owned_projection_fingerprint, "owned_projection_fingerprint")

    def to_wire(self) -> dict[str, object]:
        return _transition_wire(
            self.authority,
            segment_id=self.segment_id,
            active_workflow_fingerprint=self.active_workflow_fingerprint,
            owned_projection_fingerprint=self.owned_projection_fingerprint,
        )


@dataclass(frozen=True, slots=True)
class DecodedManagedSequenceActionV1:
    action: str
    request: object
    qualification_fingerprint: str | None = None


def _json_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON member")
        result[key] = value
    return result


def _reject_json_constant(_: str) -> NoReturn:
    raise ValueError("non-finite JSON number")


def _action_shape(
    value: object,
    *,
    depth: int = 0,
    maximum_depth: int = MAX_MANAGED_SEQUENCE_ACTION_DEPTH,
    binding_start: bool = False,
    binding_owned_graph: bool = False,
    path: tuple[str, ...] = (),
) -> int:
    if depth > maximum_depth:
        raise ValueError("managed sequence JSON depth")
    if type(value) is dict:
        if len(value) > MAX_MANAGED_SEQUENCE_ACTION_NODES:
            raise ValueError("managed sequence object bound")
        return 1 + sum(
            1
            + _action_shape(
                item,
                depth=depth + 1,
                maximum_depth=(
                    MAX_MANAGED_SEQUENCE_ACTION_DEPTH + 2
                    if binding_start and path + (key,) == ("payload", "media_bindings")
                    else maximum_depth
                ),
                binding_start=binding_start,
                binding_owned_graph=binding_owned_graph,
                path=path + (key,),
            )
            for key, item in value.items()
        )
    if type(value) is list:
        # A continued Ref2VA child's complete root ownership can exceed 32 links.
        # Confine its larger ceiling to the bind observation so other arrays keep their cap.
        limit = (
            MAX_MANAGED_SEQUENCE_OWNED_LINK_IDS
            if binding_owned_graph and path == ("payload", "observation", "owned_link_ids")
            else MAX_MANAGED_SEQUENCE_ACTION_ARRAY
        )
        if len(value) > limit:
            raise ValueError("managed sequence array bound")
        return 1 + sum(
            _action_shape(
                item,
                depth=depth + 1,
                maximum_depth=maximum_depth,
                binding_start=binding_start,
                binding_owned_graph=binding_owned_graph,
                path=path,
            )
            for item in value
        )
    if value is None or type(value) in {str, int, bool}:
        return 1
    raise ValueError("managed sequence scalar")


def _closed_action_payload(
    value: object,
    expected: set[str],
) -> dict[str, object]:
    if type(value) is not dict or set(value) != expected:
        raise ManagedSequenceServiceError("invalid_action_envelope", 400)
    return value


_PARENT_ACTION_FIELDS = {
    "parent_sequence_id",
    "expected_revision",
    "authorization_fingerprint",
}


def _require_opening_source(
    entry: _ServiceEntry, source: OpeningVideoSourceV1 | None
) -> OpeningVideoSourceV1 | None:
    """The Start request's opening video, checked against the plan's before any receipt is spent."""

    expected = entry.sequence.authorization.opening_source_fingerprint
    if source is None:
        if expected is not None:
            raise ManagedSequenceServiceError("sequence_media_binding_missing", 422)
        return None
    if expected is None:
        raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
    if source.source_identity.source_fingerprint != expected:
        # Another video than the one the plan was made with.
        raise ManagedSequenceServiceError("sequence_media_changed", 409)
    return source


#: The identity refusals that say the file is no longer the one that was selected.
_OPENING_VIDEO_CHANGED_CODES = frozenset(
    {
        "input_changed",
        "geometry_receipt_mismatch",
        "input_too_large",
        "input_unsafe",
        "media_type_rejected",
    }
)


def _opening_video_refusal(exc: GeometryPreflightError) -> ManagedSequenceServiceError:
    """The two codes a reference source already answers with: unavailable, or changed."""

    # CRITICAL: "changed" is the closed set. A busy or failing identity service, an expired receipt
    # and a missing file are cured by a retry or by putting the file back, and calling them a
    # changed file sends the user after an edit nobody made. A vanished file arrives from the claim
    # as ``input_changed`` with ``input_unavailable`` as its cause.
    changed = exc.code in _OPENING_VIDEO_CHANGED_CODES
    changed = changed and getattr(exc.__cause__, "code", None) != "input_unavailable"
    return ManagedSequenceServiceError(
        "sequence_media_changed" if changed else "sequence_media_unavailable", 409
    )


def _decoded_mutation_authority(
    payload: dict[str, object],
    request_id: str,
) -> ManagedSequenceMutationAuthorityV1:
    return ManagedSequenceMutationAuthorityV1(
        request_id=request_id,
        parent_sequence_id=payload["parent_sequence_id"],  # type: ignore[arg-type]
        expected_revision=payload["expected_revision"],  # type: ignore[arg-type]
        authorization_fingerprint=payload["authorization_fingerprint"],  # type: ignore[arg-type]
    )


def decode_managed_sequence_action_json(payload: bytes) -> DecodedManagedSequenceActionV1:
    if (
        type(payload) is not bytes
        or not payload
        or len(payload) > MAX_MANAGED_SEQUENCE_ACTION_BYTES
    ):
        raise ValueError("managed sequence body bound")
    value = json.loads(
        payload.decode("utf-8", errors="strict"),
        object_pairs_hook=_json_pairs,
        parse_constant=_reject_json_constant,
    )
    envelope = _closed_action_payload(value, {"schema", "request_id", "action", "payload"})
    request_id = _request_id(envelope["request_id"])
    action = _identifier(envelope["action"], "action")
    raw = envelope["payload"]
    # IMPORTANT: only Start's closed private crop wire needs two more nesting levels. Other
    # actions retain their original depth; the byte and aggregate node bounds stay fixed.
    binding_start = (
        envelope["schema"] == MANAGED_SEQUENCE_ACTION_SCHEMA
        and action == "start_sequence"
        and type(raw) is dict
        and "media_bindings" in raw
    )
    binding_owned_graph = (
        envelope["schema"] == MANAGED_SEQUENCE_ACTION_SCHEMA and action == "bind_prepared_child"
    )
    if (
        _action_shape(value, binding_start=binding_start, binding_owned_graph=binding_owned_graph)
        > MAX_MANAGED_SEQUENCE_ACTION_NODES
    ):
        raise ValueError("managed sequence body shape")

    if envelope["schema"] == MANAGED_PREPARED_CONTEXT_ACTION_SCHEMA:
        if action != "read_prepared_child_context":
            raise ManagedSequenceServiceError("prepared_context_action", 400)
        body = _closed_action_payload(
            raw,
            _PARENT_ACTION_FIELDS
            | {
                "segment_id",
                "eligible_execution_fingerprint",
                "materialization_receipt_fingerprint",
                "context_workspace_handle",
            },
        )
        return DecodedManagedSequenceActionV1(
            action,
            ReadManagedPreparedContextRequestV1(
                request_id=request_id,
                parent_sequence_id=body["parent_sequence_id"],  # type: ignore[arg-type]
                expected_revision=body["expected_revision"],  # type: ignore[arg-type]
                authorization_fingerprint=body["authorization_fingerprint"],  # type: ignore[arg-type]
                segment_id=body["segment_id"],  # type: ignore[arg-type]
                eligible_execution_fingerprint=body["eligible_execution_fingerprint"],  # type: ignore[arg-type]
                materialization_receipt_fingerprint=body["materialization_receipt_fingerprint"],  # type: ignore[arg-type]
                context_workspace_handle=body["context_workspace_handle"],  # type: ignore[arg-type]
            ),
        )
    if envelope["schema"] != MANAGED_SEQUENCE_ACTION_SCHEMA:
        raise ManagedSequenceServiceError("action_schema", 400)

    if action == "authorize_sequence":
        fields = {
            "workspace_handle",
            "expected_workspace_revision",
            "expected_workspace_fingerprint",
            "expected_plan_fingerprint",
            "generation_plan_fingerprint",
            "compiler_fingerprint",
            "host_capability_fingerprint",
            "generation_acceleration",
            "explicit_intent",
        }
        if type(raw) is dict and "asset_choice_fingerprint" in raw:
            fields = fields | {"asset_choice_fingerprint"}
        if type(raw) is dict and "canvas_parameters" in raw:
            fields = fields | {"canvas_parameters"}
        body = _closed_action_payload(raw, fields)
        # The member is optional, so a null is not another way to leave it out.
        if "asset_choice_fingerprint" in body:
            _fingerprint(body["asset_choice_fingerprint"], "asset_choice_fingerprint")
        try:
            # IMPORTANT: the closed object decodes here, before the request exists, so a malformed
            # or extra-keyed value is refused whole and never reaches an authorization.
            acceleration = GenerationAccelerationV1.from_wire(body["generation_acceleration"])
        except ManagedSequenceError as exc:
            raise ManagedSequenceServiceError("generation_acceleration", 422) from exc
        canvas_parameters: CanvasParametersV1 | None = None
        if "canvas_parameters" in body:
            try:
                canvas_parameters = CanvasParametersV1.from_wire(body["canvas_parameters"])
            except ManagedSequenceError as exc:
                raise ManagedSequenceServiceError("canvas_parameters", 422) from exc
        # The closed payload is the caller's own dict, so it is copied and never edited in place.
        rest = {
            key: value
            for key, value in body.items()
            if key not in ("generation_acceleration", "canvas_parameters")
        }
        authorize_request = AuthorizeManagedSequenceRequestV1(
            request_id=request_id,
            generation_acceleration=acceleration,
            canvas_parameters=canvas_parameters,
            **rest,  # type: ignore[arg-type]
        )
        return DecodedManagedSequenceActionV1(action, authorize_request)
    if action == "start_sequence":
        fields = _PARENT_ACTION_FIELDS | {"qualification_fingerprint"}
        if binding_start:
            fields = fields | {"media_bindings"}
        if type(raw) is dict and "opening_source" in raw:
            fields = fields | {"opening_source"}
        body = _closed_action_payload(raw, fields)
        try:
            # IMPORTANT: the set names its own version. Dispatch on that closed member only, so a
            # visual V2 set never decodes through the frame codec and a frame set never widens.
            raw_bindings = body["media_bindings"] if binding_start else None
            media_bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None = (
                None
                if raw_bindings is None
                else SequenceMediaBindingSetV2.from_wire(raw_bindings)
                if type(raw_bindings) is dict
                and raw_bindings.get("schema") == SEQUENCE_VISUAL_BINDING_SET_SCHEMA
                else SequenceMediaBindingSetV1.from_wire(raw_bindings)
            )
        except SequenceMediaBindingError as exc:
            raise ManagedSequenceServiceError(exc.code, exc.status) from exc
        authority_body = {key: body[key] for key in _PARENT_ACTION_FIELDS}
        start_request = StartManagedSequenceRequestV1(
            request_id=request_id,
            parent_sequence_id=authority_body["parent_sequence_id"],  # type: ignore[arg-type]
            expected_revision=authority_body["expected_revision"],  # type: ignore[arg-type]
            authorization_fingerprint=authority_body["authorization_fingerprint"],  # type: ignore[arg-type]
            media_bindings=media_bindings,
            opening_source=(
                OpeningVideoSourceV1.from_wire(body["opening_source"])
                if "opening_source" in body
                else None
            ),
        )
        return DecodedManagedSequenceActionV1(
            action,
            start_request,
            _fingerprint(body["qualification_fingerprint"], "qualification_fingerprint"),
        )
    if action == "prepare_sequence_child":
        body = _closed_action_payload(
            raw,
            _PARENT_ACTION_FIELDS | {"segment_id", "predecessor_terminal_fingerprint"},
        )
        predecessor = body["predecessor_terminal_fingerprint"]
        prepare_request = PrepareManagedSequenceChildRequestV1(
            request_id=request_id,
            parent_sequence_id=body["parent_sequence_id"],  # type: ignore[arg-type]
            expected_revision=body["expected_revision"],  # type: ignore[arg-type]
            authorization_fingerprint=body["authorization_fingerprint"],  # type: ignore[arg-type]
            segment_id=body["segment_id"],  # type: ignore[arg-type]
            predecessor_terminal_fingerprint=predecessor,  # type: ignore[arg-type]
        )
        return DecodedManagedSequenceActionV1(action, prepare_request)
    if action == "bind_prepared_child":
        bind_fields = {
            "segment_id",
            "eligible_execution_fingerprint",
            "materialization_receipt_fingerprint",
            "graph_fingerprint",
            "compiled_prompt_fingerprint",
            "owned_projection_fingerprint",
            "previous_owned_projection_fingerprint",
            "active_workflow_fingerprint",
            "correlation",
            "observation",
        }
        body = _closed_action_payload(raw, _PARENT_ACTION_FIELDS | bind_fields)
        bind_request = BindManagedSequenceChildRequestV1(
            request_id=request_id,
            parent_sequence_id=body["parent_sequence_id"],  # type: ignore[arg-type]
            expected_revision=body["expected_revision"],  # type: ignore[arg-type]
            authorization_fingerprint=body["authorization_fingerprint"],  # type: ignore[arg-type]
            segment_id=body["segment_id"],  # type: ignore[arg-type]
            eligible_execution_fingerprint=body["eligible_execution_fingerprint"],  # type: ignore[arg-type]
            materialization_receipt_fingerprint=body["materialization_receipt_fingerprint"],  # type: ignore[arg-type]
            graph_fingerprint=body["graph_fingerprint"],  # type: ignore[arg-type]
            compiled_prompt_fingerprint=body["compiled_prompt_fingerprint"],  # type: ignore[arg-type]
            owned_projection_fingerprint=body["owned_projection_fingerprint"],  # type: ignore[arg-type]
            previous_owned_projection_fingerprint=body["previous_owned_projection_fingerprint"],  # type: ignore[arg-type]
            active_workflow_fingerprint=body["active_workflow_fingerprint"],  # type: ignore[arg-type]
            correlation=ManagedChildCorrelationV1.from_wire(body["correlation"]),
            observation=ManagedPreparedGraphObservationV1.from_wire(body["observation"]),
        )
        return DecodedManagedSequenceActionV1(action, bind_request)

    fields_by_action = {
        "fail_bound_child": {
            "segment_id",
            "child_run_handle",
            "failure_fingerprint",
        },
        "fail_prepared_child": {
            "segment_id",
            "eligible_execution_fingerprint",
            "failure_fingerprint",
        },
        "record_submission": {
            "segment_id",
            "child_run_handle",
            "child_state_fingerprint",
            "queue_prompt_id",
            "timeout_ms",
            "active_workflow_fingerprint",
            "previous_owned_projection_fingerprint",
            "written_owned_projection_fingerprint",
        },
        "record_running": {"segment_id", "queue_prompt_id", "child_state_fingerprint"},
        "record_artifact": {
            "segment_id",
            "queue_prompt_id",
            "artifact_receipt_fingerprint",
            "artifact_bytes",
        },
        "record_terminal": {
            "segment_id",
            "queue_prompt_id",
            "kind",
            "terminal_fingerprint",
        },
        "record_reuse": {
            "segment_id",
            "artifact_receipt_fingerprint",
            "artifact_bytes",
            "terminal_fingerprint",
        },
        "detach_client": set(),
        "resume_sequence": {
            "active_workflow_fingerprint",
            "owned_projection_fingerprint",
        },
        "record_canvas_rollback": {
            "segment_id",
            "active_workflow_fingerprint",
            "drifted_owned_projection_fingerprint",
            "restored_owned_projection_fingerprint",
        },
        "mark_invocation_unknown": {
            "segment_id",
            "child_run_handle",
            "timeout_ms",
            "active_workflow_fingerprint",
            "previous_owned_projection_fingerprint",
            "written_owned_projection_fingerprint",
        },
        "mark_unknown_ownership": {"segment_id", "queue_prompt_id"},
        "retry_segment": {
            "segment_id",
            "active_workflow_fingerprint",
            "owned_projection_fingerprint",
        },
        "cancel_sequence": set(),
    }
    action_fields = fields_by_action.get(action)
    if action_fields is None:
        raise ManagedSequenceServiceError("unknown_action", 400)
    if action == "fail_prepared_child" and type(raw) is dict and "failure_code" in raw:
        if (
            type(raw["failure_code"]) is not str
            or raw["failure_code"] not in _SEQUENCE_MEDIA_FAILURE_CODES
        ):
            raise ManagedSequenceServiceError("invalid_prepared_failure_code", 400)
        action_fields = action_fields | {"failure_code"}
    body = _closed_action_payload(raw, _PARENT_ACTION_FIELDS | action_fields)
    authority = _decoded_mutation_authority(body, request_id)
    specific = {key: body[key] for key in action_fields}
    request_types: dict[str, type] = {
        "fail_bound_child": FailBoundManagedSequenceChildRequestV1,
        "fail_prepared_child": FailPreparedManagedSequenceChildRequestV1,
        "record_submission": RecordManagedSequenceSubmissionRequestV1,
        "record_running": RecordManagedSequenceRunningRequestV1,
        "record_artifact": RecordManagedSequenceArtifactRequestV1,
        "record_terminal": RecordManagedSequenceTerminalRequestV1,
        "record_reuse": RecordManagedSequenceReuseRequestV1,
        "resume_sequence": ResumeManagedSequenceRequestV1,
        "record_canvas_rollback": RecordManagedSequenceCanvasRollbackRequestV1,
        "mark_invocation_unknown": MarkManagedSequenceInvocationUnknownRequestV1,
        "mark_unknown_ownership": UnknownManagedSequenceOwnershipRequestV1,
        "retry_segment": ManagedSequenceSegmentMutationRequestV1,
    }
    request_type = request_types.get(action)
    mutation_request = (
        authority if request_type is None else request_type(authority=authority, **specific)
    )
    return DecodedManagedSequenceActionV1(action, mutation_request)


@dataclass(frozen=True, slots=True)
class ManagedSequenceStartResourceRequestV1:
    parent_sequence_id: str
    parent_authorization_fingerprint: str
    segment_count: int
    coordinator_reserved_rows: int
    coordinator_reserved_bytes: int
    artifact_reserved_entries: int
    artifact_reserved_bytes: int
    per_artifact_max_bytes: int
    idle_expires_at: float
    expires_at: float
    expires_at_epoch_ms: int
    schema: str = MANAGED_SEQUENCE_START_RESOURCE_REQUEST_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_START_RESOURCE_REQUEST_SCHEMA:
            raise ManagedSequenceServiceError("start_resource_request_schema", 500)
        _identifier(self.parent_sequence_id, "resource_parent_sequence_id")
        _fingerprint(
            self.parent_authorization_fingerprint,
            "resource_parent_authorization_fingerprint",
        )
        if type(self.segment_count) is not int or not 1 <= self.segment_count <= 15:
            raise ManagedSequenceServiceError("start_resource_segment_count", 500)
        if (
            type(self.coordinator_reserved_rows) is not int
            or not 1 <= self.coordinator_reserved_rows <= MAX_MANAGED_SEQUENCE_MUTATION_ROWS
            or type(self.coordinator_reserved_bytes) is not int
            or self.coordinator_reserved_bytes
            != self.coordinator_reserved_rows * MAX_COORDINATOR_RESPONSE_BYTES
        ):
            raise ManagedSequenceServiceError("start_resource_coordinator_capacity", 500)
        if (
            type(self.artifact_reserved_entries) is not int
            or self.artifact_reserved_entries != self.segment_count
            or type(self.per_artifact_max_bytes) is not int
            or self.per_artifact_max_bytes < 1
            or type(self.artifact_reserved_bytes) is not int
            or self.artifact_reserved_bytes != self.per_artifact_max_bytes * self.segment_count
        ):
            raise ManagedSequenceServiceError("start_resource_artifact_capacity", 500)
        if any(
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or not math.isfinite(float(value))
            or float(value) <= 0
            for value in (self.idle_expires_at, self.expires_at)
        ) or float(self.idle_expires_at) >= float(self.expires_at):
            raise ManagedSequenceServiceError("start_resource_expiry", 500)
        if (
            type(self.expires_at_epoch_ms) is not int
            or not 1 <= self.expires_at_epoch_ms <= 2**53 - 1
        ):
            raise ManagedSequenceServiceError("start_resource_epoch_expiry", 500)

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "parent_sequence_id": self.parent_sequence_id,
            "parent_authorization_fingerprint": self.parent_authorization_fingerprint,
            "segment_count": self.segment_count,
            "coordinator_reserved_rows": self.coordinator_reserved_rows,
            "coordinator_reserved_bytes": self.coordinator_reserved_bytes,
            "artifact_reserved_entries": self.artifact_reserved_entries,
            "artifact_reserved_bytes": self.artifact_reserved_bytes,
            "per_artifact_max_bytes": self.per_artifact_max_bytes,
            "idle_expires_at": binary64_token(self.idle_expires_at),
            "expires_at": binary64_token(self.expires_at),
            "expires_at_epoch_ms": self.expires_at_epoch_ms,
        }

    @property
    def fingerprint(self) -> str:
        return canonical_fingerprint(self.to_wire())


@dataclass(frozen=True, slots=True)
class ManagedSequenceStartResourceClaimV1:
    request_fingerprint: str
    coordinator_reservation_fingerprint: str
    child_slot_reservation_fingerprint: str
    artifact_reservation_fingerprint: str
    consume: Callable[[str, int], None] = field(repr=False, compare=False)
    release: Callable[[], None] = field(repr=False, compare=False)
    schema: str = MANAGED_SEQUENCE_START_RESOURCE_CLAIM_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_START_RESOURCE_CLAIM_SCHEMA:
            raise ManagedSequenceServiceError("start_resource_claim_schema", 500)
        for value, name in (
            (self.request_fingerprint, "start_resource_request_fingerprint"),
            (
                self.coordinator_reservation_fingerprint,
                "coordinator_reservation_fingerprint",
            ),
            (
                self.child_slot_reservation_fingerprint,
                "child_slot_reservation_fingerprint",
            ),
            (
                self.artifact_reservation_fingerprint,
                "artifact_reservation_fingerprint",
            ),
        ):
            _fingerprint(value, name)
        if not callable(self.consume):
            raise ManagedSequenceServiceError("start_resource_claim_consume", 500)
        if not callable(self.release):
            raise ManagedSequenceServiceError("start_resource_claim_release", 500)


@dataclass(frozen=True, slots=True)
class ManagedSegmentMaterializationClaimV1:
    context_workspace_handle: str
    segment_id: str
    materialization_receipt_fingerprint: str
    release: Callable[[], None] = field(repr=False, compare=False)
    schema: str = MANAGED_SEGMENT_MATERIALIZATION_CLAIM_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEGMENT_MATERIALIZATION_CLAIM_SCHEMA:
            raise ManagedSequenceServiceError("materialization_claim_schema", 500)
        if (
            type(self.context_workspace_handle) is not str
            or _CONTEXT_HANDLE.fullmatch(self.context_workspace_handle) is None
        ):
            raise ManagedSequenceServiceError("materialization_claim_handle", 500)
        _identifier(self.segment_id, "materialization_claim_segment_id")
        _fingerprint(
            self.materialization_receipt_fingerprint,
            "materialization_claim_receipt_fingerprint",
        )
        if not callable(self.release):
            raise ManagedSequenceServiceError("materialization_claim_release", 500)


@dataclass(frozen=True, slots=True)
class ManagedSegmentMaterializationClaimV2:
    context_workspace_handle: str
    segment_id: str
    materialization_receipt_fingerprint: str
    receipt: SegmentContextMaterializationReceiptV1 = field(repr=False)
    materialization: CanonicalProductionMaterializationSnapshot = field(repr=False)
    release: Callable[[], None] = field(repr=False, compare=False)
    schema: str = MANAGED_SEGMENT_MATERIALIZATION_CLAIM_V2_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEGMENT_MATERIALIZATION_CLAIM_V2_SCHEMA:
            raise ManagedSequenceServiceError("materialization_claim_schema", 500)
        if (
            type(self.context_workspace_handle) is not str
            or _CONTEXT_HANDLE.fullmatch(self.context_workspace_handle) is None
        ):
            raise ManagedSequenceServiceError("materialization_claim_handle", 500)
        _identifier(self.segment_id, "materialization_claim_segment_id")
        _fingerprint(
            self.materialization_receipt_fingerprint,
            "materialization_claim_receipt_fingerprint",
        )
        if (
            type(self.receipt) is not SegmentContextMaterializationReceiptV1
            or self.receipt.segment_id != self.segment_id
            or self.receipt.fingerprint != self.materialization_receipt_fingerprint
            or type(self.materialization) is not CanonicalProductionMaterializationSnapshot
            or self.materialization.context_workspace_handle != self.context_workspace_handle
        ):
            raise ManagedSequenceServiceError("materialization_claim_drift", 500)
        if not callable(self.release):
            raise ManagedSequenceServiceError("materialization_claim_release", 500)

    def assert_current(self) -> None:
        try:
            self.materialization.assert_current()
        except Exception as exc:
            raise ManagedSequenceServiceError("prepared_context_unavailable", 409) from exc


@dataclass(frozen=True, slots=True)
class ManagedPreparedContextV1:
    parent_sequence_id: str
    parent_revision: int
    authorization_fingerprint: str
    segment_id: str
    eligible_execution_fingerprint: str
    materialization_receipt_fingerprint: str
    context_workspace_handle: str
    context_report_id: str
    context_report_revision: int
    context_report_fingerprint: str
    canonical_prompt: str = field(repr=False)
    canonical_prompt_fingerprint: str
    task_mode: TaskMode
    duration_milliseconds: int
    frame_count: int
    profile: ProfileIdentity
    profile_fingerprint: str
    ordered_references: tuple[ReferenceAsset, ...]
    reference_registry_fingerprint: str
    native_binding_fingerprint: str
    canonical_lowering: ProductionCanonicalLoweringV1 | None
    # The parent's authorized acceleration, echoed so a child never has to read the live setting.
    generation_acceleration: GenerationAccelerationV1
    schema: str = MANAGED_PREPARED_CONTEXT_SCHEMA
    # The parent's chosen-file digest, echoed so a child can prove it loads the same files.
    asset_choice_fingerprint: str | None = field(default=None, kw_only=True)
    # The values the parent was authorized with, so a child never reads them from the live tab.
    canvas_parameters: CanvasParametersV1 | None = field(default=None, kw_only=True)

    def __post_init__(self) -> None:
        # The exact type picks the schema: a subclass can never claim an older version's bytes.
        expected_schema = (
            MANAGED_PREPARED_CONTEXT_V3_SCHEMA
            if type(self) is ManagedPreparedContextV3
            else MANAGED_PREPARED_CONTEXT_V2_SCHEMA
            if type(self) is ManagedPreparedContextV2
            else MANAGED_PREPARED_CONTEXT_SCHEMA
        )
        if self.schema != expected_schema:
            raise ManagedSequenceServiceError("prepared_context_schema", 500)
        _identifier(self.parent_sequence_id, "parent_sequence_id")
        _revision(self.parent_revision)
        _identifier(self.segment_id, "segment_id")
        _identifier(self.context_report_id, "context_report_id")
        _revision(self.context_report_revision)
        for value, name in (
            (self.authorization_fingerprint, "authorization_fingerprint"),
            (self.eligible_execution_fingerprint, "eligible_execution_fingerprint"),
            (
                self.materialization_receipt_fingerprint,
                "materialization_receipt_fingerprint",
            ),
            (self.context_report_fingerprint, "context_report_fingerprint"),
            (self.canonical_prompt_fingerprint, "canonical_prompt_fingerprint"),
            (self.profile_fingerprint, "profile_fingerprint"),
            (self.reference_registry_fingerprint, "reference_registry_fingerprint"),
            (self.native_binding_fingerprint, "native_binding_fingerprint"),
        ):
            _fingerprint(value, name)
        if (
            type(self.context_workspace_handle) is not str
            or _CONTEXT_HANDLE.fullmatch(self.context_workspace_handle) is None
        ):
            raise ManagedSequenceServiceError("invalid_context_workspace_handle", 500)
        if (
            type(self.canonical_prompt) is not str
            or not self.canonical_prompt
            or len(self.canonical_prompt) > MAX_PROMPT_LENGTH
            or canonical_fingerprint(self.canonical_prompt) != self.canonical_prompt_fingerprint
        ):
            raise ManagedSequenceServiceError("prepared_context_prompt", 500)
        if type(self.task_mode) is not TaskMode or type(self.profile) is not ProfileIdentity:
            raise ManagedSequenceServiceError("prepared_context_contract", 500)
        if type(self.generation_acceleration) is not GenerationAccelerationV1:
            raise ManagedSequenceServiceError("prepared_context_generation_acceleration", 500)
        if self.asset_choice_fingerprint is not None and (
            type(self.asset_choice_fingerprint) is not str
            or _FINGERPRINT.fullmatch(self.asset_choice_fingerprint) is None
        ):
            raise ManagedSequenceServiceError("prepared_context_asset_choice", 500)
        if (
            self.canvas_parameters is not None
            and type(self.canvas_parameters) is not CanvasParametersV1
        ):
            raise ManagedSequenceServiceError("prepared_context_canvas_parameters", 500)
        if self.canonical_lowering is not None and type(self.canonical_lowering) not in {
            ProductionCanonicalLoweringV1,
            ProductionCanonicalLoweringV2,
        }:
            raise ManagedSequenceServiceError("prepared_context_canonical_lowering", 500)
        if type(self.canonical_lowering) is ProductionCanonicalLoweringV2 and (
            self.canonical_lowering.task_mode is not self.task_mode
            or tuple(row.role for row in self.ordered_references)
            != self.canonical_lowering.binding_roles
        ):
            raise ManagedSequenceServiceError("prepared_context_canonical_lowering", 500)
        if (
            type(self.duration_milliseconds) is not int
            or not 4_000 <= self.duration_milliseconds <= 15_000
            or type(self.frame_count) is not int
            or not 1 <= self.frame_count <= 512
        ):
            raise ManagedSequenceServiceError("prepared_context_duration", 500)
        if SegmentDuration(self.duration_milliseconds).frame_count != self.frame_count:
            raise ManagedSequenceServiceError("prepared_context_duration", 500)
        if canonical_fingerprint(self.profile.to_wire()) != self.profile_fingerprint:
            raise ManagedSequenceServiceError("prepared_context_contract", 500)
        if type(self.ordered_references) is not tuple:
            raise ManagedSequenceServiceError("prepared_context_references", 500)
        try:
            registry = build_reference_registry(self.ordered_references)
        except Exception as exc:
            raise ManagedSequenceServiceError("prepared_context_references", 500) from exc
        if canonical_fingerprint(registry.to_wire()) != self.reference_registry_fingerprint:
            raise ManagedSequenceServiceError("prepared_context_references", 500)

    def to_wire(self) -> dict[str, object]:
        wire: dict[str, object] = {
            "schema": self.schema,
            "parent_sequence_id": self.parent_sequence_id,
            "parent_revision": self.parent_revision,
            "authorization_fingerprint": self.authorization_fingerprint,
            "segment_id": self.segment_id,
            "eligible_execution_fingerprint": self.eligible_execution_fingerprint,
            "materialization_receipt_fingerprint": (self.materialization_receipt_fingerprint),
            "context_workspace_handle": self.context_workspace_handle,
            "context_report_id": self.context_report_id,
            "context_report_revision": self.context_report_revision,
            "context_report_fingerprint": self.context_report_fingerprint,
            "canonical_prompt": self.canonical_prompt,
            "canonical_prompt_fingerprint": self.canonical_prompt_fingerprint,
            "task_mode": self.task_mode.value,
            "duration_milliseconds": self.duration_milliseconds,
            "frame_count": self.frame_count,
            "profile": self.profile.to_wire(),
            "profile_fingerprint": self.profile_fingerprint,
            "ordered_references": [row.to_wire() for row in self.ordered_references],
            "reference_registry_fingerprint": self.reference_registry_fingerprint,
            "native_binding_fingerprint": self.native_binding_fingerprint,
            "canonical_lowering": (
                None if self.canonical_lowering is None else self.canonical_lowering.to_wire()
            ),
            "generation_acceleration": self.generation_acceleration.to_wire(),
        }
        if self.asset_choice_fingerprint is not None:
            wire["asset_choice_fingerprint"] = self.asset_choice_fingerprint
        if self.canvas_parameters is not None:
            wire["canvas_parameters"] = self.canvas_parameters.to_wire()
        return wire


@dataclass(frozen=True, slots=True)
class ManagedPreparedContextV2(ManagedPreparedContextV1):
    """Private on-demand execution response; never retained in a projection or ledger."""

    sequence_task_mode: TaskMode = field(kw_only=True)
    media_bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None = field(
        repr=False, kw_only=True
    )
    geometry_donor_asset_id: str | None = field(kw_only=True)
    schema: str = MANAGED_PREPARED_CONTEXT_V2_SCHEMA

    def __post_init__(self) -> None:
        ManagedPreparedContextV1.__post_init__(self)
        if self.sequence_task_mode is TaskMode.REF2VA:
            self._validate_visual()
            return
        # A continuous join may join text-only segments (no media at all), which the earlier
        # versions never carried, so only the continuation version admits a T2VA sequence here.
        admitted_modes = {TaskMode.I2VA, TaskMode.L2VA, TaskMode.FL2VA}
        if type(self) is ManagedPreparedContextV3:
            admitted_modes.add(TaskMode.T2VA)
        if self.sequence_task_mode not in admitted_modes:
            raise ManagedSequenceServiceError("prepared_context_sequence_mode", 500)
        roles = {
            TaskMode.T2VA: (),
            TaskMode.I2VA: ("first_frame",),
            TaskMode.L2VA: ("last_frame",),
            TaskMode.FL2VA: ("first_frame", "last_frame"),
        }
        if (
            self.task_mode not in roles
            or self.profile.name.value != "h3_base"
            or sorted(row.role.value for row in self.ordered_references)
            != sorted(roles[self.task_mode])
        ):
            raise ManagedSequenceServiceError("prepared_context_media_bindings", 500)
        if self.geometry_donor_asset_id is not None:
            _identifier(self.geometry_donor_asset_id, "geometry_donor_asset_id")
        # CRITICAL: one image gives every segment of a frame sequence its size: the first frame, or
        # the last frame where the sequence only ends on one. A segment left to the template's size
        # would not match its neighbours, and a continuous join needs one size across the chain.
        # Where the canvas carries the size there is no such image: the browser drops none, so
        # binding one here would leave it unclaimed and refuse the child.
        sizes_from_image = self.sequence_task_mode is not TaskMode.T2VA and not (
            self.canvas_parameters is not None and self.canvas_parameters.carries_size
        )
        if sizes_from_image != (self.geometry_donor_asset_id is not None):
            raise ManagedSequenceServiceError("prepared_context_geometry_donor", 500)
        expected = {row.asset_id for row in self.ordered_references}
        if self.geometry_donor_asset_id is not None:
            expected.add(self.geometry_donor_asset_id)
        if not expected:
            if self.media_bindings is not None:
                raise ManagedSequenceServiceError("prepared_context_media_bindings", 500)
        elif (
            type(self.media_bindings) is not SequenceMediaBindingSetV1
            or {row.asset_id for row in self.media_bindings.entries} != expected
        ):
            raise ManagedSequenceServiceError("prepared_context_media_bindings", 500)
        if self.media_bindings is not None:
            by_id = {row.asset_id: row for row in self.media_bindings.entries}
            if any(
                by_id[row.asset_id].role is not row.role or by_id[row.asset_id].kind is not row.kind
                for row in self.ordered_references
            ):
                raise ManagedSequenceServiceError("prepared_context_media_bindings", 500)
            size_role = "last_frame" if self.sequence_task_mode is TaskMode.L2VA else "first_frame"
            if (
                self.geometry_donor_asset_id is not None
                and by_id[self.geometry_donor_asset_id].role.value != size_role
            ):
                raise ManagedSequenceServiceError("prepared_context_geometry_donor", 500)

    def _validate_visual(self) -> None:
        """A visual child carries its whole ordered set, its profile and its recipe together."""
        if self.task_mode is not TaskMode.REF2VA:
            raise ManagedSequenceServiceError("prepared_context_sequence_mode", 500)
        rows = self.ordered_references
        # IMPORTANT: this is the same closed one-image, one-video or image-plus-video set the
        # lowering and Start admit. A child that read a subset, a reordered set or any other
        # profile would be built from references the Start claim never proved.
        if (
            self.profile.name is not PromptProfile.FULL_REFERENCE
            or tuple((row.asset_id, row.kind) for row in rows) not in _VISUAL_LOWERING_SETS
            or any(row.role is not AssetRole.REFERENCE for row in rows)
        ):
            raise ManagedSequenceServiceError("prepared_context_media_bindings", 500)
        if self.geometry_donor_asset_id is not None:
            raise ManagedSequenceServiceError("prepared_context_geometry_donor", 500)
        bindings = self.media_bindings
        if type(bindings) is not SequenceMediaBindingSetV2 or tuple(
            (row.asset_id, row.role, row.kind) for row in bindings.entries
        ) != tuple((row.asset_id, row.role, row.kind) for row in rows):
            raise ManagedSequenceServiceError("prepared_context_media_bindings", 500)
        lowering = self.canonical_lowering
        if type(lowering) is not ProductionCanonicalLoweringV2 or lowering.binding_assets != tuple(
            (row.asset_id, row.role, row.kind) for row in rows
        ):
            raise ManagedSequenceServiceError("prepared_context_canonical_lowering", 500)

    def to_wire(self) -> dict[str, object]:
        return {
            **ManagedPreparedContextV1.to_wire(self),
            "sequence_task_mode": self.sequence_task_mode.value,
            "media_bindings": None
            if self.media_bindings is None
            else self.media_bindings.to_wire(),
            "geometry_donor_asset_id": self.geometry_donor_asset_id,
        }


@dataclass(frozen=True, slots=True)
class ManagedPreparedContextV3(ManagedPreparedContextV2):
    """The prepared context of a slot that takes part in a continuous join (route R-G/L).

    It adds only what a join needs: the join, the pin and trim, the generated and the kept frame
    counts, the two opaque handles and the name of the pin guide. A cut slot never receives this
    class, so cut-v1 keeps its V1 and V2 bytes.

    CRITICAL: the handles are private to this on-demand response. They are not in the slot, the
    execution, any fingerprint, the projection or the ledger, and ``repr`` hides them: a handle in a
    retained record would turn a saved document into a capability.
    """

    join_policy: str = field(kw_only=True)
    route: str = field(kw_only=True)
    pin_frames: int = field(kw_only=True)
    head_trim_frames: int = field(kw_only=True)
    generated_frames: int = field(kw_only=True)
    expected_frames: int = field(kw_only=True)
    pin_guide: str | None = field(kw_only=True)
    capture_handle: str | None = field(repr=False, kw_only=True)
    consume_handle: str | None = field(repr=False, kw_only=True)
    schema: str = MANAGED_PREPARED_CONTEXT_V3_SCHEMA

    def __post_init__(self) -> None:
        ManagedPreparedContextV2.__post_init__(self)
        if self.route != CONTINUATION_ROUTE or self.join_policy not in (
            JOIN_CUT,
            JOIN_CONTINUATION_V1,
        ):
            raise ManagedSequenceServiceError("prepared_context_continuation", 500)
        seconds, remainder = divmod(self.duration_milliseconds, 1000)
        if remainder != 0:
            raise ManagedSequenceServiceError("prepared_context_continuation", 500)
        pinned = self.join_policy == JOIN_CONTINUATION_V1
        try:
            generated = lattice_generation_frames(seconds, pinned=pinned)
        except SequenceContinuationError as exc:
            raise ManagedSequenceServiceError("prepared_context_continuation", 500) from exc
        trim = PIN_FRAMES if pinned else 0
        if (
            self.pin_frames != trim
            or self.head_trim_frames != trim
            or self.generated_frames != generated
            or self.expected_frames != generated - trim
            # A segment with no predecessor generates exactly what a cut of it does, so the
            # receipt's frame count and the lattice agree; a pinned one differs by design.
            or (not pinned and self.frame_count != generated)
            or (self.pin_guide is not None) != pinned
            or (self.pin_guide is not None and self.pin_guide != PIN_GUIDE_ROLE)
            or (self.consume_handle is not None) != pinned
            or (self.capture_handle is None)
        ):
            raise ManagedSequenceServiceError("prepared_context_continuation", 500)
        for handle in (self.capture_handle, self.consume_handle):
            if handle is not None and (
                type(handle) is not str or HANDLE_PATTERN.fullmatch(handle) is None
            ):
                raise ManagedSequenceServiceError("prepared_context_continuation", 500)

    def to_wire(self) -> dict[str, object]:
        return {
            **ManagedPreparedContextV2.to_wire(self),
            "join_policy": self.join_policy,
            "route": self.route,
            "pin_frames": self.pin_frames,
            "head_trim_frames": self.head_trim_frames,
            "generated_frames": self.generated_frames,
            "expected_frames": self.expected_frames,
            "pin_guide": self.pin_guide,
            "capture_handle": self.capture_handle,
            "consume_handle": self.consume_handle,
        }


@dataclass(frozen=True, slots=True)
class ManagedChildBindingRequestV1:
    context_workspace_handle: str
    execution: EligibleSegmentExecutionV1
    graph_fingerprint: str
    compiled_prompt_fingerprint: str
    correlation: ManagedChildCorrelationV1
    observation: ManagedPreparedGraphObservationV1
    production_workspace_handle: str | None = field(default=None, kw_only=True)
    source_authority: object | None = field(default=None, repr=False, compare=False, kw_only=True)
    sequence_task_mode: TaskMode | None = field(default=None, kw_only=True)
    sequence_media_bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None = field(
        default=None, repr=False, kw_only=True
    )
    schema: str = MANAGED_CHILD_BINDING_REQUEST_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_CHILD_BINDING_REQUEST_SCHEMA:
            raise ManagedSequenceServiceError("child_binding_request_schema", 500)
        if (
            type(self.context_workspace_handle) is not str
            or _CONTEXT_HANDLE.fullmatch(self.context_workspace_handle) is None
        ):
            raise ManagedSequenceServiceError("child_binding_context_handle", 500)
        if type(self.execution) is not EligibleSegmentExecutionV1:
            raise ManagedSequenceServiceError("child_binding_execution", 500)
        _fingerprint(self.graph_fingerprint, "child_binding_graph_fingerprint")
        _fingerprint(
            self.compiled_prompt_fingerprint,
            "child_binding_compiled_prompt_fingerprint",
        )
        if type(self.correlation) is not ManagedChildCorrelationV1:
            raise ManagedSequenceServiceError("child_binding_correlation", 500)
        if type(self.observation) is not ManagedPreparedGraphObservationV1:
            raise ManagedSequenceServiceError("child_binding_observation", 500)
        if self.sequence_task_mode is not None:
            visual = self.sequence_task_mode is TaskMode.REF2VA
            if not visual and self.sequence_task_mode not in {
                TaskMode.I2VA,
                TaskMode.L2VA,
                TaskMode.FL2VA,
            }:
                raise ManagedSequenceServiceError("child_binding_sequence_mode", 500)
            # IMPORTANT: each mode family reads only its own observation schema and its own
            # binding-set codec: v5 with the V1 set for frames, v6 with the V2 set for visual
            # Ref2VA. A crossed pair would let one family's validator describe the other's rows.
            expected_schema = (
                SEQUENCE_VISUAL_PREPARED_GRAPH_OBSERVATION_SCHEMA
                if visual
                else SEQUENCE_PREPARED_GRAPH_OBSERVATION_SCHEMA
            )
            if self.observation.schema != expected_schema:
                raise ManagedSequenceServiceError("sequence_media_changed", 409)
            bindings = self.sequence_media_bindings
            rows = self.observation.source_identities
            if visual:
                # A visual child always carries its retained set: with none, no source would be
                # claimed at all and the child would bind to unproved references.
                if not isinstance(bindings, SequenceMediaBindingSetV2):
                    raise ManagedSequenceServiceError("child_binding_sequence_mode", 500)
                validate_sequence_visual_observation(
                    bindings,
                    cast(tuple[SequenceMediaSourceIdentityV2, ...], rows),
                    self.observation.media_binding_fingerprint,
                )
            else:
                if bindings is not None and not isinstance(bindings, SequenceMediaBindingSetV1):
                    raise ManagedSequenceServiceError("child_binding_sequence_mode", 500)
                validate_sequence_media_observation(
                    bindings,
                    cast(tuple[SequenceMediaSourceIdentityV1, ...], rows),
                    self.observation.media_binding_fingerprint,
                )
        elif (
            self.sequence_media_bindings is not None
            or self.observation.schema in SEQUENCE_OBSERVATION_SCHEMAS
        ):
            raise ManagedSequenceServiceError("sequence_media_changed", 409)
        if (
            self.graph_fingerprint != self.observation.graph_fingerprint
            or self.compiled_prompt_fingerprint != self.observation.compiled_prompt_fingerprint
        ):
            raise ManagedSequenceServiceError("child_binding_observation_drift", 500)


@dataclass(frozen=True, slots=True)
class ManagedSequenceChildAuthorityV1:
    run_handle: str
    state_fingerprint: str
    job_id: str
    transaction_id: str
    schema: str = MANAGED_SEQUENCE_CHILD_AUTHORITY_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_CHILD_AUTHORITY_SCHEMA:
            raise ManagedSequenceServiceError("child_authority_schema", 500)
        if type(self.run_handle) is not str or _RUN_HANDLE.fullmatch(self.run_handle) is None:
            raise ManagedSequenceServiceError("child_authority_handle", 500)
        _fingerprint(self.state_fingerprint, "child_authority_state")
        _identifier(self.job_id, "child_authority_job_id")
        _identifier(self.transaction_id, "child_authority_transaction_id")

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "run_handle": self.run_handle,
            "state_fingerprint": self.state_fingerprint,
            "job_id": self.job_id,
            "transaction_id": self.transaction_id,
        }


@dataclass(frozen=True, slots=True)
class ManagedChildBindingClaimV1:
    child_run_handle: str
    child_state_fingerprint: str
    child_job_id: str
    child_transaction_id: str
    rollback: Callable[[], None] = field(repr=False, compare=False)
    schema: str = MANAGED_CHILD_BINDING_CLAIM_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_CHILD_BINDING_CLAIM_SCHEMA:
            raise ManagedSequenceServiceError("child_binding_claim_schema", 500)
        if (
            type(self.child_run_handle) is not str
            or _RUN_HANDLE.fullmatch(self.child_run_handle) is None
        ):
            raise ManagedSequenceServiceError("child_binding_claim_handle", 500)
        _fingerprint(self.child_state_fingerprint, "child_binding_claim_state")
        _identifier(self.child_job_id, "child_binding_claim_job_id")
        _identifier(self.child_transaction_id, "child_binding_claim_transaction_id")
        if not callable(self.rollback):
            raise ManagedSequenceServiceError("child_binding_claim_rollback", 500)

    def child_authority(self) -> ManagedSequenceChildAuthorityV1:
        return ManagedSequenceChildAuthorityV1(
            run_handle=self.child_run_handle,
            state_fingerprint=self.child_state_fingerprint,
            job_id=self.child_job_id,
            transaction_id=self.child_transaction_id,
        )


@dataclass(frozen=True, slots=True)
class ManagedSequenceMutationResultV1:
    parent_sequence_id: str
    authorization_fingerprint: str
    read_authority_fingerprint: str
    state: ManagedSequenceStateV1
    revision: int
    execution: EligibleSegmentExecutionV1 | None = None
    child_authority: ManagedSequenceChildAuthorityV1 | None = None
    context_workspace_handle: str | None = None
    parent_expires_at_epoch_ms: int | None = None
    replayed: bool = False
    schema: str = MANAGED_SEQUENCE_RESULT_SCHEMA

    def to_wire(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "parent_sequence_id": self.parent_sequence_id,
            "authorization_fingerprint": self.authorization_fingerprint,
            "read_authority_fingerprint": self.read_authority_fingerprint,
            "state": self.state.value,
            "revision": self.revision,
            "execution": None if self.execution is None else self.execution.to_wire(),
            "execution_fingerprint": (
                None if self.execution is None else self.execution.fingerprint
            ),
            "child_authority": (
                None if self.child_authority is None else self.child_authority.to_wire()
            ),
            "context_workspace_handle": self.context_workspace_handle,
            "parent_expires_at_epoch_ms": self.parent_expires_at_epoch_ms,
            "replayed": self.replayed,
        }


@dataclass(frozen=True, slots=True)
class ManagedSequenceMutationResultV2(ManagedSequenceMutationResultV1):
    sequence_task_mode: TaskMode = field(kw_only=True)
    failure_code: str | None = field(default=None, kw_only=True)
    schema: str = MANAGED_SEQUENCE_RESULT_V2_SCHEMA

    def __post_init__(self) -> None:
        if self.schema != MANAGED_SEQUENCE_RESULT_V2_SCHEMA or self.sequence_task_mode not in {
            TaskMode.I2VA,
            TaskMode.L2VA,
            TaskMode.FL2VA,
            TaskMode.REF2VA,
        }:
            raise ManagedSequenceServiceError("invalid_result_sequence_mode", 500)
        if self.failure_code is not None and (
            type(self.failure_code) is not str
            or self.failure_code not in _SEQUENCE_MEDIA_FAILURE_CODES
            or self.state is not ManagedSequenceStateV1.PAUSED_FAILURE
        ):
            raise ManagedSequenceServiceError("invalid_result_failure_code", 500)

    def to_wire(self) -> dict[str, object]:
        return {
            **ManagedSequenceMutationResultV1.to_wire(self),
            "sequence_task_mode": self.sequence_task_mode.value,
            "failure_code": self.failure_code,
        }


class _MutationResultFields(TypedDict):
    parent_sequence_id: str
    authorization_fingerprint: str
    read_authority_fingerprint: str
    state: ManagedSequenceStateV1
    revision: int
    execution: EligibleSegmentExecutionV1 | None
    child_authority: ManagedSequenceChildAuthorityV1 | None
    context_workspace_handle: str | None
    parent_expires_at_epoch_ms: int | None
    replayed: bool


class _PreparedContextFields(TypedDict):
    parent_sequence_id: str
    parent_revision: int
    authorization_fingerprint: str
    segment_id: str
    eligible_execution_fingerprint: str
    materialization_receipt_fingerprint: str
    context_workspace_handle: str
    context_report_id: str
    context_report_revision: int
    context_report_fingerprint: str
    canonical_prompt: str
    canonical_prompt_fingerprint: str
    task_mode: TaskMode
    duration_milliseconds: int
    frame_count: int
    profile: ProfileIdentity
    profile_fingerprint: str
    ordered_references: tuple[ReferenceAsset, ...]
    reference_registry_fingerprint: str
    native_binding_fingerprint: str
    canonical_lowering: ProductionCanonicalLoweringV1 | None
    generation_acceleration: GenerationAccelerationV1
    asset_choice_fingerprint: str | None
    canvas_parameters: CanvasParametersV1 | None


def decode_managed_sequence_result(
    value: object,
    *,
    expected_sequence_mode: TaskMode,
) -> ManagedSequenceMutationResultV1:
    """Closed result decoder with an independently known parent-mode expectation."""
    if type(expected_sequence_mode) is not TaskMode:
        raise ManagedSequenceServiceError("invalid_result_sequence_mode", 400)
    is_frame = expected_sequence_mode in {
        TaskMode.I2VA,
        TaskMode.L2VA,
        TaskMode.FL2VA,
        TaskMode.REF2VA,
    }
    fields = {
        "schema",
        "parent_sequence_id",
        "authorization_fingerprint",
        "read_authority_fingerprint",
        "state",
        "revision",
        "execution",
        "execution_fingerprint",
        "child_authority",
        "context_workspace_handle",
        "parent_expires_at_epoch_ms",
        "replayed",
    }
    if is_frame:
        fields |= {"sequence_task_mode", "failure_code"}
    wire = _closed_value(value, fields, "result")
    if wire["schema"] != (
        MANAGED_SEQUENCE_RESULT_V2_SCHEMA if is_frame else MANAGED_SEQUENCE_RESULT_SCHEMA
    ):
        raise ManagedSequenceServiceError("invalid_result_schema", 400)
    execution = None
    if wire["execution"] is not None:
        # CRITICAL: pick the key set from the schema string first and refuse every other version. A
        # continuous join's execution has four more members; reading it under the cut key set would
        # fail, and loosening the key set to "any of the two" would let a cut document carry a
        # join it never authorized.
        continuation = (
            type(wire["execution"]) is dict
            and wire["execution"].get("schema") == ELIGIBLE_SEGMENT_EXECUTION_CONTINUATION_SCHEMA
        )
        execution_wire = _closed_value(
            wire["execution"],
            {
                "schema",
                "parent_sequence_id",
                "parent_authorization_fingerprint",
                "segment_id",
                "slot_revision",
                "attempt_epoch",
                "materialization_receipt_fingerprint",
                "predecessor_terminal_fingerprint",
                "request_id",
                "job_count",
                *(
                    ("join_policy", "route", "pin_frames", "head_trim_frames")
                    if continuation
                    else ()
                ),
                *(
                    ("degraded_join_reason",)
                    if continuation
                    and type(wire["execution"]) is dict
                    and "degraded_join_reason" in wire["execution"]
                    else ()
                ),
            },
            "result_execution",
        )
        if continuation and (
            execution_wire["route"] != CONTINUATION_ROUTE
            or (
                "degraded_join_reason" in execution_wire
                and execution_wire["degraded_join_reason"] not in DEGRADED_JOIN_REASONS
            )
        ):
            raise ManagedSequenceServiceError("invalid_result_execution", 400)
        execution = EligibleSegmentExecutionV1(
            parent_sequence_id=cast(str, execution_wire["parent_sequence_id"]),
            parent_authorization_fingerprint=cast(
                str, execution_wire["parent_authorization_fingerprint"]
            ),
            segment_id=cast(str, execution_wire["segment_id"]),
            slot_revision=cast(int, execution_wire["slot_revision"]),
            attempt_epoch=cast(int, execution_wire["attempt_epoch"]),
            materialization_receipt_fingerprint=cast(
                str, execution_wire["materialization_receipt_fingerprint"]
            ),
            predecessor_terminal_fingerprint=cast(
                str | None, execution_wire["predecessor_terminal_fingerprint"]
            ),
            request_id=cast(str, execution_wire["request_id"]),
            job_count=cast(int, execution_wire["job_count"]),
            schema=cast(str, execution_wire["schema"]),
            join_policy=cast(str, execution_wire["join_policy"]) if continuation else JOIN_CUT,
            pin_frames=cast(int, execution_wire["pin_frames"]) if continuation else 0,
            head_trim_frames=cast(int, execution_wire["head_trim_frames"]) if continuation else 0,
            degraded_join_reason=cast(str | None, execution_wire.get("degraded_join_reason")),
        )
    if wire["execution_fingerprint"] != (None if execution is None else execution.fingerprint):
        raise ManagedSequenceServiceError("invalid_result_execution", 400)
    child = None
    if wire["child_authority"] is not None:
        child_wire = _closed_value(
            wire["child_authority"],
            {"schema", "run_handle", "state_fingerprint", "job_id", "transaction_id"},
            "result_child",
        )
        child = ManagedSequenceChildAuthorityV1(
            run_handle=cast(str, child_wire["run_handle"]),
            state_fingerprint=cast(str, child_wire["state_fingerprint"]),
            job_id=cast(str, child_wire["job_id"]),
            transaction_id=cast(str, child_wire["transaction_id"]),
            schema=cast(str, child_wire["schema"]),
        )
    handle, expires = wire["context_workspace_handle"], wire["parent_expires_at_epoch_ms"]
    if (
        (
            handle is not None
            and (type(handle) is not str or _CONTEXT_HANDLE.fullmatch(handle) is None)
        )
        or (expires is not None and (type(expires) is not int or not 0 <= expires <= 2**53 - 1))
        or type(wire["replayed"]) is not bool
    ):
        raise ManagedSequenceServiceError("invalid_result", 400)
    values: _MutationResultFields = dict(
        parent_sequence_id=_identifier(wire["parent_sequence_id"], "parent_sequence_id"),
        authorization_fingerprint=_fingerprint(
            wire["authorization_fingerprint"], "authorization_fingerprint"
        ),
        read_authority_fingerprint=_fingerprint(
            wire["read_authority_fingerprint"], "read_authority_fingerprint"
        ),
        state=ManagedSequenceStateV1(wire["state"]),
        revision=_revision(wire["revision"]),
        execution=execution,
        child_authority=child,
        context_workspace_handle=handle,
        parent_expires_at_epoch_ms=expires,
        replayed=wire["replayed"],
    )
    if is_frame:
        if wire["sequence_task_mode"] != expected_sequence_mode.value:
            raise ManagedSequenceServiceError("invalid_result_sequence_mode", 400)
        return ManagedSequenceMutationResultV2(
            **values,
            sequence_task_mode=expected_sequence_mode,
            failure_code=cast(str | None, wire["failure_code"]),
        )
    return ManagedSequenceMutationResultV1(**values)


@dataclass(frozen=True, slots=True)
class ManagedSequenceReadResultV1:
    status: int
    etag: str
    projection: ManagedSequenceCurrentProjectionV1 | None
    schema: str = MANAGED_SEQUENCE_READ_RESULT_SCHEMA


#: A slot in one of these states holds no live attempt, so it holds no live continuation handle.
#: ``PREPARED`` through ``ARTIFACT_VERIFIED`` are deliberately absent: those slots own handles.
_CONTINUATION_ENDED_SLOT_STATES = frozenset(
    {
        SequenceSlotStateV1.PENDING,
        SequenceSlotStateV1.ELIGIBLE,
        SequenceSlotStateV1.SUCCEEDED,
        SequenceSlotStateV1.REUSED,
        SequenceSlotStateV1.FAILED,
        SequenceSlotStateV1.INTERRUPTED,
        SequenceSlotStateV1.CANCELLED,
        SequenceSlotStateV1.UNKNOWN_OWNERSHIP,
    }
)


@dataclass(slots=True)
class _HeldMaterialization:
    claim: ManagedSegmentMaterializationClaimV1 | ManagedSegmentMaterializationClaimV2
    execution: EligibleSegmentExecutionV1 | None
    released: bool = False
    # IMPORTANT: the continuation handles issued with this prepare, kept only here and in the
    # on-demand prepared context. They are never in the slot, the execution or a fingerprint. The
    # holder is released at bind, long before the graph runs, so releasing it must NOT retire them:
    # the registry retires a slot's handles when the slot ends (``_retire_continuation_slots``).
    handles: SlotHandles | None = field(default=None, repr=False)

    def release_once(self) -> None:
        if not self.released:
            # CRITICAL: a cleanup callback may fail after its Context authority is already
            # terminal. Mark this holder first so later expiry/cancel paths cannot call the same
            # release callback twice and replace the original cleanup failure with false drift.
            self.released = True
            self.claim.release()


@dataclass(slots=True)
class _HeldStartResources:
    claim: ManagedSequenceStartResourceClaimV1
    released: bool = False
    consumed_requests: dict[str, int] = field(default_factory=dict)
    consumed_candidates: dict[str, int] = field(default_factory=dict)

    @property
    def consumed_rows(self) -> int:
        return 1 + sum(self.consumed_requests.values())

    def consume_rows(self, request_id: str, rows: int) -> None:
        if self.released:
            raise ManagedSequenceServiceError("start_resource_claim_released", 500)
        if type(rows) is not int or not 1 <= rows <= MAX_MANAGED_SEQUENCE_MUTATION_ROWS:
            raise ManagedSequenceServiceError("start_resource_consumption", 500)
        self.claim.consume(request_id, rows)
        self.consumed_requests[request_id] = rows

    def release_once(self) -> None:
        if not self.released:
            self.claim.release()
            self.released = True


@dataclass(slots=True)
class _ServiceEntry:
    source_authority: object = field(repr=False)
    sequence: ManagedSequenceV1
    read_authority_fingerprint: str
    production_workspace_handle: str | None = None
    held_materialization: _HeldMaterialization | None = None
    bound_child_binding: ManagedChildBindingClaimV1 | None = None
    pending_child_compensation: bool = False
    bound_child_cleanup_completed: bool = False
    start_resources: _HeldStartResources | None = None
    parent_expires_at_epoch_ms: int | None = None
    media_binding_fingerprint: str | None = None
    #: The claimed video segment 1 continues, kept while the sequence lives. Its tail is read
    #: again at every preparation of segment 1.
    opening_source: OpeningVideoSourceV1 | None = field(default=None, repr=False)
    # The lowest revision a Cancel may name: every publication from it up to the current revision
    # was a server-side settlement. Set by `__setattr__`, never passed in.
    client_revision_floor: int = field(init=False, repr=False, compare=False)

    def __setattr__(self, name: str, value: object) -> None:
        # CRITICAL: any write of ``sequence`` is a client-mutation publication unless it goes
        # through `publish_settlement`, and it moves the floor up to the new revision. The default
        # is deliberately the closed one: a site nobody classified can never widen what a Cancel
        # may skip. A Cancel may skip only server-side settlement publications; never widen this
        # to other mutations or to client-mutation publications, or a Cancel from a stale tab
        # would cancel a state its user never saw.
        object.__setattr__(self, name, value)
        if name == "sequence":
            published = cast(ManagedSequenceV1, value)
            object.__setattr__(self, "client_revision_floor", published.revision)

    def publish_settlement(self, candidate: ManagedSequenceV1) -> None:
        """Publish a change the service made on its own: the lease expiry or a child settlement.

        The floor stays where it was, so a client that held a revision before this publication can
        still Cancel; see `__setattr__` for why every other write closes that door.
        """

        floor = self.client_revision_floor
        self.sequence = candidate
        object.__setattr__(self, "client_revision_floor", floor)

    def holds_revision_a_cancel_may_use(self, revision: int) -> bool:
        return self.client_revision_floor <= revision <= self.sequence.revision


@dataclass(frozen=True, slots=True)
class _ReplayRow:
    digest: str
    result: ManagedSequenceMutationResultV1


class ManagedSequenceLeaseTransitionService:
    """The sole owner of M26 parent/child expiry transitions."""

    def __init__(self, parent: ManagedSequenceService) -> None:
        self._parent = parent
        self._child_transition: (
            Callable[[ManagedSequenceV1, ManagedSequenceV1, float], None] | None
        ) = None
        self._child_holds_host_prompt: Callable[[str], bool] | None = None

    def bind_child_prompt_probe(self, probe: Callable[[str], bool]) -> None:
        """Bind the child owner's answer to "may the host hold this child's prompt?".

        Optional: without it nothing is settled and every unknown-ownership child stays retained
        as host-owned, which is the conservative behaviour.
        """

        if not callable(probe):
            raise ValueError("managed sequence child prompt probe is invalid")
        if self._child_holds_host_prompt is not None and self._child_holds_host_prompt is not probe:
            raise ValueError("managed sequence child prompt probe is already bound")
        self._child_holds_host_prompt = probe

    def given_up_children(self, sequence: ManagedSequenceV1) -> frozenset[str]:
        """The active segment when its child owner has given up on the child, else nothing.

        Two parent views qualify for the question: a slot that holds unknown ownership (recorded
        prompt id or not), and a host-owned slot (submitted, running or verified) of a cancelled
        parent, whose lease no longer expires. Any other parent is never asked, so a live or
        paused parent keeps its segment until its own transition publishes the unknown slot.

        CRITICAL: the parent's own view of the prompt id, missing or recorded, is not enough. The
        coordinator can have recorded the submission before the parent did (an ambiguous parent
        acknowledgement), and a recorded prompt can still run inside the child's bounded wait.
        Releasing such a child would drop the only authority able to accept the host's result, so
        the child owner has the last word, and the answer is "held" whenever it cannot rule the
        host out.
        """

        probe = self._child_holds_host_prompt
        active_id = sequence.active_segment_id
        if probe is None or active_id is None:
            return frozenset()
        slot = next((row for row in sequence.slots if row.segment_id == active_id), None)
        if slot is None or slot.child_run_handle is None:
            return frozenset()
        if not settleable_unknown_slot(slot):
            # CRITICAL: a host-owned slot of a cancelled parent is asked about only after the
            # parent's own bounded wait is over. The child owner also answers "not held" as soon as
            # it has observed the host's terminal, and that is the moment a legitimate terminal
            # report is on its way to the parent: settling then (on a read, a repeat Cancel or a
            # replacement authorize) would turn the slot into unknown and the report would be
            # refused with `invalid_child_transition`, a verified artifact included. Never ask
            # earlier, and never fold this into the unknown-slot case above, which the parent has
            # already given up.
            lease = sequence.lease
            deadline = (
                None
                if lease is None
                else lease.active_deadline
                if lease.active_deadline is not None
                else lease.absolute_deadline
            )
            if (
                sequence.state is not ManagedSequenceStateV1.CANCELLED
                or slot.state
                not in {
                    SequenceSlotStateV1.SUBMITTED,
                    SequenceSlotStateV1.RUNNING,
                    SequenceSlotStateV1.ARTIFACT_VERIFIED,
                }
                or deadline is None
                or self._parent._clock() <= deadline
            ):
                return frozenset()
        return frozenset() if probe(slot.child_run_handle) else frozenset({active_id})

    def bind_child_transition(
        self,
        transition: Callable[[ManagedSequenceV1, ManagedSequenceV1, float], None],
    ) -> None:
        if not callable(transition):
            raise ValueError("managed sequence lease child transition is invalid")
        if self._child_transition is not None and self._child_transition is not transition:
            raise ValueError("managed sequence lease child transition is already bound")
        self._child_transition = transition

    def apply(
        self,
        parent_sequence_id: str,
        authorization_fingerprint: str,
        *,
        expected_revision: int,
        now: float | None = None,
    ) -> ManagedSequenceMutationResultV1:
        return self._parent._expire_lease_transaction(
            parent_sequence_id,
            authorization_fingerprint,
            expected_revision=expected_revision,
            now=now,
            child_transition=self._child_transition,
        )

    def apply_pending(self, parent_sequence_id: str, now: float) -> None:
        self._parent._expire_pending_lease_transaction(
            parent_sequence_id,
            now=now,
            child_transition=self._child_transition,
        )

    def settle_child(
        self,
        before: ManagedSequenceV1,
        candidate: ManagedSequenceV1,
        observed: float,
    ) -> None:
        """Release the child of a parent transition that gives up a slot its child owner gave up."""

        transition = self._child_transition
        if transition is None:
            raise ManagedSequenceServiceError("lease_child_authority_unavailable", 409)
        try:
            transition(before, candidate, observed)
        except ManagedSequenceServiceError:
            raise
        except Exception as exc:
            raise ManagedSequenceServiceError("lease_child_transition_failed", 503) from exc


# IMPORTANT: the closed visual recipes as the ordered reference ids a frozen materialization
# receipt carries. This is the cheap authorize-time projection of the one closed table that Start
# verifies by (asset id, kind); it must stay derived from that table and never be retyped, or the
# two gates would admit different sets.
_VISUAL_RECIPE_REFERENCE_IDS = frozenset(
    tuple(asset_id for asset_id, _kind in shape) for shape in _VISUAL_LOWERING_SETS
)


def build_managed_sequence_authorization(
    authority: ProductionAutomaticPlanAuthorityV2,
    *,
    sequence_id: str,
    generation_plan_fingerprint: str,
    compiler_fingerprint: str,
    host_capability_fingerprint: str,
    generation_acceleration: GenerationAccelerationV1,
    asset_choice_fingerprint: str | None = None,
    canvas_parameters: CanvasParametersV1 | None = None,
) -> ManagedSequenceAuthorizationV1:
    """Translate exactly one retained authority into a content-free parent."""

    if type(authority) is not ProductionAutomaticPlanAuthorityV2:
        raise ManagedSequenceServiceError("automatic_plan_semantic_authority_stale", 409)
    # CRITICAL: a plan whose card is still to be made has no runnable form. Its materialized
    # segments are the text ones, so authorizing it would run the film without the reference the
    # user was offered, and nothing would say so.
    if isinstance(authority.proposal, SegmentationProposalV3):
        try:
            authority.proposal.execution.require_authorizable()
        except SequenceExecutionError as error:
            raise ManagedSequenceServiceError(error.code, 409) from None
    unsupported_holds = tuple(
        hold
        for hold in authority.start_hold_codes
        if hold is not ProposalBlockerCodeV1.MANAGED_EXECUTION_QUALIFICATION_PENDING
    )
    if unsupported_holds:
        raise ManagedSequenceServiceError("production_start_hold", 409)
    manifests = derive_segment_manifests(authority.workspace)
    cut_by_successor = {row.successor_segment_id: row for row in authority.cut_boundary_receipts}
    segments: list[ManagedSequenceSegmentAuthorizationV1] = []
    # The segments as they run: a film with an adopted still is authorized as its Ref2VA children.
    executed = tuple(
        executed_segment(authority.proposal, row) for row in authority.proposal.segments
    )
    for index, (manifest, proposal, receipt) in enumerate(
        zip(
            manifests,
            executed,
            authority.materialization_receipts,
            strict=True,
        )
    ):
        if receipt.capability_fingerprint != host_capability_fingerprint:
            raise ManagedSequenceServiceError("authorization_drift", 409)
        # CRITICAL: a Ref2VA parent is authorized only for a closed visual recipe. Start verifies
        # and retains the concrete reference sources for exactly those sets and nothing else, so
        # a parent outside them would reach a binding-free Start and skip that verification
        # before every segment. Refuse it here, before any parent or read authority exists.
        # Readiness holds such a plan (qualification_host_bindings_unavailable,
        # qualification_composition_unqualified, native_source_structure_unrecognized,
        # qualification_segment_hard_constrained, qualification_segment_intent_graph_subjects or
        # qualification_segment_prompt_too_long), so only a non-browser caller can reach it.
        if (
            proposal.task_mode is TaskMode.REF2VA
            and receipt.ordered_reference_ids not in _VISUAL_RECIPE_REFERENCE_IDS
        ):
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        predecessor = None if index == 0 else authority.reconstruction_order[index - 1]
        cut = None if predecessor is None else cut_by_successor.get(proposal.segment_id)
        if predecessor is not None and (cut is None or cut.predecessor_segment_id != predecessor):
            raise ManagedSequenceServiceError("production_cut_drift", 409)
        # CRITICAL: the boundary receipt must be of the join the proposal says. A cut receipt in
        # front of a continuous segment would authorize it with no predecessor pair, and a
        # continuation receipt in front of a cut would demand a pair that is never retained.
        if cut is not None and cut.join_policy != proposal.join_policy:
            raise ManagedSequenceServiceError("production_cut_drift", 409)
        segments.append(
            ManagedSequenceSegmentAuthorizationV1(
                segment_id=proposal.segment_id,
                ordinal=proposal.ordinal,
                task_mode=proposal.task_mode,
                duration_milliseconds=receipt.duration_milliseconds,
                frame_count=receipt.frame_count,
                manifest_fingerprint=manifest.fingerprint,
                materialization_receipt_fingerprint=receipt.fingerprint,
                local_prompt_fingerprint=receipt.local_prompt_fingerprint,
                intent_graph_fingerprint=receipt.intent_graph_fingerprint,
                profile_fingerprint=receipt.profile_fingerprint,
                capability_fingerprint=receipt.capability_fingerprint,
                predecessor_segment_id=predecessor,
                predecessor_cut_receipt_fingerprint=(None if cut is None else cut.fingerprint),
                join_policy=proposal.join_policy,
                pin_frames=proposal.pin_frames,
                head_trim_frames=proposal.head_trim_frames,
            )
        )
    # The record must name exactly the groups these segments run. The browser decides it before the
    # segments exist here, so a mismatch is its request's fault and is answered as one.
    if generation_acceleration.groups != mode_groups(row.task_mode for row in segments):
        raise ManagedSequenceServiceError("generation_acceleration", 422)
    return ManagedSequenceAuthorizationV1(
        sequence_id=sequence_id,
        workspace_id=authority.workspace.workspace_id,
        workspace_revision=authority.workspace.revision,
        workspace_fingerprint=authority.workspace.fingerprint,
        production_plan_fingerprint=authority.fingerprint,
        proposal_fingerprint=authority.proposal.fingerprint,
        generation_plan_fingerprint=_fingerprint(
            generation_plan_fingerprint, "generation_plan_fingerprint"
        ),
        compiler_fingerprint=_fingerprint(compiler_fingerprint, "compiler_fingerprint"),
        generation_acceleration=generation_acceleration,
        host_capability_fingerprint=_fingerprint(
            host_capability_fingerprint, "host_capability_fingerprint"
        ),
        segments=tuple(segments),
        asset_choice_fingerprint=asset_choice_fingerprint,
        canvas_parameters=canvas_parameters,
        # The plan's, never a request's. The row rule and this member agree or the parent is
        # refused: a joined segment 1 exists exactly with a video to continue.
        opening_source_fingerprint=authority.proposal.opening_source_fingerprint,
    )


class ManagedModeQualificationRegistry:
    """One process-local current supplied-host qualification; never browser writable."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] = time.monotonic,
        producer: object | None = None,
    ) -> None:
        if not callable(clock):
            raise ValueError("qualification registry clock is invalid")
        self._clock = clock
        self._current: ManagedQualification | None = None
        self._lock = threading.RLock()
        self._producer = producer
        self._readiness_lock = threading.Lock()
        self._selectors: dict[str, object] | None = None
        self._readiness_requests: dict[str, tuple[str, str | None, float]] = {}

    def readiness(self, action: dict[str, object]) -> dict[str, object]:
        from .comfyui_production_workspace import ProductionWorkbenchError

        # CRITICAL: reserve the request before any observation. Otherwise a simultaneous replay
        # can publish a held result over the first caller's success or reacquire its deadline.
        if not self._readiness_lock.acquire(blocking=False):
            raise ProductionWorkbenchError("qualification_busy", 423)
        try:
            return self._readiness(action)
        finally:
            self._readiness_lock.release()

    def _readiness(self, action: dict[str, object]) -> dict[str, object]:
        from .comfyui_production_workspace import ProductionWorkbenchError
        from .managed_mode_qualification import ManagedQualificationProducer

        if type(self._producer) is not ManagedQualificationProducer:
            raise ProductionWorkbenchError("qualification_producer_unavailable", 503)
        payload = cast(dict[str, object], action["payload"])
        request_id = str(action["request_id"])
        digest = canonical_fingerprint(action)
        selectors = {
            key: value for key, value in payload.items() if key != "qualification_fingerprint"
        }
        with self._lock:
            now = self._now()
            self._readiness_requests = {
                key: value for key, value in self._readiness_requests.items() if value[2] > now
            }
            replay = self._readiness_requests.get(request_id)
            if replay is not None and replay[0] != digest:
                raise ProductionWorkbenchError("request_id_conflict", 409)
            if replay is None and len(self._readiness_requests) >= 256:
                raise ProductionWorkbenchError("qualification_request_capacity", 413)
            current = self._current
        requested = payload.get("qualification_fingerprint")
        if replay is not None:
            requested = replay[1]
        result = None
        reason = "qualification_unavailable"
        if requested is not None:
            if selectors == self._selectors:
                result = self.claim(str(requested))
        elif replay is None and action["action"] == "prepare_managed_readiness":
            try:
                result = self._producer.observe(
                    workspace_handle=str(selectors["workspace_handle"]),
                    expected_workspace_revision=cast(int, selectors["expected_workspace_revision"]),
                    expected_workspace_fingerprint=str(selectors["expected_workspace_fingerprint"]),
                    expected_plan_fingerprint=str(selectors["expected_plan_fingerprint"]),
                )
                with self._producer.guard_current(
                    result,
                    workspace_handle=str(selectors["workspace_handle"]),
                    expected_workspace_revision=cast(int, selectors["expected_workspace_revision"]),
                    expected_workspace_fingerprint=str(selectors["expected_workspace_fingerprint"]),
                    expected_plan_fingerprint=str(selectors["expected_plan_fingerprint"]),
                ):
                    with self._lock:
                        if self._current is not current:
                            raise ProductionWorkbenchError("qualification_changed", 409)
                        self._current = result
                        self._selectors = selectors
            except ProductionWorkbenchError as error:
                result = None
                reason = error.code
                with self._lock:
                    if self._current is current:
                        self._current = None
                        self._selectors = None
        with self._lock:
            if replay is None:
                self._readiness_requests[request_id] = (
                    digest,
                    None if result is None else result.fingerprint,
                    now + 900,
                )
        return {
            "schema": "h3.context.managed_readiness.v1",
            "request_id": request_id,
            "status": "held" if result is None else "ready",
            "reason": reason if result is None else "qualified",
            "qualification_fingerprint": None if result is None else result.fingerprint,
            "qualification": None if result is None else result.to_wire(),
        }

    def _now(self) -> float:
        value = self._clock()
        if (
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or not math.isfinite(float(value))
            or float(value) < 0
        ):
            raise ManagedSequenceServiceError("qualification_clock", 500)
        return float(value)

    def publish(self, qualification: ManagedModeQualificationV1) -> str:
        if type(qualification) is not ManagedModeQualificationV1:
            raise ManagedSequenceServiceError("qualification_type", 400)
        with self._lock:
            now = self._now()
            if qualification.observed_at > now:
                raise ManagedSequenceServiceError("qualification_observed_in_future", 409)
            if qualification.expires_at <= now:
                raise ManagedSequenceServiceError("qualification_expired", 409)
            current = self._current
            if current is not None:
                if current.fingerprint == qualification.fingerprint:
                    return current.fingerprint
                if current.expires_at > now and qualification.observed_at < current.observed_at:
                    raise ManagedSequenceServiceError("qualification_stale", 409)
            self._current = qualification
            return qualification.fingerprint

    @contextmanager
    def guard(self, qualification: ManagedProducerQualification) -> Iterator[None]:
        from .managed_mode_qualification import ManagedQualificationProducer

        with self._lock:
            selectors = self._selectors
            if self._current is not qualification:
                raise ManagedSequenceServiceError("qualification_claim_drift", 409)
        if type(self._producer) is not ManagedQualificationProducer or selectors is None:
            raise ManagedSequenceServiceError("qualification_claim_drift", 409)
        # The parent already holds its lock. Order is parent -> Production -> qualification;
        # no qualification operation may call into a parent while holding either registry lock.
        try:
            with self._producer.guard_current(
                qualification,
                workspace_handle=str(selectors["workspace_handle"]),
                expected_workspace_revision=cast(int, selectors["expected_workspace_revision"]),
                expected_workspace_fingerprint=str(selectors["expected_workspace_fingerprint"]),
                expected_plan_fingerprint=str(selectors["expected_plan_fingerprint"]),
            ):
                with self._lock:
                    if self._current is not qualification:
                        raise ManagedSequenceServiceError("qualification_claim_drift", 409)
                    yield
        except ManagedSequenceServiceError:
            raise
        except Exception:
            raise ManagedSequenceServiceError("qualification_claim_drift", 409) from None

    def claim(self, fingerprint: str) -> ManagedQualification | None:
        _fingerprint(fingerprint, "qualification_fingerprint")
        with self._lock:
            now = self._now()
            current = self._current
            if current is None:
                return None
            if current.expires_at <= now:
                self._current = None
                return None
            if current.fingerprint != fingerprint:
                return None
            selectors = self._selectors
        if is_producer_qualification(current):
            from .managed_mode_qualification import ManagedQualificationProducer

            if type(self._producer) is not ManagedQualificationProducer or selectors is None:
                return None
            try:
                self._producer.observe(
                    workspace_handle=str(selectors["workspace_handle"]),
                    expected_workspace_revision=cast(int, selectors["expected_workspace_revision"]),
                    expected_workspace_fingerprint=str(selectors["expected_workspace_fingerprint"]),
                    expected_plan_fingerprint=str(selectors["expected_plan_fingerprint"]),
                    previous=current,
                )
            except Exception:
                with self._lock:
                    if self._current is current:
                        self._current = None
                        self._selectors = None
                return None
        elif self._producer is not None:
            return None
        with self._lock:
            return (
                current if self._current is current and current.expires_at > self._now() else None
            )


class OpeningTailWindow(Protocol):
    """The last 39 pictures and the sound of the opening video, in the tail store's layout."""

    @property
    def width(self) -> int: ...
    @property
    def height(self) -> int: ...
    @property
    def frames(self) -> bytes: ...
    @property
    def pcm(self) -> bytes: ...
    @property
    def channels(self) -> int: ...


class OpeningTailError(RuntimeError):
    """The opening video's end could not be read; a retry may cure it."""


#: Reads the claimed video's last pictures, filling the canvas size when one is given.
OpeningTailReader = Callable[["OpeningVideoSourceV1", "tuple[int, int] | None"], OpeningTailWindow]


class _VideoSourceClaimant(Protocol):
    """The part of the video claim the service uses: it never reads the file through it."""

    def __call__(self, value: object, *, locator: str) -> InputVideoIdentityReceipt: ...


class ManagedSequenceProductionRegistry(Protocol):
    def claim_automatic_plan_authority(
        self,
        handle: str,
        *,
        expected_workspace_revision: int,
        expected_workspace_fingerprint: str,
        expected_plan_fingerprint: str,
    ) -> object: ...


class ManagedSequenceService:
    """Single-parent service; no method owns a host write or queue transport."""

    def __init__(
        self,
        *,
        production_registry: ManagedSequenceProductionRegistry,
        materialize_segment: Callable[
            ...,
            ManagedSegmentMaterializationClaimV1 | ManagedSegmentMaterializationClaimV2,
        ]
        | None = None,
        bind_child: Callable[[ManagedChildBindingRequestV1], ManagedChildBindingClaimV1]
        | None = None,
        reserve_start_resources: Callable[
            [ManagedSequenceStartResourceRequestV1],
            ManagedSequenceStartResourceClaimV1,
        ]
        | None = None,
        authorization_builder: Callable[..., ManagedSequenceAuthorizationV1] = (
            build_managed_sequence_authorization
        ),
        # CRITICAL: token_urlsafe may begin with '-' or '_', while identifiers require an
        # alphanumeric first character. Prefix the default without stripping random token bits.
        token_factory: Callable[[], str] = lambda: f"read.{secrets.token_urlsafe(40)}",
        clock: Callable[[], float] = time.monotonic,
        epoch_clock_ms: Callable[[], int] = lambda: time.time_ns() // 1_000_000,
        qualification_guard: Callable[[ManagedProducerQualification], AbstractContextManager[None]]
        | None = None,
        publish_completion: Callable[[object, str, ManagedSequenceV1], None] | None = None,
        continuation: SequenceContinuationRegistry | None = None,
        read_opening_tail: OpeningTailReader | None = None,
    ) -> None:
        claim = getattr(production_registry, "claim_automatic_plan_authority", None)
        if not callable(claim):
            raise ValueError("production registry is invalid")
        if (
            not callable(authorization_builder)
            or not callable(token_factory)
            or not callable(clock)
            or not callable(epoch_clock_ms)
            or (reserve_start_resources is not None and not callable(reserve_start_resources))
        ):
            raise ValueError("managed sequence service dependency is invalid")
        self._production_registry = production_registry
        self._materialize_segment = materialize_segment
        self._bind_child = bind_child
        self._reserve_start_resources = reserve_start_resources
        self._authorization_builder = authorization_builder
        self._token_factory = token_factory
        self._clock = clock
        self._epoch_clock_ms = epoch_clock_ms
        self._qualification_guard = qualification_guard
        self._publish_completion = publish_completion
        # The process's one continuation authority (handles and the tail store beside them). It is
        # absent for a service that never joins; a plan with a continuous join then fails closed.
        self._continuation = continuation
        self._read_opening_tail = read_opening_tail
        self._media_source_claimant = claim_input_geometry_source
        self._video_source_claimant: _VideoSourceClaimant = claim_input_video_source
        self._stills = build_host_reference_still_store()
        self._sequence_media = RetainedSequenceMediaBindings(clock=clock)
        self._entry: _ServiceEntry | None = None
        self._ledger: OrderedDict[str, _ReplayRow] = OrderedDict()
        self._lock = threading.RLock()
        self._lease_transition_owner = ManagedSequenceLeaseTransitionService(self)

    def _new_parent_id(self) -> str:
        value = f"managed.{self._token_factory()}"
        return _identifier(value, "generated_parent_sequence_id")

    def _epoch_now_ms(self) -> int:
        value = self._epoch_clock_ms()
        if type(value) is not int or not 0 <= value <= (2**53 - 1):
            raise ManagedSequenceServiceError("epoch_clock", 500)
        return value

    def _read_authority(self, sequence: ManagedSequenceV1) -> str:
        return canonical_fingerprint(
            {
                "schema": "h3.context.managed_sequence_read_authority.v1",
                "parent_sequence_id": sequence.authorization.sequence_id,
                "authorization_fingerprint": sequence.authorization.fingerprint,
                "nonce": _identifier(self._token_factory(), "read_authority_nonce"),
            }
        )

    def _request_digest(self, action: str, wire: dict[str, object]) -> str:
        return canonical_fingerprint(
            {
                "schema": MANAGED_SEQUENCE_ACTION_SCHEMA,
                "action": action,
                "payload": wire,
            }
        )

    def _replay(self, request_id: str, digest: str) -> ManagedSequenceMutationResultV1 | None:
        row = self._ledger.get(request_id)
        if row is None:
            return None
        if row.digest != digest:
            raise ManagedSequenceServiceError("request_id_conflict", 409)
        self._ledger.move_to_end(request_id)
        return replace(row.result, replayed=True)

    def _replay_authorize(
        self, request_id: str, digest: str
    ) -> ManagedSequenceMutationResultV1 | None:
        """Replay an authorize answer only while the parent it names is still live.

        CRITICAL: the client derives the authorize request id from the plan alone, so the same
        plan sends the same id and body again after a Cancel or a finished film. A row whose parent
        is cancelled, succeeded or already replaced must not be replayed: the replay hands back a
        dead parent, the Start under it reuses the first Start's id with a fresh qualification and
        answers `request_id_conflict`, and the panel keeps that dead parent. Such a row is left
        for the new authorization to replace. A different body under the same id still conflicts
        in every state (the digest check runs first), and Start, Cancel and every other action
        keep their replays unchanged; never widen this to them, and never replay a paused parent
        away: a reloaded page re-adopts its live parent through this very replay.
        """

        row = self._ledger.get(request_id)
        if row is None:
            return None
        if row.digest != digest:
            raise ManagedSequenceServiceError("request_id_conflict", 409)
        entry = self._entry
        if (
            entry is None
            or entry.sequence.authorization.sequence_id != row.result.parent_sequence_id
            or entry.sequence.state
            in {ManagedSequenceStateV1.CANCELLED, ManagedSequenceStateV1.SUCCEEDED}
        ):
            return None
        return self._replay(request_id, digest)

    def _publish(
        self,
        request_id: str,
        digest: str,
        result: ManagedSequenceMutationResultV1,
    ) -> None:
        self._validate_publication(result)
        self._ledger[request_id] = _ReplayRow(digest, result)
        if result.state in {ManagedSequenceStateV1.CANCELLED, ManagedSequenceStateV1.SUCCEEDED}:
            self._sequence_media.release(result.parent_sequence_id)
            # A finished or cancelled sequence keeps no handle and no tail: both deletions are the
            # terminal event of the store contract, and neither can wait for the TTL.
            self._release_continuation(result.parent_sequence_id)

    def _release_continuation(self, parent_sequence_id: str) -> None:
        """Retire every handle and delete every tail of one sequence (terminal, cancel, replace)."""

        registry = self._continuation
        if registry is not None:
            registry.release_sequence(parent_sequence_id)

    def _observe_degraded_join(self, entry: _ServiceEntry, segment_id: str) -> str | None:
        """The reason a joined slot runs as its cut at this prepare, or ``None`` (F18, C-1).

        Only the server's own handle store decides: the predecessor's tail for this boundary is
        expired or missing now. A live tail, a cut row, a host without continuation and an unknown
        segment are never degraded here; those go on to the refusals they always had.
        """

        registry = self._continuation
        if registry is None:
            return None
        row = next(
            (
                item
                for item in entry.sequence.authorization.segments
                if item.segment_id == segment_id
            ),
            None,
        )
        if row is None or row.join_policy != JOIN_CONTINUATION_V1 or row.ordinal < 2:
            return None
        reason = registry.store.live_status(
            entry.sequence.authorization.sequence_id, row.ordinal - 1
        )
        return reason if reason in DEGRADED_JOIN_REASONS else None

    @staticmethod
    def _degraded_record(
        entry: _ServiceEntry, segment_id: str, reason: str
    ) -> DegradedJoinRecordV1 | None:
        if type(entry.source_authority) is not ProductionAutomaticPlanAuthorityV2:
            return None
        try:
            return derive_degraded_join_record(entry.source_authority, segment_id, reason)
        except ProductionImportError:
            return None

    def _degraded_claim_matches(
        self,
        entry: _ServiceEntry,
        row: ManagedSequenceSegmentAuthorizationV1,
        claim: ManagedSegmentMaterializationClaimV1 | ManagedSegmentMaterializationClaimV2,
        reason: str,
    ) -> bool:
        """The held claim is the cut this server derives from the retained proposal (F18).

        Everything but the prompt equals the authorized row: the segment, the mode, the length, the
        profile and the capability. The prompt is the cut render, never the joined one.
        """

        # IMPORTANT: equality with the derived cut is the whole check. Do not also require the cut
        # prompt to differ from the joined one: a segment with no timed event inside it renders the
        # same text both ways (the last segment of a two-shot join does), and running that text is
        # running the cut. Requiring a difference refused every such degrade.
        record = self._degraded_record(entry, row.segment_id, reason)
        if record is None or type(claim) is not ManagedSegmentMaterializationClaimV2:
            return False
        receipt = claim.receipt
        return (
            receipt.segment_id == row.segment_id
            and receipt.task_mode is row.task_mode
            and receipt.duration_milliseconds == row.duration_milliseconds
            and receipt.frame_count == row.frame_count
            and receipt.profile_fingerprint == row.profile_fingerprint
            and receipt.capability_fingerprint == row.capability_fingerprint
            and receipt.local_prompt_fingerprint == record.cut_prompt_fingerprint
            and receipt.frame_count == record.cut_frame_count
        )

    def _degraded_prompt_runs_the_cut(
        self,
        entry: _ServiceEntry,
        execution: EligibleSegmentExecutionV1,
        prompt: str,
        receipt: SegmentContextMaterializationReceiptV1,
    ) -> bool:
        """The bytes handed to the host for a degraded slot are the derived cut (REPLY-1517, 3)."""

        reason = execution.degraded_join_reason
        record = (
            None if reason is None else self._degraded_record(entry, execution.segment_id, reason)
        )
        return (
            record is not None
            and fingerprint_prompt_text(prompt) == record.cut_prompt_fingerprint
            and receipt.frame_count == record.cut_frame_count
        )

    def _issue_continuation_handles(
        self,
        entry: _ServiceEntry,
        segment_id: str,
        execution: EligibleSegmentExecutionV1,
    ) -> SlotHandles | None:
        """The handles one prepared slot needs, or the typed refusal that says it cannot run.

        A slot needs a ``consume`` handle when it is joined to its predecessor and a ``capture``
        handle when it is joined to its successor or is itself joined (the Finish node trims the
        pin). A cut slot with a cut successor needs none and gets ``None``. Every refusal here comes
        at ``prepare``, before a generation is spent: a missing or expired predecessor tail, a tail
        larger than the store's entry bound, and a full registry. Which refusal the shell turns into
        a cut is ````'s rule; this method only refuses.
        """

        segments = entry.sequence.authorization.segments
        index = next(i for i, row in enumerate(segments) if row.segment_id == segment_id)
        row = segments[index]
        following = segments[index + 1] if index + 1 < len(segments) else None
        # A degraded slot (F18) runs as its cut: no pin, no consume handle, and a capture handle
        # only when its own successor is joined.
        pinned = row.join_policy == JOIN_CONTINUATION_V1 and execution.degraded_join_reason is None
        record_tail = following is not None and following.join_policy == JOIN_CONTINUATION_V1
        if not pinned and not record_tail:
            return None
        registry = self._continuation
        if registry is None:
            raise ManagedSequenceServiceError("continuation_unavailable", 503)
        seconds, remainder = divmod(row.duration_milliseconds, 1000)
        if remainder != 0:
            raise ManagedSequenceServiceError("continuation_shape", 422)
        lease = entry.sequence.lease
        if lease is None:
            # Only a started sequence prepares a slot; never issue a handle without an end.
            raise ManagedSequenceServiceError("lease_unavailable", 409)
        try:
            if (
                record_tail
                and tail_entry_bytes(
                    CONTEXT_CANVAS_WIDTH, CONTEXT_CANVAS_HEIGHT, CONTEXT_CANVAS_AUDIO_CHANNELS
                )
                > MAX_TAIL_ENTRY_BYTES
            ):
                raise SequenceContinuationError("continuation_entry_too_large")
            return registry.issue_slot_handles(
                sequence_id=entry.sequence.authorization.sequence_id,
                ordinal=row.ordinal,
                attempt_epoch=execution.attempt_epoch,
                predecessor_terminal_fingerprint=execution.predecessor_terminal_fingerprint,
                shown_seconds=seconds,
                width=CONTEXT_CANVAS_WIDTH,
                height=CONTEXT_CANVAS_HEIGHT,
                pinned=pinned,
                record_tail=record_tail,
                # CRITICAL: the Finish node redeems the capture handle at the very end of the
                # generation, so a handle that lives as long as the sequence's idle lease loses
                # every result of a slow machine, on every retry. The end of its slot is what
                # retires a handle early (`_retire_continuation_slots`), not a short clock.
                expires_at=lease.absolute_deadline,
                # A joined segment 1 pins the video's tail, kept under ordinal 0.
                opening=pinned and row.ordinal == 1,
            )
        except SequenceContinuationError as exc:
            status = 503 if exc.code == "handle_capacity" else 409
            raise ManagedSequenceServiceError(exc.code, status, exc.reason) from exc

    def _retire_continuation_slots(self, sequence: ManagedSequenceV1) -> None:
        """Retire the handles of every slot that has ended or was rolled back to be prepared again.

        CRITICAL: a prepared slot's handles outlive its held Context (released at bind, long before
        the graph runs), so the slot's own state is what ends them. A retired handle redeems
        nothing: a saved workflow of an ended or retried attempt never reaches a tail. The tails
        themselves are not touched here; slot N+1 still needs the one slot N stored.
        """

        registry = self._continuation
        if registry is None:
            return
        for slot in sequence.slots:
            if slot.state in _CONTINUATION_ENDED_SLOT_STATES:
                registry.retire_slot(sequence.authorization.sequence_id, slot.ordinal)

    def _validate_publication(self, result: ManagedSequenceMutationResultV1) -> None:
        if len(canonical_bytes(result.to_wire())) > MAX_MANAGED_PREPARED_CONTEXT_BYTES:
            raise ManagedSequenceServiceError("response_size", 500)
        if len(self._ledger) >= MAX_MANAGED_SEQUENCE_MUTATION_ROWS:
            raise ManagedSequenceServiceError("request_capacity", 503)

    @staticmethod
    def _result(
        entry: _ServiceEntry,
        *,
        execution: EligibleSegmentExecutionV1 | None = None,
        child_authority: ManagedSequenceChildAuthorityV1 | None = None,
        context_workspace_handle: str | None = None,
        failure_code: str | None = None,
    ) -> ManagedSequenceMutationResultV1:
        sequence = entry.sequence
        modes = {row.task_mode for row in sequence.authorization.segments}
        mode = (
            TaskMode.FL2VA
            if TaskMode.FL2VA in modes or {TaskMode.I2VA, TaskMode.L2VA} <= modes
            else TaskMode.I2VA
            if TaskMode.I2VA in modes
            else TaskMode.L2VA
            if TaskMode.L2VA in modes
            # A Ref2VA parent answers the typed result from its first read, so the shape never
            # changes between authorization and Start; frame modes keep priority in a mixed set.
            else TaskMode.REF2VA
            if TaskMode.REF2VA in modes
            else TaskMode.T2VA
        )
        values: _MutationResultFields = dict(
            parent_sequence_id=sequence.authorization.sequence_id,
            authorization_fingerprint=sequence.authorization.fingerprint,
            read_authority_fingerprint=entry.read_authority_fingerprint,
            state=sequence.state,
            revision=sequence.revision,
            execution=execution,
            child_authority=child_authority,
            context_workspace_handle=context_workspace_handle,
            parent_expires_at_epoch_ms=entry.parent_expires_at_epoch_ms,
            replayed=False,
        )
        if mode is not TaskMode.T2VA:
            return ManagedSequenceMutationResultV2(
                **values, sequence_task_mode=mode, failure_code=failure_code
            )
        return ManagedSequenceMutationResultV1(**values)

    def _current(
        self,
        parent_sequence_id: str,
        authorization_fingerprint: str,
        expected_revision: int,
        *,
        cancel_skips_settlements: bool = False,
    ) -> _ServiceEntry:
        entry = self._entry
        if entry is None or entry.sequence.authorization.sequence_id != parent_sequence_id:
            raise ManagedSequenceServiceError("parent_sequence_unavailable", 404)
        if entry.sequence.authorization.fingerprint != authorization_fingerprint:
            raise ManagedSequenceServiceError("authorization_drift", 409)
        if entry.sequence.revision != expected_revision and not (
            cancel_skips_settlements and entry.holds_revision_a_cancel_may_use(expected_revision)
        ):
            raise ManagedSequenceServiceError("stale_parent", 409)
        return entry

    @staticmethod
    def _translate(exc: ManagedSequenceError) -> ManagedSequenceServiceError:
        status = 422 if exc.code.startswith("invalid_") else 409
        return ManagedSequenceServiceError(exc.code, status)

    def _expire_before_mutation(
        self, entry: _ServiceEntry, *, continue_past_published_expiry: bool = False
    ) -> None:
        if entry.sequence.lease is None:
            return
        observed = self._clock()
        try:
            candidate = expire_managed_sequence_lease(
                entry.sequence,
                expected_revision=entry.sequence.revision,
                now=observed,
                given_up_children=self._lease_transition_owner.given_up_children(entry.sequence),
            )
        except ManagedSequenceError as exc:
            if exc.code == "lease_active":
                return
            raise self._translate(exc) from exc
        if candidate is entry.sequence:
            return
        # CRITICAL: the lease owner publishes the truthful pause before this attempted mutation is
        # refused. Allowing the stale action to continue would create a host effect after expiry.
        self._lease_transition_owner.apply(
            entry.sequence.authorization.sequence_id,
            entry.sequence.authorization.fingerprint,
            expected_revision=entry.sequence.revision,
            now=observed,
        )
        if continue_past_published_expiry:
            # CRITICAL: only a Cancel may continue past the expiry it has just published, and only
            # because a Cancel has no host effect (it stops and releases). The published pause moved
            # the revision, and a client holds the revision from before it; refusing here left that
            # client stale for good, so a Cancel past the active deadline never worked from the
            # panel until the user pressed Reconnect. Every other mutation keeps `lease_expired`.
            return
        raise ManagedSequenceServiceError("lease_expired", 409)

    @staticmethod
    def _consumed_rows(sequence: ManagedSequenceV1) -> int:
        reservation = sequence.ledger_reservation
        if reservation is None:
            return 0
        return reservation.consumed_rows + reservation.recovery_rows_consumed

    def _consume_candidate_rows(
        self,
        entry: _ServiceEntry,
        *,
        request_id: str,
        candidate: ManagedSequenceV1,
    ) -> None:
        resources = entry.start_resources
        if resources is None:
            if (
                entry.sequence.state is ManagedSequenceStateV1.AUTHORIZED
                and candidate.state is ManagedSequenceStateV1.CANCELLED
                and entry.sequence.ledger_reservation is None
                and candidate.ledger_reservation is None
                and candidate.artifact_reservation is None
                and candidate.lease is None
            ):
                # CRITICAL: an authorization exists before start resources do. Requiring a start
                # claim after admission refusal makes that host-effect-free parent impossible to
                # cancel and permanently blocks the process-local one-parent slot.
                return
            raise ManagedSequenceServiceError("start_resource_contract_missing", 500)
        logical_delta = self._consumed_rows(candidate) - self._consumed_rows(entry.sequence)
        # IMPORTANT: every retained mutation response occupies one physical coordinator row even
        # when the pure transition changes only attachment/ownership state. Terminal closure is the
        # deliberate exception: its logical delta is two because it includes the child release row.
        rows = max(1, logical_delta)
        candidate_fingerprint = candidate.fingerprint
        committed_rows = resources.consumed_candidates.get(candidate_fingerprint)
        if committed_rows is not None:
            # CRITICAL: cleanup/publication can fail after reservation consumption. A fresh
            # transport ID retrying the exact unpublished candidate reuses that commitment;
            # charging again lets repeated release failures consume the only cancellation row.
            if committed_rows != rows:
                raise ManagedSequenceServiceError("resource_consumption_conflict", 409)
            return
        ledger = candidate.ledger_reservation
        # CRITICAL: logical deltas omit some retained responses and failed-publication attempts.
        # Bound actual consumption, keeping one cancel row and two late-terminal/release rows
        # while a child is owned. Attachment churn must never spend those cleanup reservations.
        cleanup_rows = 2 if candidate.active_segment_id is not None else 0
        if any(slot.state is SequenceSlotStateV1.BOUND for slot in candidate.slots):
            cleanup_rows = 3  # Late submission acknowledgement plus terminal/release.
        cancel_rows = int(
            candidate.state
            not in {
                ManagedSequenceStateV1.CANCELLED,
                ManagedSequenceStateV1.SUCCEEDED,
            }
        )
        if cancel_rows and ledger is not None and candidate.retry_consumed:
            for slot in candidate.slots:
                if slot.attempt_epoch == 2 and slot.state in {
                    SequenceSlotStateV1.ELIGIBLE,
                    SequenceSlotStateV1.PREPARED,
                    SequenceSlotStateV1.BOUND,
                    SequenceSlotStateV1.SUBMITTED,
                    SequenceSlotStateV1.RUNNING,
                    SequenceSlotStateV1.ARTIFACT_VERIFIED,
                    SequenceSlotStateV1.UNKNOWN_OWNERSHIP,
                }:
                    # CRITICAL: core prep is prepaid by retry, but its distinct service response
                    # still consumes a physical row. Reserve the whole remaining retry and the
                    # detached client's resume before admitting more optional attachment traffic.
                    retry_rows = 7 - ledger.recovery_rows_consumed
                    retry_rows += int(slot.state is SequenceSlotStateV1.ELIGIBLE)
                    cleanup_rows = max(cleanup_rows, retry_rows)
            cleanup_rows += int(not candidate.client_attached)
        additional = 0 if request_id in resources.consumed_requests else rows
        if ledger is not None and (
            resources.consumed_rows + additional + cleanup_rows + cancel_rows > ledger.reserved_rows
        ):
            raise ManagedSequenceServiceError("recovery_capacity", 409)
        try:
            resources.consume_rows(request_id, rows)
            resources.consumed_candidates[candidate_fingerprint] = rows
        except ManagedSequenceServiceError:
            raise
        except Exception as exc:
            raise ManagedSequenceServiceError("start_resource_consumption_failed", 503) from exc

    def _apply_transition(
        self,
        action: str,
        authority: ManagedSequenceMutationAuthorityV1,
        wire: dict[str, object],
        transition: Callable[[ManagedSequenceV1], ManagedSequenceV1],
        *,
        release_prepared: bool = False,
    ) -> ManagedSequenceMutationResultV1:
        digest = self._request_digest(action, wire)
        with self._lock:
            replay = self._replay(authority.request_id, digest)
            if replay is not None:
                return replay
            entry = self._current(
                authority.parent_sequence_id,
                authority.authorization_fingerprint,
                authority.expected_revision,
                # CRITICAL: a Cancel alone may name a revision that only server-side settlements
                # (the lease expiry, a retained child's settlement) have moved past. The panel's
                # runner never sees those publications, so refusing it left every later Cancel
                # stale until Reconnect. Never widen this to another action.
                cancel_skips_settlements=action == "cancel_sequence",
            )
            self._expire_before_mutation(
                entry, continue_past_published_expiry=action == "cancel_sequence"
            )
            try:
                candidate = transition(entry.sequence)
            except ManagedSequenceError as exc:
                raise self._translate(exc) from exc
            if candidate == entry.sequence:
                # IMPORTANT: same-ID replay is handled above. New IDs for no-op observations
                # must not create an unbounded response ledger or consume cancellation capacity.
                raise ManagedSequenceServiceError("mutation_no_change", 409)
            if entry.pending_child_compensation and action != "cancel_sequence":
                raise ManagedSequenceServiceError("child_binding_compensation_pending", 409)
            if entry.bound_child_cleanup_completed:
                raise ManagedSequenceServiceError("bound_child_cleanup_publication_pending", 409)
            result = self._result(replace(entry, sequence=candidate))
            self._validate_publication(result)
            self._consume_candidate_rows(
                entry,
                request_id=authority.request_id,
                candidate=candidate,
            )
            if settles_given_up_child(entry.sequence, candidate):
                # CRITICAL: release the child before the parent publishes that it holds none, as
                # the lease expiry does. A slot whose child owner gave up on it is never released
                # as host-owned and never given a result; only the parent's resources are released.
                self._lease_transition_owner.settle_child(entry.sequence, candidate, self._clock())
            if (
                candidate.state is ManagedSequenceStateV1.SUCCEEDED
                and type(entry.source_authority) is ProductionAutomaticPlanAuthorityV2
            ):
                # CRITICAL: validate replay capacity first, publish exact owned outputs second,
                # and release execution reservations last. A cleanup retry must not publish twice.
                if self._publish_completion is None or entry.production_workspace_handle is None:
                    raise ManagedSequenceServiceError("production_publication_unavailable", 503)
                self._publish_completion(
                    entry.source_authority, entry.production_workspace_handle, candidate
                )
            if entry.pending_child_compensation:
                self._compensate_unpublished_child(entry)
            if release_prepared and entry.held_materialization is not None:
                try:
                    entry.held_materialization.release_once()
                except Exception as exc:
                    raise ManagedSequenceServiceError(
                        "prepared_context_release_failed", 503
                    ) from exc
                entry.held_materialization = None
            ledger = candidate.ledger_reservation
            artifact = candidate.artifact_reservation
            if (
                ledger is not None
                and artifact is not None
                and ledger.released
                and artifact.released
                and entry.start_resources is not None
            ):
                try:
                    entry.start_resources.release_once()
                except Exception as exc:
                    raise ManagedSequenceServiceError("start_resource_release_failed", 503) from exc
            self._publish(authority.request_id, digest, result)
            entry.sequence = candidate
            self._retire_continuation_slots(candidate)
            return result

    @staticmethod
    def _compensate_unpublished_child(entry: _ServiceEntry) -> None:
        binding = entry.bound_child_binding
        if binding is None or not entry.pending_child_compensation:
            return
        # CRITICAL: only unpublished bindings prove that the browser could not queue this child.
        # Keep the exact rollback authority on failure; clearing it strands the reserved child.
        try:
            binding.rollback()
        except Exception as exc:
            raise ManagedSequenceServiceError("child_binding_compensation_failed", 500) from exc
        entry.bound_child_binding = None
        entry.pending_child_compensation = False

    @staticmethod
    def _fail_prepared_binding(
        entry: _ServiceEntry,
        request: BindManagedSequenceChildRequestV1,
        *,
        failure_code: str,
    ) -> ManagedSequenceV1:
        failure_fingerprint = canonical_fingerprint(
            {
                "schema": "h3.context.managed_child_binding_failure.v1",
                "parent_sequence_id": request.parent_sequence_id,
                "authorization_fingerprint": request.authorization_fingerprint,
                "segment_id": request.segment_id,
                "eligible_execution_fingerprint": request.eligible_execution_fingerprint,
                "failure_code": failure_code,
            }
        )
        try:
            return fail_prepared_sequence_child(
                entry.sequence,
                segment_id=request.segment_id,
                expected_revision=request.expected_revision,
                eligible_execution_fingerprint=request.eligible_execution_fingerprint,
                failure_fingerprint=failure_fingerprint,
            )
        except ManagedSequenceError as exc:  # pragma: no cover - guarded by held execution CAS
            raise ManagedSequenceServiceError("binding_failure_transition", 500) from exc

    def _commit_prepared_binding_failure(
        self,
        entry: _ServiceEntry,
        request: BindManagedSequenceChildRequestV1,
        digest: str,
        *,
        failure_code: str,
    ) -> ManagedSequenceMutationResultV1:
        candidate = self._fail_prepared_binding(entry, request, failure_code=failure_code)
        result = self._result(
            replace(entry, sequence=candidate),
            failure_code=failure_code if failure_code in _SEQUENCE_MEDIA_FAILURE_CODES else None,
        )
        self._validate_publication(result)
        self._consume_candidate_rows(
            entry,
            request_id=request.request_id,
            candidate=candidate,
        )
        # CRITICAL: commit the typed code with the paused result in the replay ledger;
        # dropping it here makes the same request answer differently on replay.
        self._publish(request.request_id, digest, result)
        entry.sequence = candidate
        # The rolled-back slot returns to be prepared again, so its attempt's handles end here.
        self._retire_continuation_slots(candidate)
        return result

    @staticmethod
    def _can_retire(entry: _ServiceEntry) -> bool:
        sequence = entry.sequence
        # CRITICAL: CANCELLED stops future work, not an already submitted child's ownership.
        # Replacing this sole entry before terminal/cleanup loses the only parent read authority.
        # A slot that holds unknown ownership, recorded prompt or not, is settled by Cancel or by
        # the lease expiry once its child owner has given up on it (its child is released and
        # `active_segment_id` is cleared). It keeps the state, because no result is known, so it
        # must not keep the parent from retiring.
        # CRITICAL: an unknown slot of any prompt passes this predicate only through the other
        # conjuncts below: no active segment and released reservations, which only a settlement
        # produces. Never accept an unknown slot here on its own: an unknown slot that still holds
        # its active segment is host-owned, and retiring it would drop the only authority able to
        # accept the host's result (a test pins it).
        return (
            sequence.state in {ManagedSequenceStateV1.CANCELLED, ManagedSequenceStateV1.SUCCEEDED}
            and sequence.active_segment_id is None
            and all(
                row.state
                in {
                    SequenceSlotStateV1.SUCCEEDED,
                    SequenceSlotStateV1.REUSED,
                    SequenceSlotStateV1.FAILED,
                    SequenceSlotStateV1.INTERRUPTED,
                    SequenceSlotStateV1.CANCELLED,
                }
                or settleable_unknown_slot(row)
                for row in sequence.slots
            )
            and entry.held_materialization is None
            and entry.bound_child_binding is None
            and not entry.pending_child_compensation
            and (entry.start_resources is None or entry.start_resources.released)
            and (sequence.ledger_reservation is None or sequence.ledger_reservation.released)
            and (sequence.artifact_reservation is None or sequence.artifact_reservation.released)
        )

    def _settle_retained_child_locked(
        self,
        entry: _ServiceEntry,
        given_up: frozenset[str] | None,
    ) -> bool:
        """Finish a Cancel that kept a host-owned child, if its owner has given up on it. Locked.

        Returns whether the parent was settled. Never raises: the callers are a read and a
        replacement, and neither may fail because a settlement is not possible yet; the parent
        stays exactly as it was and the next ask tries again.

        CRITICAL: the caller holds ``self._lock``, so the child owner is reached in the parent ->
        child order that Cancel and the lease expiry already use. ``workspace_holds_live_parent``
        can never run this: Production calls it under its own lock, which sits after the child
        owner's lock in the process-wide order, and it must not take this lock either.
        """

        sequence = entry.sequence
        if (
            sequence.state is not ManagedSequenceStateV1.CANCELLED
            or sequence.active_segment_id is None
        ):
            return False
        if given_up is None:
            given_up = self._lease_transition_owner.given_up_children(sequence)
        try:
            candidate = settle_cancelled_given_up_child(
                sequence,
                expected_revision=sequence.revision,
                given_up_children=given_up,
            )
        except ManagedSequenceError:
            return False
        if candidate is sequence:
            return False
        try:
            self._lease_transition_owner.settle_child(sequence, candidate, self._clock())
            ledger = candidate.ledger_reservation
            artifact = candidate.artifact_reservation
            if (
                ledger is not None
                and artifact is not None
                and ledger.released
                and artifact.released
                and entry.start_resources is not None
            ):
                try:
                    entry.start_resources.release_once()
                except Exception as exc:
                    raise ManagedSequenceServiceError("start_resource_release_failed", 503) from exc
        except ManagedSequenceServiceError:
            return False
        entry.publish_settlement(candidate)
        self._retire_continuation_slots(candidate)
        return True

    def _reask_retained_child(
        self,
        parent_sequence_id: str,
        read_authority_fingerprint: str,
    ) -> None:
        """Ask the child owner again for a cancelled parent that kept a host-owned child.

        CRITICAL: the child owner answers FIRST and this lock comes second. Production and the
        coordinator take their locks in that order, and a parent that took its own lock before
        asking would invert it. Only the one parent state that can change is looked at, from a
        snapshot, so a read of any other parent stays a pure read: no clock, no prune, no child
        owner, no ledger.
        """

        snapshot = self._entry
        if snapshot is None:
            return
        sequence = snapshot.sequence
        if (
            sequence.authorization.sequence_id != parent_sequence_id
            or snapshot.read_authority_fingerprint != read_authority_fingerprint
            or sequence.state is not ManagedSequenceStateV1.CANCELLED
            or sequence.active_segment_id is None
        ):
            return
        given_up = self._lease_transition_owner.given_up_children(sequence)
        if not given_up:
            return
        with self._lock:
            if self._entry is snapshot and snapshot.sequence is sequence:
                self._settle_retained_child_locked(snapshot, given_up)

    def workspace_holds_live_parent(self, handle: str) -> bool:
        """Whether this service's parent still depends on the Production workspace ``handle``.

        Live means the parent names the workspace and does not yet own nothing (``_can_retire``):
        authorized, active, paused (a resume needs the plan), and cancelled until its cleanup ends.
        Production asks before it admits a selection change or a manual edit, each of which would
        drop the automatic plan and strand the parent's remaining children.

        CRITICAL: no service lock here. Production calls this while it holds its own lock and the
        workspace's mutation claim, and ``prepare_child`` holds the service lock while it waits for
        that claim; taking the service lock here would make each wait on the other until the claim
        times out (``workspace_busy``). A stale read is safe: a parent becomes live only at
        authorize, which claims the plan by its expected revision, and stops being live once.
        """

        entry = self._entry
        return (
            entry is not None
            and entry.production_workspace_handle == handle
            and not self._can_retire(entry)
        )

    def authorize(
        self, request: AuthorizeManagedSequenceRequestV1
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not AuthorizeManagedSequenceRequestV1:
            raise ManagedSequenceServiceError("authorization_request_type", 400)
        digest = self._request_digest("authorize_sequence", request.to_wire())
        with self._lock:
            replay = self._replay_authorize(request.request_id, digest)
            if replay is not None:
                return replay
            if self._entry is not None and not self._can_retire(self._entry):
                # A cancelled parent that kept a host-owned child may now be settled: ask
                # the child owner again before refusing the replacement.
                self._settle_retained_child_locked(self._entry, None)
            if self._entry is not None and not self._can_retire(self._entry):
                raise ManagedSequenceServiceError("active_sequence_capacity", 503)
            try:
                source = self._production_registry.claim_automatic_plan_authority(
                    request.workspace_handle,
                    expected_workspace_revision=request.expected_workspace_revision,
                    expected_workspace_fingerprint=request.expected_workspace_fingerprint,
                    expected_plan_fingerprint=request.expected_plan_fingerprint,
                )
            except ProductionWorkbenchError as exc:
                # The route answers anything else as a 500 that names nothing.
                raise ManagedSequenceServiceError(exc.code, exc.status) from exc
            parent_id = self._new_parent_id()
            authorization = self._authorization_builder(
                source,
                sequence_id=parent_id,
                generation_plan_fingerprint=request.generation_plan_fingerprint,
                compiler_fingerprint=request.compiler_fingerprint,
                host_capability_fingerprint=request.host_capability_fingerprint,
                generation_acceleration=request.generation_acceleration,
                **(
                    {}
                    if request.asset_choice_fingerprint is None
                    else {"asset_choice_fingerprint": request.asset_choice_fingerprint}
                ),
                **(
                    {}
                    if request.canvas_parameters is None
                    else {"canvas_parameters": request.canvas_parameters}
                ),
            )
            if type(authorization) is not ManagedSequenceAuthorizationV1:
                raise ManagedSequenceServiceError("authorization_builder_result", 500)
            if (
                authorization.sequence_id != parent_id
                or authorization.workspace_revision != request.expected_workspace_revision
                or authorization.workspace_fingerprint != request.expected_workspace_fingerprint
                or authorization.production_plan_fingerprint != request.expected_plan_fingerprint
                or authorization.generation_plan_fingerprint != request.generation_plan_fingerprint
                or authorization.compiler_fingerprint != request.compiler_fingerprint
                or authorization.host_capability_fingerprint != request.host_capability_fingerprint
                or authorization.generation_acceleration != request.generation_acceleration
                or authorization.asset_choice_fingerprint != request.asset_choice_fingerprint
                or authorization.canvas_parameters != request.canvas_parameters
                or authorization.explicit_intent != request.explicit_intent
            ):
                raise ManagedSequenceServiceError("authorization_builder_drift", 500)
            if self._continuation is None and any(
                row.join_policy == JOIN_CONTINUATION_V1 for row in authorization.segments
            ):
                # Fail at authorize, before any parent or read authority exists: a join whose
                # handles can never be issued would otherwise be refused only after Start.
                raise ManagedSequenceServiceError("continuation_unavailable", 503)
            try:
                sequence = authorize_managed_sequence(authorization, now=self._clock())
            except ManagedSequenceError as exc:
                raise self._translate(exc) from exc
            entry = _ServiceEntry(
                source_authority=source,
                sequence=sequence,
                read_authority_fingerprint=self._read_authority(sequence),
                production_workspace_handle=request.workspace_handle,
            )
            result = self._result(entry)
            # IMPORTANT: replay retention is bounded by the next parent's whole reserved path,
            # not just its authorize row. Only safely retired parents reach this point; never
            # evict a live parent's responses to make space or strand its reserved cancellation.
            required_rows = coordinator_ledger_rows(len(sequence.slots))
            if required_rows > MAX_MANAGED_SEQUENCE_MUTATION_ROWS:
                raise ManagedSequenceServiceError("request_capacity", 503)
            previous_ledger = self._ledger
            retained = previous_ledger.copy()
            # CRITICAL: a row still under this id here has the same digest and a parent that is
            # not live (`_replay_authorize` proved both): it is replaced, not added. Left in,
            # the eviction loop below counts it and `_publish` overwrites it in place, so the
            # new row would keep the old row's age instead of being the newest.
            retained.pop(request.request_id, None)
            while len(retained) + required_rows > MAX_MANAGED_SEQUENCE_MUTATION_ROWS:
                retained.popitem(last=False)
            self._ledger = retained
            try:
                self._publish(request.request_id, digest, result)
            except Exception:
                self._ledger = previous_ledger
                raise
            replaced = self._entry
            self._entry = entry
            if replaced is not None:
                # The replaced sequence ended before it could be replaced (``_can_retire``), and its
                # terminal publication already released its handles and tails; this is the
                # idempotent guarantee that a replacement leaves no other sequence's tail behind.
                self._release_continuation(replaced.sequence.authorization.sequence_id)
            return result

    def _validate_start_media(
        self,
        entry: _ServiceEntry,
        bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None,
    ) -> SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None:
        rows = entry.sequence.authorization.segments
        frame_rows = tuple(
            row for row in rows if row.task_mode in {TaskMode.I2VA, TaskMode.L2VA, TaskMode.FL2VA}
        )
        visual_rows = tuple(row for row in rows if row.task_mode is TaskMode.REF2VA)
        if frame_rows and visual_rows:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        if visual_rows:
            shape = self._visual_start_shape(entry, visual_rows)
            # CRITICAL: only the closed visual recipes carry retained bindings, and authorize
            # refuses every other Ref2VA parent. No shape here therefore means the child's
            # materialization is no longer a recipe. Fail closed: a binding-free Start would skip
            # the verification of the references that Start owes every Ref2VA parent (plan A3).
            if shape is None:
                raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
            self._require_adopted_card(entry, bindings)
            return self._validate_visual_start_media(bindings, shape)
        if not frame_rows:
            if bindings is not None:
                raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
            return None
        if bindings is None:
            raise ManagedSequenceServiceError("sequence_media_binding_missing", 422)
        if type(bindings) is not SequenceMediaBindingSetV1:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        if self._materialize_segment is None:
            raise ManagedSequenceServiceError("materializer_unavailable", 503)
        assets: dict[str, ReferenceAsset] = {}
        for row in frame_rows:
            claim = self._materialize_segment(entry.source_authority, row.segment_id)
            try:
                if (
                    type(claim) is not ManagedSegmentMaterializationClaimV2
                    or claim.materialization_receipt_fingerprint
                    != row.materialization_receipt_fingerprint
                ):
                    raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
                claim.materialization.assert_current()
                for asset in claim.materialization.report.request.reference_registry.assets:
                    previous = assets.get(asset.asset_id)
                    if previous is not None and (previous.kind, previous.role) != (
                        asset.kind,
                        asset.role,
                    ):
                        raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
                    assets[asset.asset_id] = (
                        replace(asset, connection_order=len(assets) + 1)
                        if previous is None
                        else previous
                    )
            finally:
                if type(claim) in (
                    ManagedSegmentMaterializationClaimV1,
                    ManagedSegmentMaterializationClaimV2,
                ):
                    claim.release()
        try:
            registry = build_reference_registry(tuple(assets.values()))
            bindings.validate_registry(registry, tuple(assets))
            for binding in bindings.entries:
                if (
                    binding.role.value not in {"first_frame", "last_frame"}
                    or binding.registry_endpoint.input_name != binding.role.value
                ):
                    raise SequenceMediaBindingError("sequence_media_binding_invalid")
                claimed = self._media_source_claimant(
                    binding.source_identity.to_wire(), locator=binding.locator
                )
                if type(claimed) is not InputGeometryReceipt or claimed != binding.source_identity:
                    raise SequenceMediaBindingError("sequence_media_binding_invalid")
        except SequenceMediaBindingError as exc:
            raise ManagedSequenceServiceError(exc.code, exc.status) from exc
        except GeometryPreflightError as exc:
            missing = exc.code in {
                "input_unavailable",
                "host_input_unavailable",
                "geometry_receipt_stale",
            }
            missing = missing or getattr(exc.__cause__, "code", None) == "input_unavailable"
            code = "sequence_media_unavailable" if missing else "sequence_media_changed"
            raise ManagedSequenceServiceError(code, 409) from exc
        return bindings

    def _require_adopted_card(
        self,
        entry: _ServiceEntry,
        bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None,
    ) -> None:
        """For a film that runs on its card, every bound picture must be that card's own file."""
        proposal = getattr(entry.source_authority, "proposal", None)
        # A missing or wrong binding set is refused by the ordinary check that follows.
        if not runs_on_the_card(proposal) or type(bindings) is not SequenceMediaBindingSetV2:
            return
        # CRITICAL: the ordinary check proves only that a bound file is the one the browser looked
        # at. Without this, any picture in the input folder would stand in for the film's card.
        # It runs first, so a refusal never spends a one-shot receipt.
        try:
            for binding in bindings.entries:
                self._stills.require_adopted(
                    cast(SegmentationProposalV3, proposal), binding.locator
                )
        except ReferenceStillError as exc:
            unavailable = exc.code == "reference_still_card_unavailable"
            code = "sequence_media_unavailable" if unavailable else "sequence_media_changed"
            raise ManagedSequenceServiceError(code, 409) from exc

    def _visual_start_shape(
        self,
        entry: _ServiceEntry,
        rows: tuple[ManagedSequenceSegmentAuthorizationV1, ...],
    ) -> tuple[ReferenceAsset, ...] | None:
        """The one ordered Registry every visual child shares, or None when no child is a recipe."""
        if self._materialize_segment is None:
            raise ManagedSequenceServiceError("materializer_unavailable", 503)
        shapes: list[tuple[ReferenceAsset, ...]] = []
        for row in rows:
            claim = self._materialize_segment(entry.source_authority, row.segment_id)
            try:
                if (
                    type(claim) is not ManagedSegmentMaterializationClaimV2
                    or claim.materialization_receipt_fingerprint
                    != row.materialization_receipt_fingerprint
                ):
                    raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
                claim.materialization.assert_current()
                shapes.append(claim.materialization.report.request.reference_registry.assets)
            finally:
                if type(claim) in (
                    ManagedSegmentMaterializationClaimV1,
                    ManagedSegmentMaterializationClaimV2,
                ):
                    claim.release()
        closed = [
            tuple((asset.asset_id, asset.kind) for asset in shape) in _VISUAL_LOWERING_SETS
            for shape in shapes
        ]
        if not any(closed):
            return None
        # CRITICAL: every visual child carries the same complete ordered set, so the retained
        # bindings cover each child exactly. A child outside the recipe, or with another set,
        # would be built from sources the Start claim never proved.
        if not all(closed) or any(shape != shapes[0] for shape in shapes):
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        return shapes[0]

    def _validate_visual_start_media(
        self,
        bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None,
        shape: tuple[ReferenceAsset, ...],
    ) -> SequenceMediaBindingSetV2:
        if bindings is None:
            raise ManagedSequenceServiceError("sequence_media_binding_missing", 422)
        if type(bindings) is not SequenceMediaBindingSetV2:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)
        try:
            registry = build_reference_registry(shape)
            bindings.validate_registry(registry, tuple(asset.asset_id for asset in shape))
            for binding in bindings.entries:
                # IMPORTANT: each source feeds the Registry's dotted input for its own kind and
                # zero-based ordinal. A binding aimed at another slot would rebuild a different
                # Registry than the one the canonical recipe reproduces.
                ordinal = int(binding.asset_id.rpartition("_")[2]) - 1
                expected_input = f"{binding.kind.value}s.{binding.kind.value}{ordinal}"
                if (
                    binding.role is not AssetRole.REFERENCE
                    or binding.registry_endpoint.input_name != expected_input
                ):
                    raise SequenceMediaBindingError("sequence_media_binding_invalid")
            # Claim only after the whole set is proved, so a wrong set never consumes a one-shot
            # receipt and a failed claim never leaves a half-claimed parent.
            for binding in bindings.entries:
                claimed: InputGeometryReceipt | InputVideoIdentityReceipt
                if binding.kind is MediaKind.IMAGE:
                    claimed = self._media_source_claimant(
                        binding.source_identity.to_wire(), locator=binding.locator
                    )
                else:
                    claimed = self._video_source_claimant(
                        binding.source_identity.to_wire(), locator=binding.locator
                    )
                if type(claimed) is not type(binding.source_identity) or (
                    claimed != binding.source_identity
                ):
                    raise SequenceMediaBindingError("sequence_media_binding_invalid")
        except SequenceMediaBindingError as exc:
            raise ManagedSequenceServiceError(exc.code, exc.status) from exc
        except GeometryPreflightError as exc:
            missing = exc.code in {
                "input_unavailable",
                "host_input_unavailable",
                "geometry_receipt_stale",
            }
            missing = missing or getattr(exc.__cause__, "code", None) == "input_unavailable"
            code = "sequence_media_unavailable" if missing else "sequence_media_changed"
            raise ManagedSequenceServiceError(code, 409) from exc
        return bindings

    def _claim_opening_video(self, source: OpeningVideoSourceV1) -> None:
        """Claim the video's one-shot receipt, so the file is proved before anything is reserved."""

        try:
            claimed = self._video_source_claimant(
                source.source_identity.to_wire(), locator=source.locator
            )
        except GeometryPreflightError as exc:
            raise _opening_video_refusal(exc) from exc
        if claimed != source.source_identity:
            raise ManagedSequenceServiceError("sequence_media_binding_invalid", 422)

    @contextmanager
    def _hold_start_media(
        self,
        parent: str,
        bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None,
        *,
        expires_at: float,
    ) -> Iterator[None]:
        if bindings is None:
            yield
            return
        try:
            self._sequence_media.retain(parent, bindings, expires_at=expires_at)
        except SequenceMediaBindingError as exc:
            raise ManagedSequenceServiceError(exc.code, exc.status) from exc
        try:
            yield
        except BaseException:
            self._sequence_media.release(parent)
            raise

    def start(
        self,
        request: StartManagedSequenceRequestV1,
        *,
        qualification: ManagedQualification,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not StartManagedSequenceRequestV1 or not (
            type(qualification) is ManagedModeQualificationV1
            or is_producer_qualification(qualification)
        ):
            raise ManagedSequenceServiceError("start_request_type", 400)
        start_wire = {**request.to_wire(), "qualification_fingerprint": qualification.fingerprint}
        if request.media_bindings is not None:
            # CRITICAL: canonical text normalizes Unicode; the private binding digest also
            # pins raw locator spelling so a different filesystem path cannot replay Start.
            start_wire["media_binding_fingerprint"] = request.media_bindings.fingerprint
        if request.opening_source is not None:
            start_wire["opening_source_locator_digest"] = request.opening_source.locator_digest
        digest = self._request_digest("start_sequence", start_wire)
        guard: AbstractContextManager[None] = nullcontext()
        if is_producer_qualification(qualification):
            if self._qualification_guard is None:
                raise ManagedSequenceServiceError("qualification_guard_unavailable", 503)
            guard = self._qualification_guard(qualification)
        with self._lock:
            replay = self._replay(request.request_id, digest)
            if replay is not None:
                return replay
            entry = self._current(
                request.parent_sequence_id,
                request.authorization_fingerprint,
                request.expected_revision,
            )
            opening_source = _require_opening_source(entry, request.opening_source)
            # CRITICAL: readiness certifies the recipe, not the canvas files. Claim the complete
            # concrete binding set before run reservations/publication; refusal stays retryable.
            media_bindings = self._validate_start_media(entry, request.media_bindings)
            if opening_source is not None:
                self._claim_opening_video(opening_source)
            try:
                candidate = start_managed_sequence(
                    entry.sequence,
                    qualification,
                    now=self._clock(),
                )
            except ManagedSequenceError as exc:
                raise self._translate(exc) from exc
            ledger = candidate.ledger_reservation
            artifact = candidate.artifact_reservation
            lease = candidate.lease
            if ledger is None or artifact is None or lease is None:
                raise ManagedSequenceServiceError("start_resource_contract_missing", 500)
            lease_duration_ms = round((lease.absolute_deadline - lease.created_at) * 1_000)
            if type(lease_duration_ms) is not int or not 1 <= lease_duration_ms <= 86_400_000:
                raise ManagedSequenceServiceError("parent_expiry_contract", 500)
            parent_expires_at_epoch_ms = self._epoch_now_ms() + lease_duration_ms
            if parent_expires_at_epoch_ms > 2**53 - 1:
                raise ManagedSequenceServiceError("parent_expiry_contract", 500)
            if not callable(self._reserve_start_resources):
                raise ManagedSequenceServiceError("resource_reserver_unavailable", 503)
            resource_request = ManagedSequenceStartResourceRequestV1(
                parent_sequence_id=candidate.authorization.sequence_id,
                parent_authorization_fingerprint=candidate.authorization.fingerprint,
                segment_count=len(candidate.slots),
                coordinator_reserved_rows=ledger.reserved_rows,
                coordinator_reserved_bytes=ledger.reserved_bytes,
                artifact_reserved_entries=artifact.reserved_entries,
                artifact_reserved_bytes=artifact.reserved_bytes,
                per_artifact_max_bytes=artifact.per_artifact_bytes,
                idle_expires_at=lease.idle_deadline,
                expires_at=min(
                    ledger.expires_at,
                    artifact.expires_at,
                    lease.absolute_deadline,
                ),
                expires_at_epoch_ms=parent_expires_at_epoch_ms,
            )
            with self._hold_start_media(
                candidate.authorization.sequence_id,
                media_bindings,
                expires_at=lease.absolute_deadline,
            ):
                try:
                    resource_claim = self._reserve_start_resources(resource_request)
                except ManagedSequenceServiceError:
                    raise
                except Exception as exc:
                    raise ManagedSequenceServiceError(
                        "start_resource_reservation_failed", 503
                    ) from exc
                if type(resource_claim) is not ManagedSequenceStartResourceClaimV1:
                    raise ManagedSequenceServiceError("start_resource_claim_type", 500)
                held_resources = _HeldStartResources(resource_claim)
                if resource_claim.request_fingerprint != resource_request.fingerprint:
                    try:
                        held_resources.release_once()
                    except Exception as exc:
                        raise ManagedSequenceServiceError(
                            "start_resource_compensation_failed", 503
                        ) from exc
                    raise ManagedSequenceServiceError("resource_claim_drift", 500)
                candidate_entry = replace(
                    entry,
                    start_resources=held_resources,
                    parent_expires_at_epoch_ms=parent_expires_at_epoch_ms,
                    sequence=candidate,
                )
                result = self._result(candidate_entry)
                self._validate_publication(result)
                try:
                    # The reservation already accounts for the retained authorize row. Start
                    # consumes the second control row exactly once before the parent commits.
                    held_resources.consume_rows(request.request_id, 1)
                except Exception as exc:
                    try:
                        held_resources.release_once()
                    except Exception as release_exc:
                        raise ManagedSequenceServiceError(
                            "start_resource_compensation_failed", 503
                        ) from release_exc
                    if isinstance(exc, ManagedSequenceServiceError):
                        raise
                    raise ManagedSequenceServiceError(
                        "start_resource_consumption_failed", 503
                    ) from exc
                try:
                    # CRITICAL: reserve/consume callbacks run before the Production guard. Holding
                    # that registry across coordinator callbacks reverses their existing lock order.
                    with guard:
                        self._publish(request.request_id, digest, result)
                        entry.start_resources = held_resources
                        entry.media_binding_fingerprint = (
                            None if media_bindings is None else media_bindings.fingerprint
                        )
                        entry.opening_source = opening_source
                        entry.parent_expires_at_epoch_ms = parent_expires_at_epoch_ms
                        entry.sequence = candidate
                except Exception:
                    try:
                        held_resources.release_once()
                    except Exception:
                        raise ManagedSequenceServiceError(
                            "start_resource_compensation_failed", 503
                        ) from None
                    raise
                return result

    def prepare_child(
        self, request: PrepareManagedSequenceChildRequestV1
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not PrepareManagedSequenceChildRequestV1:
            raise ManagedSequenceServiceError("prepare_request_type", 400)
        digest = self._request_digest("prepare_sequence_child", request.to_wire())
        opening_tail = self._opening_tail_for(request, digest)
        with self._lock:
            replay = self._replay(request.request_id, digest)
            if replay is not None:
                entry = self._entry
                if (
                    entry is None
                    or entry.held_materialization is None
                    or replay.execution is None
                    or entry.held_materialization.execution is None
                    or entry.held_materialization.execution.fingerprint
                    != replay.execution.fingerprint
                ):
                    raise ManagedSequenceServiceError("replay_superseded", 409)
                return replay
            entry = self._current(
                request.parent_sequence_id,
                request.authorization_fingerprint,
                request.expected_revision,
            )
            self._expire_before_mutation(entry)
            if entry.held_materialization is not None:
                raise ManagedSequenceServiceError("materialization_claim_active", 409)
            if not callable(self._materialize_segment):
                raise ManagedSequenceServiceError("materializer_unavailable", 503)
            # F18 (REPLY-1514 C-1, REPLY-1517 way (1)): the degrade is the server's own
            # observation at this prepare, never a request's claim; the prepare payload has no
            # such member. A replay returned above with its recorded execution, so this is
            # decided once per attempt.
            degraded = self._observe_degraded_join(entry, request.segment_id)
            try:
                claim = (
                    self._materialize_segment(entry.source_authority, request.segment_id)
                    if degraded is None
                    else self._materialize_segment(
                        entry.source_authority,
                        request.segment_id,
                        degraded_join_reason=degraded,
                    )
                )
            except ManagedSequenceServiceError:
                raise
            except Exception as exc:
                raise ManagedSequenceServiceError(
                    "segment_context_materialization_failed", 422
                ) from exc
            if type(claim) not in (
                ManagedSegmentMaterializationClaimV1,
                ManagedSegmentMaterializationClaimV2,
            ):
                raise ManagedSequenceServiceError("materialization_claim_type", 500)
            held = _HeldMaterialization(claim, None)
            try:
                if claim.segment_id != request.segment_id:
                    raise ManagedSequenceServiceError("materialization_segment_drift", 409)
                authority_row = next(
                    (
                        row
                        for row in entry.sequence.authorization.segments
                        if row.segment_id == request.segment_id
                    ),
                    None,
                )
                if authority_row is None or (
                    claim.materialization_receipt_fingerprint
                    != authority_row.materialization_receipt_fingerprint
                    if degraded is None
                    else not self._degraded_claim_matches(entry, authority_row, claim, degraded)
                ):
                    raise ManagedSequenceServiceError("materialization_drift", 409)
                prepared = prepare_sequence_child(
                    entry.sequence,
                    segment_id=request.segment_id,
                    expected_revision=request.expected_revision,
                    # A degraded execution still names the authorized receipt (REPLY-1517 reading
                    # 4); the held claim carries the cut receipt that runs.
                    materialization_receipt_fingerprint=(
                        claim.materialization_receipt_fingerprint
                        if degraded is None
                        else authority_row.materialization_receipt_fingerprint
                    ),
                    predecessor_terminal_fingerprint=(request.predecessor_terminal_fingerprint),
                    request_id=request.request_id,
                    degraded_join_reason=degraded,
                )
                if opening_tail is not None:
                    self._commit_opening_tail(entry, opening_tail)
                # CRITICAL: handles are issued after the pure transition and before anything is
                # published, so a refusal (no live predecessor tail, an oversize tail, a full
                # registry) leaves the sequence exactly as it was and spends no generation.
                handles = self._issue_continuation_handles(
                    entry, request.segment_id, prepared.execution
                )
            except ManagedSequenceError as exc:
                held.release_once()
                raise self._translate(exc) from exc
            except Exception:
                held.release_once()
                raise
            held.execution = prepared.execution
            held.handles = handles
            result = self._result(
                replace(entry, sequence=prepared.sequence, held_materialization=held),
                execution=prepared.execution,
                context_workspace_handle=claim.context_workspace_handle,
            )
            self._validate_publication(result)
            try:
                self._consume_candidate_rows(
                    entry,
                    request_id=request.request_id,
                    candidate=prepared.sequence,
                )
            except Exception:
                held.release_once()
                if handles is not None and self._continuation is not None:
                    # The slot was never published as prepared, so the handles issued for it must
                    # not outlive this refusal.
                    self._continuation.retire_slot(
                        entry.sequence.authorization.sequence_id, authority_row.ordinal
                    )
                raise
            self._publish(request.request_id, digest, result)
            entry.sequence = prepared.sequence
            entry.held_materialization = held
            return result

    def _opening_tail_for(
        self, request: PrepareManagedSequenceChildRequestV1, digest: str
    ) -> OpeningTailWindow | None:
        """The pictures to pin segment 1 on, or ``None`` when this prepare pins no video.

        They are read at every prepare of that segment, so a retry never meets an expired tail and
        the join to the user's video never degrades to a cut. A replay reads nothing again.
        """

        # CRITICAL: hashing and decoding take seconds, so they run outside the service lock. What
        # is checked here is checked again under the lock before anything is committed: a sequence
        # that moved meanwhile refuses the request's revision.
        with self._lock:
            if self._replay(request.request_id, digest) is not None:
                return None
            entry = self._current(
                request.parent_sequence_id,
                request.authorization_fingerprint,
                request.expected_revision,
            )
            self._expire_before_mutation(entry)
            first = entry.sequence.authorization.segments[0]
            if request.segment_id != first.segment_id or first.join_policy != JOIN_CONTINUATION_V1:
                return None
            if entry.held_materialization is not None:
                raise ManagedSequenceServiceError("materialization_claim_active", 409)
            source = entry.opening_source
            canvas = entry.sequence.authorization.canvas_parameters
        reader = self._read_opening_tail
        if reader is None or self._continuation is None:
            raise ManagedSequenceServiceError("continuation_unavailable", 503)
        if source is None:
            raise ManagedSequenceServiceError("sequence_media_unavailable", 409)
        size = None
        if canvas is not None and canvas.width is not None and canvas.height is not None:
            size = (canvas.width, canvas.height)
        try:
            return reader(source, size)
        except GeometryPreflightError as exc:
            raise _opening_video_refusal(exc) from exc
        except OpeningTailError as exc:
            raise ManagedSequenceServiceError("sequence_media_unavailable", 409) from exc

    def _commit_opening_tail(self, entry: _ServiceEntry, window: OpeningTailWindow) -> None:
        """Keep the video's end as tail 0 of this sequence, where segment 1's handle reads it."""

        registry = self._continuation
        if registry is None:
            raise ManagedSequenceServiceError("continuation_unavailable", 503)
        sequence_id = entry.sequence.authorization.sequence_id
        try:
            # IMPORTANT: an earlier sequence's tails go first. The first handle would release
            # them, but it is issued after this commit, which could meet a full store.
            registry.store.release_other_sequences(sequence_id)
            registry.store.commit_opening(
                sequence_id=sequence_id,
                frames=window.frames,
                pcm=window.pcm,
                width=window.width,
                height=window.height,
                channels=window.channels,
            )
        except SequenceContinuationError as exc:
            raise ManagedSequenceServiceError(exc.code, 409, exc.reason) from exc

    def _prepared_context(
        self,
        entry: _ServiceEntry,
        claim: ManagedSegmentMaterializationClaimV2,
        execution: EligibleSegmentExecutionV1,
        handles: SlotHandles | None = None,
    ) -> ManagedPreparedContextV1:
        snapshot = claim.materialization
        report = snapshot.report
        wiring = snapshot.wiring
        receipt = claim.receipt
        registry = report.request.reference_registry
        profile = report.request.profile
        if (
            type(report) is not ContextReport
            or fingerprint_context_report(report) != snapshot.report_fingerprint
            or report.revision != snapshot.report_revision
            or report.report_id != wiring.report_id
            or report.prompt_document.text != wiring.prompt
            or report.request.user_intent != wiring.prompt
            or wiring.prompt_fingerprint != canonical_fingerprint(wiring.prompt)
            or fingerprint_prompt_text(wiring.prompt) != receipt.local_prompt_fingerprint
            or report.request.task_mode is not receipt.task_mode
            or wiring.task_mode is not receipt.task_mode
            or report.request.effective_frame_count != receipt.frame_count
            or wiring.native_length_frames != receipt.frame_count
            or canonical_fingerprint(profile.to_wire()) != receipt.profile_fingerprint
            or tuple(row.asset_id for row in registry.assets) != receipt.ordered_reference_ids
            or canonical_fingerprint(registry.to_wire()) != receipt.reference_registry_fingerprint
            or (
                execution.materialization_receipt_fingerprint != receipt.fingerprint
                if execution.degraded_join_reason is None
                else claim.materialization_receipt_fingerprint != receipt.fingerprint
                or not self._degraded_prompt_runs_the_cut(entry, execution, wiring.prompt, receipt)
            )
        ):
            raise ManagedSequenceServiceError("prepared_context_drift", 409)
        values: _PreparedContextFields = dict(
            parent_sequence_id=entry.sequence.authorization.sequence_id,
            parent_revision=entry.sequence.revision,
            authorization_fingerprint=entry.sequence.authorization.fingerprint,
            segment_id=receipt.segment_id,
            eligible_execution_fingerprint=execution.fingerprint,
            # The execution's: the receipt itself for every slot that is not degraded, and the
            # authorized one for a degraded slot, whose held cut receipt is checked above. The
            # browser compares this with the execution and sends it back at bind.
            materialization_receipt_fingerprint=execution.materialization_receipt_fingerprint,
            context_workspace_handle=claim.context_workspace_handle,
            context_report_id=report.report_id,
            context_report_revision=report.revision,
            context_report_fingerprint=snapshot.report_fingerprint,
            canonical_prompt=wiring.prompt,
            canonical_prompt_fingerprint=wiring.prompt_fingerprint,
            task_mode=receipt.task_mode,
            duration_milliseconds=receipt.duration_milliseconds,
            frame_count=receipt.frame_count,
            profile=profile,
            profile_fingerprint=receipt.profile_fingerprint,
            ordered_references=registry.assets,
            reference_registry_fingerprint=receipt.reference_registry_fingerprint,
            native_binding_fingerprint=receipt.native_binding_fingerprint,
            canonical_lowering=snapshot.canonical_lowering,
            generation_acceleration=entry.sequence.authorization.generation_acceleration,
            asset_choice_fingerprint=entry.sequence.authorization.asset_choice_fingerprint,
            canvas_parameters=entry.sequence.authorization.canvas_parameters,
        )
        result: ManagedPreparedContextV1
        # The media members of a V2/V3 context; a text-only sequence has none and is a T2VA
        # sequence, which only the continuation version admits (``has_media`` stays False).
        has_media = False
        sequence_mode: TaskMode = TaskMode.T2VA
        donor: str | None = None
        context_bindings: SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None = None
        if entry.media_binding_fingerprint is not None:
            try:
                retained = self._sequence_media.get_visual(entry.sequence.authorization.sequence_id)
            except SequenceMediaBindingError as exc:
                raise ManagedSequenceServiceError(exc.code, exc.status) from exc
            if retained.fingerprint != entry.media_binding_fingerprint:
                raise ManagedSequenceServiceError("sequence_media_changed", 409)
            has_media = True
            if isinstance(retained, SequenceMediaBindingSetV2):
                # IMPORTANT: a visual child reads the complete retained set, never a subset: the
                # native reference labels follow the whole ordered Registry. The constructor
                # refuses a set that does not equal this child's ordered references.
                sequence_mode = TaskMode.REF2VA
                context_bindings = retained
            else:
                roles = {row.role.value for row in retained.entries}
                sequence_mode = (
                    TaskMode.FL2VA
                    if roles == {"first_frame", "last_frame"}
                    else TaskMode.I2VA
                    if roles == {"first_frame"}
                    else TaskMode.L2VA
                )
                size_role = "last_frame" if sequence_mode is TaskMode.L2VA else "first_frame"
                canvas = entry.sequence.authorization.canvas_parameters
                donor = (
                    None
                    if canvas is not None and canvas.carries_size
                    else next(
                        row.asset_id for row in retained.entries if row.role.value == size_role
                    )
                )
                selected = {row.asset_id for row in registry.assets}
                if donor is not None:
                    selected.add(donor)
                selected_bindings = tuple(
                    row for row in retained.entries if row.asset_id in selected
                )
                context_bindings = (
                    SequenceMediaBindingSetV1(selected_bindings) if selected_bindings else None
                )
        if handles is not None:
            # A slot that takes part in a continuous join: a V3, whatever its media (a text-only
            # sequence has none). The join is the authorization's, read from the execution.
            pinned = (
                execution.join_policy == JOIN_CONTINUATION_V1
                and execution.degraded_join_reason is None
            )
            try:
                generated = lattice_generation_frames(
                    receipt.duration_milliseconds // 1000, pinned=pinned
                )
            except SequenceContinuationError as exc:
                raise ManagedSequenceServiceError("prepared_context_continuation", 500) from exc
            trim = PIN_FRAMES if pinned else 0
            result = ManagedPreparedContextV3(
                **values,
                sequence_task_mode=sequence_mode,
                geometry_donor_asset_id=donor,
                media_bindings=context_bindings,
                # A degraded slot is the V3 cut shape (F18): the authorization's join stays in its
                # execution, and the Context the host runs is the cut.
                join_policy=execution.join_policy if pinned else JOIN_CUT,
                route=CONTINUATION_ROUTE,
                pin_frames=execution.pin_frames if pinned else 0,
                head_trim_frames=execution.head_trim_frames if pinned else 0,
                generated_frames=generated,
                expected_frames=generated - trim,
                pin_guide=PIN_GUIDE_ROLE if pinned else None,
                capture_handle=handles.capture,
                consume_handle=handles.consume,
            )
        elif has_media:
            result = ManagedPreparedContextV2(
                **values,
                sequence_task_mode=sequence_mode,
                geometry_donor_asset_id=donor,
                media_bindings=context_bindings,
            )
        else:
            result = ManagedPreparedContextV1(**values)
        # IMPORTANT: prepared prompts admit 4096 Unicode characters plus private media bindings.
        # The coordinator's 8 KiB control-message cap rejects valid CJK prompts; keep it separate.
        if len(canonical_bytes(result.to_wire())) > MAX_PREPARED_CONTEXT_RESPONSE_BYTES:
            raise ManagedSequenceServiceError("response_size", 500)
        return result

    def read_prepared_child_context(
        self,
        request: ReadManagedPreparedContextRequestV1,
    ) -> ManagedPreparedContextV1:
        if type(request) is not ReadManagedPreparedContextRequestV1:
            raise ManagedSequenceServiceError("prepared_context_request_type", 400)
        # IMPORTANT: this is an exact held-authority read. It does not sample the clock, touch the
        # scratch Sidebar TTL or allocate a replay row; the next lifecycle mutation owns expiry.
        with self._lock:
            entry = self._current(
                request.parent_sequence_id,
                request.authorization_fingerprint,
                request.expected_revision,
            )
            held = entry.held_materialization
            # CRITICAL: the receipt the browser sends back is the execution's, as at bind. For a
            # slot that is not degraded it equals the held claim's; a degraded slot's claim holds
            # its cut receipt, so comparing the claim's here refused every degraded read (F18).
            if (
                held is None
                or type(held.claim) is not ManagedSegmentMaterializationClaimV2
                or held.execution is None
                or held.claim.segment_id != request.segment_id
                or held.claim.context_workspace_handle != request.context_workspace_handle
                or held.execution.materialization_receipt_fingerprint
                != request.materialization_receipt_fingerprint
                or held.execution.fingerprint != request.eligible_execution_fingerprint
            ):
                raise ManagedSequenceServiceError("prepared_context_unavailable", 409)
            held.claim.assert_current()
            return self._prepared_context(entry, held.claim, held.execution, held.handles)

    def bind_child(
        self, request: BindManagedSequenceChildRequestV1
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not BindManagedSequenceChildRequestV1:
            raise ManagedSequenceServiceError("bind_request_type", 400)
        digest = self._request_digest("bind_prepared_child", request.to_wire())
        with self._lock:
            replay = self._replay(request.request_id, digest)
            if replay is not None:
                return replay
            entry = self._current(
                request.parent_sequence_id,
                request.authorization_fingerprint,
                request.expected_revision,
            )
            self._expire_before_mutation(entry)
            if entry.pending_child_compensation:
                raise ManagedSequenceServiceError("child_binding_compensation_pending", 409)
            held = entry.held_materialization
            if (
                held is None
                or held.execution is None
                or held.execution.fingerprint != request.eligible_execution_fingerprint
            ):
                raise ManagedSequenceServiceError("prepared_context_unavailable", 409)
            # CRITICAL: compare with the execution's receipt, which the browser holds and sends
            # back. For every slot that is not degraded it equals the held claim's (prepare checked
            # both against the authorization). A degraded slot's claim holds its cut receipt, which
            # prepare checked against the cut it derived; comparing the claim here would refuse
            # every degraded bind with materialization_drift.
            if (
                held.claim.segment_id != request.segment_id
                or held.execution.materialization_receipt_fingerprint
                != request.materialization_receipt_fingerprint
            ):
                held.release_once()
                entry.held_materialization = None
                return self._commit_prepared_binding_failure(
                    entry,
                    request,
                    digest,
                    failure_code="materialization_drift",
                )
            if type(held.claim) is ManagedSegmentMaterializationClaimV2:
                try:
                    held.claim.assert_current()
                except ManagedSequenceServiceError:
                    try:
                        held.release_once()
                    except Exception as exc:
                        raise ManagedSequenceServiceError(
                            "prepared_context_release_failed", 503
                        ) from exc
                    entry.held_materialization = None
                    return self._commit_prepared_binding_failure(
                        entry,
                        request,
                        digest,
                        failure_code="prepared_context_drift",
                    )
            execution = held.execution
            if execution.fingerprint != request.eligible_execution_fingerprint:
                raise ManagedSequenceServiceError("eligible_execution_drift", 409)
            if entry.sequence.canvas_authority is not None:
                try:
                    checked = check_managed_sequence_canvas_authority(
                        entry.sequence,
                        expected_revision=request.expected_revision,
                        active_workflow_fingerprint=request.active_workflow_fingerprint,
                        owned_projection_fingerprint=(
                            request.previous_owned_projection_fingerprint
                        ),
                    )
                except ManagedSequenceError as exc:
                    raise self._translate(exc) from exc
                if checked.state is ManagedSequenceStateV1.PAUSED_CANVAS_DRIFT:
                    # CRITICAL: canvas authority is checked before creating the child ManagedRun.
                    # A rollback after binder invocation is too late: it temporarily creates a
                    # second mutable child authority for a graph the user no longer owns.
                    result = self._result(
                        replace(entry, sequence=checked, held_materialization=None)
                    )
                    self._validate_publication(result)
                    self._consume_candidate_rows(
                        entry,
                        request_id=request.request_id,
                        candidate=checked,
                    )
                    held.release_once()
                    self._publish(request.request_id, digest, result)
                    entry.held_materialization = None
                    entry.sequence = checked
                    return result
            if not callable(self._bind_child):
                held.release_once()
                entry.held_materialization = None
                return self._commit_prepared_binding_failure(
                    entry,
                    request,
                    digest,
                    failure_code="child_binder_unavailable",
                )
            binding: ManagedChildBindingClaimV1 | None = None
            candidate: ManagedSequenceV1 | None = None
            failure_code: str | None = None
            try:
                sequence_task_mode = None
                sequence_media_bindings: (
                    SequenceMediaBindingSetV1 | SequenceMediaBindingSetV2 | None
                ) = None
                if entry.media_binding_fingerprint is not None:
                    prepared_context = self._prepared_context(
                        entry, cast(ManagedSegmentMaterializationClaimV2, held.claim), execution
                    )
                    # A continuation slot's context is a V3, a subclass that adds the join members;
                    # the media members this bind reads are the same.
                    if not isinstance(prepared_context, ManagedPreparedContextV2):
                        raise ManagedSequenceServiceError("sequence_media_unavailable", 409)
                    sequence_task_mode = prepared_context.sequence_task_mode
                    sequence_media_bindings = prepared_context.media_bindings
                claim = self._bind_child(
                    ManagedChildBindingRequestV1(
                        context_workspace_handle=held.claim.context_workspace_handle,
                        execution=execution,
                        graph_fingerprint=request.graph_fingerprint,
                        compiled_prompt_fingerprint=request.compiled_prompt_fingerprint,
                        correlation=request.correlation,
                        observation=request.observation,
                        production_workspace_handle=(
                            entry.production_workspace_handle
                            if type(entry.source_authority) is ProductionAutomaticPlanAuthorityV2
                            else None
                        ),
                        source_authority=(
                            entry.source_authority
                            if type(entry.source_authority) is ProductionAutomaticPlanAuthorityV2
                            else None
                        ),
                        sequence_task_mode=sequence_task_mode,
                        sequence_media_bindings=sequence_media_bindings,
                    )
                )
                if type(claim) is not ManagedChildBindingClaimV1:
                    raise ManagedSequenceServiceError("child_binding_claim_type", 500)
                binding = claim
                entry.bound_child_binding = binding
                entry.pending_child_compensation = True
                candidate = bind_prepared_child(
                    entry.sequence,
                    segment_id=request.segment_id,
                    expected_revision=request.expected_revision,
                    eligible_execution_fingerprint=request.eligible_execution_fingerprint,
                    child_run_handle=binding.child_run_handle,
                    child_state_fingerprint=binding.child_state_fingerprint,
                    graph_fingerprint=request.graph_fingerprint,
                    compiled_prompt_fingerprint=request.compiled_prompt_fingerprint,
                    previous_owned_projection_fingerprint=(
                        request.previous_owned_projection_fingerprint
                    ),
                    active_workflow_fingerprint=request.active_workflow_fingerprint,
                )
            except ManagedSequenceError:
                failure_code = "child_binding_rejected"
            except (ManagedSequenceServiceError, SequenceMediaBindingError) as exc:
                failure_code = (
                    exc.code
                    if exc.code in _SEQUENCE_MEDIA_FAILURE_CODES
                    else "child_binding_failed"
                )
            except Exception:
                failure_code = "child_binding_failed"
            try:
                # CRITICAL: Context release is part of provisional binding, not an unprotected
                # finally. Its exception must compensate the child just like publication failure.
                try:
                    held.release_once()
                except Exception as exc:
                    raise ManagedSequenceServiceError(
                        "prepared_context_release_failed", 503
                    ) from exc
                finally:
                    entry.held_materialization = None
                if failure_code is not None:
                    self._compensate_unpublished_child(entry)
                    return self._commit_prepared_binding_failure(
                        entry, request, digest, failure_code=failure_code
                    )
                if binding is None or candidate is None:  # pragma: no cover - guarded above
                    raise ManagedSequenceServiceError("child_binding_claim_type", 500)
                result = self._result(
                    replace(entry, sequence=candidate),
                    child_authority=binding.child_authority(),
                )
                self._validate_publication(result)
                self._consume_candidate_rows(
                    entry,
                    request_id=request.request_id,
                    candidate=candidate,
                )
                self._publish(request.request_id, digest, result)
            except Exception as exc:
                # A failed compensation must remain retryable by cancel/lease cleanup. Do not
                # automatically retry rollback in this same action after it already failed.
                if not (
                    isinstance(exc, ManagedSequenceServiceError)
                    and exc.code == "child_binding_compensation_failed"
                ):
                    self._compensate_unpublished_child(entry)
                if isinstance(exc, ManagedSequenceServiceError):
                    raise
                raise ManagedSequenceServiceError("child_binding_publication_failed", 503) from exc
            entry.sequence = candidate
            entry.bound_child_binding = binding
            entry.pending_child_compensation = False
            return result

    def record_submission(
        self,
        request: RecordManagedSequenceSubmissionRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not RecordManagedSequenceSubmissionRequestV1:
            raise ManagedSequenceServiceError("submission_request_type", 400)

        def transition(sequence: ManagedSequenceV1) -> ManagedSequenceV1:
            written = record_managed_sequence_canvas_write(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                active_workflow_fingerprint=request.active_workflow_fingerprint,
                previous_owned_projection_fingerprint=(
                    request.previous_owned_projection_fingerprint
                ),
                written_owned_projection_fingerprint=(request.written_owned_projection_fingerprint),
            )
            return record_managed_sequence_submission(
                written,
                segment_id=request.segment_id,
                expected_revision=written.revision,
                child_run_handle=request.child_run_handle,
                child_state_fingerprint=request.child_state_fingerprint,
                queue_prompt_id=request.queue_prompt_id,
                timeout_ms=request.timeout_ms,
                now=self._clock(),
            )

        result = self._apply_transition(
            "record_submission",
            request.authority,
            request.to_wire(),
            transition,
        )
        with self._lock:
            entry = self._entry
            if entry is not None and entry.sequence.revision == result.revision:
                entry.bound_child_binding = None
        return result

    def fail_prepared_child(
        self,
        request: FailPreparedManagedSequenceChildRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not FailPreparedManagedSequenceChildRequestV1:
            raise ManagedSequenceServiceError("prepared_failure_request_type", 400)
        digest = self._request_digest("fail_prepared_child", request.to_wire())
        authority = request.authority
        with self._lock:
            replay = self._replay(authority.request_id, digest)
            if replay is not None:
                return replay
            entry = self._current(
                authority.parent_sequence_id,
                authority.authorization_fingerprint,
                authority.expected_revision,
            )
            if request.failure_code is not None and all(
                segment.task_mode is TaskMode.T2VA
                for segment in entry.sequence.authorization.segments
            ):
                raise ManagedSequenceServiceError("invalid_prepared_failure_code", 400)
            self._expire_before_mutation(entry)
            held = entry.held_materialization
            if (
                held is None
                or held.execution is None
                or held.claim.segment_id != request.segment_id
                or held.execution.fingerprint != request.eligible_execution_fingerprint
            ):
                raise ManagedSequenceServiceError("prepared_context_unavailable", 409)
            try:
                candidate = fail_prepared_sequence_child(
                    entry.sequence,
                    segment_id=request.segment_id,
                    expected_revision=authority.expected_revision,
                    eligible_execution_fingerprint=(request.eligible_execution_fingerprint),
                    failure_fingerprint=request.failure_fingerprint,
                )
            except ManagedSequenceError as exc:
                raise self._translate(exc) from exc
            # CRITICAL: this client-asserted code selects display copy only. Never use it
            # as authority for authorization, revision, retry, recovery, child or queue decisions.
            result = self._result(
                replace(entry, sequence=candidate), failure_code=request.failure_code
            )
            self._validate_publication(result)
            self._consume_candidate_rows(
                entry,
                request_id=authority.request_id,
                candidate=candidate,
            )
            # CRITICAL: compile/validation refusal must destroy the exact Context before
            # publishing the parent pause. Reversing this order exposes a FAILED parent while its
            # supposedly compile-only mutable workspace is still live and no longer addressable.
            try:
                held.release_once()
            except Exception as exc:
                raise ManagedSequenceServiceError("prepared_context_release_failed", 503) from exc
            self._publish(authority.request_id, digest, result)
            entry.held_materialization = None
            entry.sequence = candidate
            # CRITICAL: a failed prepare ends its slot here, not in `_apply_transition`; its handles
            # were issued at prepare and would stay usable until the sequence's deadline.
            self._retire_continuation_slots(candidate)
            return result

    def fail_bound_child(
        self,
        request: FailBoundManagedSequenceChildRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not FailBoundManagedSequenceChildRequestV1:
            raise ManagedSequenceServiceError("bound_failure_request_type", 400)
        digest = self._request_digest("fail_bound_child", request.to_wire())
        authority = request.authority
        with self._lock:
            replay = self._replay(authority.request_id, digest)
            if replay is not None:
                return replay
            entry = self._current(
                authority.parent_sequence_id,
                authority.authorization_fingerprint,
                authority.expected_revision,
            )
            self._expire_before_mutation(entry)
            binding = entry.bound_child_binding
            if binding is None or binding.child_run_handle != request.child_run_handle:
                raise ManagedSequenceServiceError("bound_child_unavailable", 409)
            try:
                candidate = fail_bound_sequence_child(
                    entry.sequence,
                    segment_id=request.segment_id,
                    expected_revision=authority.expected_revision,
                    child_run_handle=request.child_run_handle,
                    failure_fingerprint=request.failure_fingerprint,
                )
            except ManagedSequenceError as exc:
                raise self._translate(exc) from exc
            result = self._result(replace(entry, sequence=candidate))
            self._validate_publication(result)
            self._consume_candidate_rows(
                entry,
                request_id=authority.request_id,
                candidate=candidate,
            )
            # CRITICAL: an explicit pre-acceptance queue refusal proves the host owns no prompt.
            # Remove the exact provisional child before publishing FAILED; retaining it consumes
            # the sole slot, while applying this compensation to an ambiguous invocation can erase
            # work the host actually accepted.
            # IMPORTANT: later resource release/publication may fail. Retain cleanup completion
            # so retry cannot destroy the same child twice or admit a late submission for it.
            if not entry.bound_child_cleanup_completed:
                try:
                    binding.rollback()
                except Exception as exc:
                    raise ManagedSequenceServiceError("bound_child_cleanup_failed", 503) from exc
                entry.bound_child_cleanup_completed = True
            if (
                candidate.state is ManagedSequenceStateV1.CANCELLED
                and entry.start_resources is not None
            ):
                try:
                    entry.start_resources.release_once()
                except Exception as exc:
                    raise ManagedSequenceServiceError("start_resource_release_failed", 503) from exc
            self._publish(authority.request_id, digest, result)
            entry.bound_child_binding = None
            entry.bound_child_cleanup_completed = False
            entry.sequence = candidate
            return result

    def mark_invocation_unknown(
        self,
        request: MarkManagedSequenceInvocationUnknownRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not MarkManagedSequenceInvocationUnknownRequestV1:
            raise ManagedSequenceServiceError("invocation_unknown_request_type", 400)

        def transition(sequence: ManagedSequenceV1) -> ManagedSequenceV1:
            written = record_managed_sequence_canvas_write(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                active_workflow_fingerprint=request.active_workflow_fingerprint,
                previous_owned_projection_fingerprint=(
                    request.previous_owned_projection_fingerprint
                ),
                written_owned_projection_fingerprint=(request.written_owned_projection_fingerprint),
            )
            return mark_managed_sequence_invocation_unknown(
                written,
                segment_id=request.segment_id,
                expected_revision=written.revision,
                child_run_handle=request.child_run_handle,
                timeout_ms=request.timeout_ms,
                now=self._clock(),
            )

        result = self._apply_transition(
            "mark_invocation_unknown",
            request.authority,
            request.to_wire(),
            transition,
        )
        with self._lock:
            entry = self._entry
            if entry is not None and entry.sequence.revision == result.revision:
                # The rollback callback is unsafe after invocation: no prompt id does not prove
                # non-ownership. The retained coordinator/ManagedRun remains protected for lease
                # reconciliation, but no browser action can accidentally call pre-host cleanup.
                entry.bound_child_binding = None
        return result

    def record_running(
        self,
        request: RecordManagedSequenceRunningRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not RecordManagedSequenceRunningRequestV1:
            raise ManagedSequenceServiceError("running_request_type", 400)
        return self._apply_transition(
            "record_running",
            request.authority,
            request.to_wire(),
            lambda sequence: record_managed_sequence_running(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                queue_prompt_id=request.queue_prompt_id,
                child_state_fingerprint=request.child_state_fingerprint,
                now=self._clock(),
            ),
        )

    def record_artifact(
        self,
        request: RecordManagedSequenceArtifactRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not RecordManagedSequenceArtifactRequestV1:
            raise ManagedSequenceServiceError("artifact_request_type", 400)
        return self._apply_transition(
            "record_artifact",
            request.authority,
            request.to_wire(),
            lambda sequence: record_managed_sequence_artifact(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                queue_prompt_id=request.queue_prompt_id,
                artifact_receipt_fingerprint=request.artifact_receipt_fingerprint,
                artifact_bytes=request.artifact_bytes,
            ),
        )

    def record_terminal(
        self,
        request: RecordManagedSequenceTerminalRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not RecordManagedSequenceTerminalRequestV1:
            raise ManagedSequenceServiceError("terminal_request_type", 400)
        return self._apply_transition(
            "record_terminal",
            request.authority,
            request.to_wire(),
            lambda sequence: record_managed_sequence_terminal(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                queue_prompt_id=request.queue_prompt_id,
                kind=request.kind,
                terminal_fingerprint=request.terminal_fingerprint,
            ),
        )

    def record_reuse(
        self,
        request: RecordManagedSequenceReuseRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not RecordManagedSequenceReuseRequestV1:
            raise ManagedSequenceServiceError("reuse_request_type", 400)
        return self._apply_transition(
            "record_reuse",
            request.authority,
            request.to_wire(),
            lambda sequence: record_managed_sequence_reuse(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                artifact_receipt_fingerprint=request.artifact_receipt_fingerprint,
                artifact_bytes=request.artifact_bytes,
                terminal_fingerprint=request.terminal_fingerprint,
            ),
        )

    def detach(
        self,
        authority: ManagedSequenceMutationAuthorityV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(authority) is not ManagedSequenceMutationAuthorityV1:
            raise ManagedSequenceServiceError("detach_request_type", 400)
        return self._apply_transition(
            "detach_client",
            authority,
            authority.to_wire(),
            lambda sequence: detach_managed_sequence_client(
                sequence,
                expected_revision=authority.expected_revision,
            ),
        )

    def resume(
        self,
        request: ResumeManagedSequenceRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not ResumeManagedSequenceRequestV1:
            raise ManagedSequenceServiceError("resume_request_type", 400)
        return self._apply_transition(
            "resume_sequence",
            request.authority,
            request.to_wire(),
            lambda sequence: resume_managed_sequence(
                sequence,
                expected_revision=request.authority.expected_revision,
                active_workflow_fingerprint=request.active_workflow_fingerprint,
                owned_projection_fingerprint=request.owned_projection_fingerprint,
            ),
        )

    def record_canvas_rollback(
        self,
        request: RecordManagedSequenceCanvasRollbackRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not RecordManagedSequenceCanvasRollbackRequestV1:
            raise ManagedSequenceServiceError("canvas_rollback_request_type", 400)
        return self._apply_transition(
            "record_canvas_rollback",
            request.authority,
            request.to_wire(),
            lambda sequence: record_managed_sequence_canvas_rollback(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                active_workflow_fingerprint=request.active_workflow_fingerprint,
                drifted_owned_projection_fingerprint=(request.drifted_owned_projection_fingerprint),
                restored_owned_projection_fingerprint=(
                    request.restored_owned_projection_fingerprint
                ),
            ),
        )

    def mark_unknown_ownership(
        self,
        request: UnknownManagedSequenceOwnershipRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not UnknownManagedSequenceOwnershipRequestV1:
            raise ManagedSequenceServiceError("unknown_ownership_request_type", 400)
        return self._apply_transition(
            "mark_unknown_ownership",
            request.authority,
            request.to_wire(),
            lambda sequence: mark_managed_sequence_unknown_ownership(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                queue_prompt_id=request.queue_prompt_id,
            ),
        )

    def retry(
        self,
        request: ManagedSequenceSegmentMutationRequestV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(request) is not ManagedSequenceSegmentMutationRequestV1:
            raise ManagedSequenceServiceError("retry_request_type", 400)
        return self._apply_transition(
            "retry_segment",
            request.authority,
            request.to_wire(),
            lambda sequence: retry_managed_sequence_segment(
                sequence,
                segment_id=request.segment_id,
                expected_revision=request.authority.expected_revision,
                active_workflow_fingerprint=request.active_workflow_fingerprint,
                owned_projection_fingerprint=request.owned_projection_fingerprint,
            ),
        )

    def cancel(
        self,
        authority: ManagedSequenceMutationAuthorityV1,
    ) -> ManagedSequenceMutationResultV1:
        if type(authority) is not ManagedSequenceMutationAuthorityV1:
            raise ManagedSequenceServiceError("cancel_request_type", 400)
        return self._apply_transition(
            "cancel_sequence",
            authority,
            authority.to_wire(),
            # CRITICAL: `_current` has already proved, under the lock this transition runs in, that
            # the client's revision is this entry's. When a Cancel past the active deadline has
            # published the expiry first, the sequence is one revision on and the Cancel is rebased
            # on it deliberately (`_expire_before_mutation`). Comparing the client's older revision
            # again here would refuse that Cancel as stale and leave the panel stuck.
            lambda sequence: cancel_managed_sequence(
                sequence,
                expected_revision=sequence.revision,
                given_up_children=self._lease_transition_owner.given_up_children(sequence),
            ),
            release_prepared=True,
        )

    def _expire_lease_transaction(
        self,
        parent_sequence_id: str,
        authorization_fingerprint: str,
        *,
        expected_revision: int,
        now: float | None = None,
        child_transition: Callable[[ManagedSequenceV1, ManagedSequenceV1, float], None]
        | None = None,
    ) -> ManagedSequenceMutationResultV1:
        with self._lock:
            entry = self._current(
                parent_sequence_id,
                authorization_fingerprint,
                expected_revision,
            )
            observed = self._clock() if now is None else now
            try:
                candidate = expire_managed_sequence_lease(
                    entry.sequence,
                    expected_revision=expected_revision,
                    now=observed,
                    given_up_children=self._lease_transition_owner.given_up_children(
                        entry.sequence
                    ),
                )
            except ManagedSequenceError as exc:
                raise self._translate(exc) from exc
            if entry.pending_child_compensation:
                self._compensate_unpublished_child(entry)
            if candidate is entry.sequence:
                return self._result(entry)
            active_slot = next(
                (
                    slot
                    for slot in entry.sequence.slots
                    if slot.segment_id == entry.sequence.active_segment_id
                ),
                None,
            )
            resets_bound_child = (
                active_slot is not None
                and active_slot.state is SequenceSlotStateV1.BOUND
                and candidate.active_segment_id is None
            )
            if resets_bound_child:
                binding = entry.bound_child_binding
                reset_slot = next(
                    (
                        slot
                        for slot in candidate.slots
                        if active_slot is not None and slot.segment_id == active_slot.segment_id
                    ),
                    None,
                )
                if (
                    binding is None
                    or active_slot is None
                    or binding.child_run_handle != active_slot.child_run_handle
                    or reset_slot is None
                    or reset_slot.state is not SequenceSlotStateV1.ELIGIBLE
                    or reset_slot.child_run_handle is not None
                    or child_transition is None
                ):
                    raise ManagedSequenceServiceError("lease_child_authority_unavailable", 409)
            held = entry.held_materialization
            if held is not None and candidate.active_segment_id is None:
                # CRITICAL: publish the parent reset only after the exact short-lived Context
                # authority is gone. Reversing these writes strands an unaddressable handle; marking
                # the claim released before its callback succeeds makes that leak unretryable.
                try:
                    held.release_once()
                except Exception as exc:
                    raise ManagedSequenceServiceError("lease_context_release_failed", 503) from exc
                entry.held_materialization = None
            if child_transition is not None:
                try:
                    child_transition(entry.sequence, candidate, observed)
                except ManagedSequenceServiceError:
                    raise
                except Exception as exc:
                    raise ManagedSequenceServiceError("lease_child_transition_failed", 503) from exc
            if resets_bound_child:
                # CRITICAL: only exact owner-confirmed BOUND cleanup ends this authority.
                # Leaving the binding/flag strands replacement after cancel; clearing them before
                # the callback succeeds loses retry authority or ambiguous host ownership.
                entry.bound_child_binding = None
                entry.bound_child_cleanup_completed = False
            # The expiry is the service's own publication (the clock, not a client's request).
            entry.publish_settlement(candidate)
            # CRITICAL: this ends slots without passing `_apply_transition`, so it retires their
            # handles itself. Without it a late Finish of an expired attempt is still accepted.
            self._retire_continuation_slots(candidate)
            return self._result(entry)

    def _expire_pending_lease_transaction(
        self,
        parent_sequence_id: str,
        *,
        now: float,
        child_transition: Callable[[ManagedSequenceV1, ManagedSequenceV1, float], None] | None,
    ) -> None:
        _identifier(parent_sequence_id, "parent_sequence_id")
        with self._lock:
            entry = self._entry
            if entry is None or entry.sequence.authorization.sequence_id != parent_sequence_id:
                raise ManagedSequenceServiceError("parent_sequence_unavailable", 404)
            self._expire_lease_transaction(
                parent_sequence_id,
                entry.sequence.authorization.fingerprint,
                expected_revision=entry.sequence.revision,
                now=now,
                child_transition=child_transition,
            )

    def expire_lease(
        self,
        parent_sequence_id: str,
        authorization_fingerprint: str,
        *,
        expected_revision: int,
        now: float | None = None,
    ) -> ManagedSequenceMutationResultV1:
        return self._lease_transition_owner.apply(
            parent_sequence_id,
            authorization_fingerprint,
            expected_revision=expected_revision,
            now=now,
        )

    def read_projection(
        self,
        parent_sequence_id: str,
        read_authority_fingerprint: str,
        *,
        if_none_match: str | None = None,
    ) -> ManagedSequenceReadResultV1:
        _identifier(parent_sequence_id, "parent_sequence_id")
        _fingerprint(read_authority_fingerprint, "read_authority_fingerprint")
        if if_none_match is not None:
            _fingerprint(if_none_match, "if_none_match")
        # IMPORTANT: this path intentionally does not call clock, prune, Production, ManagedRun or
        # the mutation replay ledger. Polling must be a side-effect-free current projection read.
        # The one exception is a cancelled parent that kept a host-owned child: the panel
        # stops polling such a parent, so the read it makes after Cancel and on every reopen is
        # what lets the settlement happen without a restart (`_reask_retained_child`).
        self._reask_retained_child(parent_sequence_id, read_authority_fingerprint)
        with self._lock:
            entry = self._entry
            if entry is None or entry.sequence.authorization.sequence_id != parent_sequence_id:
                raise ManagedSequenceServiceError("parent_sequence_unavailable", 404)
            if entry.read_authority_fingerprint != read_authority_fingerprint:
                raise ManagedSequenceServiceError("read_authority_drift", 409)
            try:
                projection = read_managed_sequence_projection(entry.sequence)
            except ManagedSequenceError as exc:
                raise self._translate(exc) from exc
            if if_none_match == projection.etag:
                return ManagedSequenceReadResultV1(304, projection.etag, None)
            return ManagedSequenceReadResultV1(200, projection.etag, projection)


def dispatch_decoded_managed_sequence_action(
    service: ManagedSequenceService,
    decoded: DecodedManagedSequenceActionV1,
    *,
    qualification_claimant: Callable[[str], ManagedQualification | None],
) -> ManagedSequenceMutationResultV1 | ManagedPreparedContextV1:
    if (
        type(service) is not ManagedSequenceService
        or type(decoded) is not DecodedManagedSequenceActionV1
    ):
        raise ManagedSequenceServiceError("managed_sequence_dispatch_type", 500)
    if not callable(qualification_claimant):
        raise ManagedSequenceServiceError("qualification_claimant_unavailable", 503)
    action = decoded.action
    request = decoded.request
    if (
        action == "read_prepared_child_context"
        and type(request) is ReadManagedPreparedContextRequestV1
    ):
        return service.read_prepared_child_context(request)
    if action == "authorize_sequence" and type(request) is AuthorizeManagedSequenceRequestV1:
        return service.authorize(request)
    if action == "start_sequence" and type(request) is StartManagedSequenceRequestV1:
        qualification_fingerprint = decoded.qualification_fingerprint
        if qualification_fingerprint is None:
            raise ManagedSequenceServiceError("qualification_claim_missing", 409)
        qualification = qualification_claimant(qualification_fingerprint)
        if (
            qualification is None
            or not (
                type(qualification) is ManagedModeQualificationV1
                or is_producer_qualification(qualification)
            )
            or qualification.fingerprint != qualification_fingerprint
        ):
            raise ManagedSequenceServiceError("qualification_claim_drift", 409)
        return service.start(request, qualification=qualification)
    if action == "prepare_sequence_child" and type(request) is PrepareManagedSequenceChildRequestV1:
        return service.prepare_child(request)
    if action == "bind_prepared_child" and type(request) is BindManagedSequenceChildRequestV1:
        return service.bind_child(request)
    if action == "fail_bound_child" and type(request) is FailBoundManagedSequenceChildRequestV1:
        return service.fail_bound_child(request)
    if (
        action == "fail_prepared_child"
        and type(request) is FailPreparedManagedSequenceChildRequestV1
    ):
        return service.fail_prepared_child(request)
    if action == "record_submission" and type(request) is RecordManagedSequenceSubmissionRequestV1:
        return service.record_submission(request)
    if action == "record_running" and type(request) is RecordManagedSequenceRunningRequestV1:
        return service.record_running(request)
    if action == "record_artifact" and type(request) is RecordManagedSequenceArtifactRequestV1:
        return service.record_artifact(request)
    if action == "record_terminal" and type(request) is RecordManagedSequenceTerminalRequestV1:
        return service.record_terminal(request)
    if action == "record_reuse" and type(request) is RecordManagedSequenceReuseRequestV1:
        return service.record_reuse(request)
    if action == "detach_client" and type(request) is ManagedSequenceMutationAuthorityV1:
        return service.detach(request)
    if action == "resume_sequence" and type(request) is ResumeManagedSequenceRequestV1:
        return service.resume(request)
    if (
        action == "record_canvas_rollback"
        and type(request) is RecordManagedSequenceCanvasRollbackRequestV1
    ):
        return service.record_canvas_rollback(request)
    if (
        action == "mark_invocation_unknown"
        and type(request) is MarkManagedSequenceInvocationUnknownRequestV1
    ):
        return service.mark_invocation_unknown(request)
    if (
        action == "mark_unknown_ownership"
        and type(request) is UnknownManagedSequenceOwnershipRequestV1
    ):
        return service.mark_unknown_ownership(request)
    if action == "retry_segment" and type(request) is ManagedSequenceSegmentMutationRequestV1:
        return service.retry(request)
    if action == "cancel_sequence" and type(request) is ManagedSequenceMutationAuthorityV1:
        return service.cancel(request)
    raise ManagedSequenceServiceError("managed_sequence_dispatch_shape", 500)


def build_managed_mode_qualification_registry(
    *, production_registry: ManagedSequenceProductionRegistry | None = None
) -> ManagedModeQualificationRegistry:
    """Build the backend-only process qualification owner for the composition root."""

    from .comfyui_production_workspace import ProductionWorkspaceRegistry
    from .managed_mode_qualification import ManagedQualificationProducer

    # CRITICAL: keep construction in this adapter factory; inline root construction
    # bypasses factory substitution and lets the process qualification wiring drift.
    if production_registry is None:
        return ManagedModeQualificationRegistry()
    if not isinstance(production_registry, ProductionWorkspaceRegistry):
        raise ValueError("qualification production registry is invalid")
    return ManagedModeQualificationRegistry(
        producer=ManagedQualificationProducer(production_registry)
    )


def build_managed_sequence_service(
    *,
    production_registry: ManagedSequenceProductionRegistry,
    coordinator: object,
    qualification_guard: Callable[[ManagedProducerQualification], AbstractContextManager[None]]
    | None = None,
    continuation: SequenceContinuationRegistry | None = None,
) -> ManagedSequenceService:
    """Build one parent service over the process's existing Production and child owners."""

    from .opening_video_media import read_opening_tail

    materialize = getattr(production_registry, "materialize_automatic_plan_segment", None)
    bind_child = getattr(coordinator, "bind_managed_sequence_child", None)
    reserve = getattr(coordinator, "reserve_managed_sequence_resources", None)
    publish_completion = getattr(coordinator, "publish_completed_managed_sequence", None)
    transition_child = getattr(coordinator, "transition_managed_sequence_lease", None)
    bind_lease_transition = getattr(
        coordinator,
        "bind_managed_sequence_lease_transition",
        None,
    )
    if any(
        not callable(dependency)
        for dependency in (
            materialize,
            bind_child,
            reserve,
            publish_completion,
            transition_child,
            bind_lease_transition,
        )
    ):
        raise ValueError("managed sequence composition dependency is invalid")

    materialize_impl = cast(
        Callable[..., tuple[object, object]],
        materialize,
    )
    bind_child_impl = cast(
        Callable[[ManagedChildBindingRequestV1], ManagedChildBindingClaimV1],
        bind_child,
    )
    reserve_impl = cast(
        Callable[
            [ManagedSequenceStartResourceRequestV1],
            ManagedSequenceStartResourceClaimV1,
        ],
        reserve,
    )
    transition_child_impl = cast(
        Callable[[ManagedSequenceV1, ManagedSequenceV1, float], None],
        transition_child,
    )
    bind_lease_transition_impl = cast(
        Callable[[Callable[[str, float], None]], None],
        bind_lease_transition,
    )

    def materialize_segment(
        authority: object,
        segment_id: str,
        *,
        degraded_join_reason: str | None = None,
    ) -> ManagedSegmentMaterializationClaimV1 | ManagedSegmentMaterializationClaimV2:
        raw_claim, receipt = (
            materialize_impl(authority, segment_id)
            if degraded_join_reason is None
            else materialize_impl(authority, segment_id, degraded_join_reason=degraded_join_reason)
        )
        if (
            type(raw_claim) is not SegmentContextMaterializationClaim
            or type(receipt) is not SegmentContextMaterializationReceiptV1
            or receipt.segment_id != segment_id
        ):
            if type(raw_claim) is SegmentContextMaterializationClaim and not raw_claim.released:
                try:
                    raw_claim.release()
                except Exception as exc:
                    raise ManagedSequenceServiceError(
                        "materialization_claim_compensation_failed",
                        500,
                    ) from exc
            raise ManagedSequenceServiceError("materialization_claim_drift", 500)
        try:
            if type(authority) is ProductionAutomaticPlanAuthorityV2:
                snapshot = claim_canonical_production_materialization(raw_claim)
                return ManagedSegmentMaterializationClaimV2(
                    context_workspace_handle=raw_claim.context_workspace_handle,
                    segment_id=receipt.segment_id,
                    materialization_receipt_fingerprint=receipt.fingerprint,
                    receipt=receipt,
                    materialization=snapshot,
                    release=raw_claim.release,
                )
            return ManagedSegmentMaterializationClaimV1(
                context_workspace_handle=raw_claim.context_workspace_handle,
                segment_id=receipt.segment_id,
                materialization_receipt_fingerprint=receipt.fingerprint,
                release=raw_claim.release,
            )
        except Exception:
            try:
                raw_claim.release()
            except Exception as exc:
                raise ManagedSequenceServiceError(
                    "materialization_claim_compensation_failed",
                    500,
                ) from exc
            raise

    service = ManagedSequenceService(
        production_registry=production_registry,
        qualification_guard=qualification_guard,
        materialize_segment=materialize_segment,
        bind_child=bind_child_impl,
        reserve_start_resources=reserve_impl,
        publish_completion=cast(
            Callable[[object, str, ManagedSequenceV1], None], publish_completion
        ),
        continuation=continuation,
        read_opening_tail=read_opening_tail,
    )
    service._lease_transition_owner.bind_child_transition(transition_child_impl)
    # Optional seam: a coordinator that cannot answer leaves every unknown-ownership child retained.
    child_holds_host_prompt = getattr(coordinator, "managed_child_holds_host_prompt", None)
    if callable(child_holds_host_prompt):
        service._lease_transition_owner.bind_child_prompt_probe(
            cast(Callable[[str], bool], child_holds_host_prompt)
        )
    bind_lease_transition_impl(service._lease_transition_owner.apply_pending)
    # Production withholds selection and manual edits while this parent is live; only the parent
    # service can say so (the coordinator's own probe is false between children).
    bind_parent_probe = getattr(production_registry, "bind_managed_parent_probe", None)
    if callable(bind_parent_probe):
        bind_parent_probe(service.workspace_holds_live_parent)
    return service


_managed_service = component(MANAGED_SEQUENCE, ManagedSequenceService)
_managed_qualification = component(
    MANAGED_MODE_QUALIFICATION,
    ManagedModeQualificationRegistry,
)

_ACTION_POLICY = RoutePolicy(
    path=MANAGED_SEQUENCE_ACTION_ROUTE,
    owner=MANAGED_SEQUENCE_RESULT_SCHEMA,
    owner_attribute=_MANAGED_ROUTE_OWNER_ATTRIBUTE,
    max_bytes=MAX_MANAGED_SEQUENCE_ACTION_BYTES,
    refusals=(ManagedSequenceServiceError,),
)

_PROJECTION_POLICY = RoutePolicy(
    path=MANAGED_SEQUENCE_PROJECTION_ROUTE,
    owner=MANAGED_SEQUENCE_READ_RESULT_SCHEMA,
    owner_attribute=_MANAGED_ROUTE_OWNER_ATTRIBUTE,
    method="GET",
    origin=OriginRule.EXACT_OR_ABSENT,
    refusals=(ManagedSequenceServiceError,),
)


def _managed_route_refusal_body(_status: int, reason: str) -> dict[str, str]:
    return {"error": reason}


def _managed_route_refusal(error: BaseException) -> RouteResult:
    if type(error) is not ManagedSequenceServiceError:
        return RouteResult(500, {"error": "internal_failure"})
    return RouteResult(error.status, {"error": error.code})


def _single_request_value(container: object, name: str) -> str | None:
    getall = getattr(container, "getall", None)
    values = getall(name, []) if callable(getall) else []
    if type(values) is not list or len(values) > 1:
        raise ManagedSequenceServiceError("managed_sequence_read_authority", 400)
    if not values:
        return None
    value = values[0]
    if type(value) is not str:
        raise ManagedSequenceServiceError("managed_sequence_read_authority", 400)
    return value


def _managed_projection_prelude(request: object) -> object:
    try:
        match_info = getattr(request, "match_info", None)
        get_match = getattr(match_info, "get", None)
        parent_sequence_id = get_match("parent_sequence_id") if callable(get_match) else None
        parent_sequence_id = _identifier(parent_sequence_id, "parent_sequence_id")
        read_authority = _single_request_value(
            getattr(request, "query", None),
            "read_authority_fingerprint",
        )
        if read_authority is None:
            raise ManagedSequenceServiceError("managed_sequence_read_authority", 400)
        read_authority = _fingerprint(read_authority, "read_authority_fingerprint")
        if_none_match = _single_request_value(
            getattr(request, "headers", None),
            "If-None-Match",
        )
        if if_none_match is not None:
            if_none_match = _fingerprint(if_none_match, "if_none_match")
        return parent_sequence_id, read_authority, if_none_match
    except ManagedSequenceServiceError as exc:
        return _managed_route_refusal(exc)


async def _apply_managed_sequence(payload: bytes, _context: object) -> RouteResult:
    decoded = decode_managed_sequence_action_json(payload)
    result = await asyncio.to_thread(
        dispatch_decoded_managed_sequence_action,
        _managed_service(),
        decoded,
        qualification_claimant=_managed_qualification().claim,
    )
    return RouteResult(200, result.to_wire())


async def _read_managed_sequence(_payload: bytes, context: object) -> RouteResult:
    if type(context) is not tuple or len(context) != 3:
        raise ManagedSequenceServiceError("managed_sequence_read_authority", 400)
    parent_sequence_id, read_authority, if_none_match = context
    result = await asyncio.to_thread(
        _managed_service().read_projection,
        parent_sequence_id,
        read_authority,
        if_none_match=if_none_match,
    )
    projection = result.projection
    wire = None
    if projection is not None:
        to_wire = getattr(projection, "to_wire", None)
        if not callable(to_wire):
            raise ManagedSequenceServiceError("managed_sequence_projection_type", 500)
        wire = to_wire()
    return RouteResult(result.status, wire, (("ETag", result.etag),))


def ensure_managed_sequence_route_registered() -> bool:
    """Register the exact action/projection pair without importing optional host modules."""

    global _ROUTE_REGISTERED
    found = host_web_and_routes()
    if found is None:
        return False
    _, routes = found
    for policy in (_ACTION_POLICY, _PROJECTION_POLICY):
        if not route_method_available(routes, policy):
            _ROUTE_REGISTERED = False
            return False
        if already_owned(routes, policy, __name__) is False:
            _ROUTE_REGISTERED = False
            return False
    action = register_owned_route(
        _ACTION_POLICY,
        __name__,
        _apply_managed_sequence,
        _managed_route_refusal_body,
        refusal_mapper=_managed_route_refusal,
    )
    projection = register_owned_route(
        _PROJECTION_POLICY,
        __name__,
        _read_managed_sequence,
        _managed_route_refusal_body,
        refusal_mapper=_managed_route_refusal,
        prelude=_managed_projection_prelude,
    )
    _ROUTE_REGISTERED = action and projection
    return _ROUTE_REGISTERED


__all__ = [
    "AuthorizeManagedSequenceRequestV1",
    "BindManagedSequenceChildRequestV1",
    "DecodedManagedSequenceActionV1",
    "MANAGED_PREPARED_CONTEXT_ACTION_SCHEMA",
    "MANAGED_PREPARED_CONTEXT_SCHEMA",
    "MANAGED_PREPARED_CONTEXT_V3_SCHEMA",
    "MANAGED_SEQUENCE_ACTION_SCHEMA",
    "MANAGED_SEQUENCE_ACTION_ROUTE",
    "MANAGED_SEQUENCE_PROJECTION_ROUTE",
    "MAX_MANAGED_SEQUENCE_ACTION_BYTES",
    "MAX_MANAGED_PREPARED_CONTEXT_BYTES",
    "ManagedChildBindingClaimV1",
    "ManagedChildBindingRequestV1",
    "ManagedChildCorrelationV1",
    "ManagedInputGeometryIdentityV1",
    "ManagedModeQualificationRegistry",
    "ManagedPreparedGraphObservationV1",
    "ManagedPreparedContextV1",
    "ManagedPreparedContextV3",
    "ManagedSegmentMaterializationClaimV1",
    "ManagedSegmentMaterializationClaimV2",
    "ManagedSequenceMutationAuthorityV1",
    "ManagedSequenceMutationResultV1",
    "ManagedSequenceReadResultV1",
    "ManagedSequenceService",
    "ManagedSequenceServiceError",
    "ManagedSequenceStartResourceClaimV1",
    "ManagedSequenceStartResourceRequestV1",
    "PrepareManagedSequenceChildRequestV1",
    "ReadManagedPreparedContextRequestV1",
    "RecordManagedSequenceArtifactRequestV1",
    "RecordManagedSequenceCanvasRollbackRequestV1",
    "RecordManagedSequenceReuseRequestV1",
    "RecordManagedSequenceRunningRequestV1",
    "RecordManagedSequenceSubmissionRequestV1",
    "RecordManagedSequenceTerminalRequestV1",
    "ResumeManagedSequenceRequestV1",
    "StartManagedSequenceRequestV1",
    "UnknownManagedSequenceOwnershipRequestV1",
    "ManagedSequenceSegmentMutationRequestV1",
    "build_managed_sequence_authorization",
    "build_managed_mode_qualification_registry",
    "build_managed_sequence_service",
    "decode_managed_sequence_action_json",
    "dispatch_decoded_managed_sequence_action",
    "ensure_managed_sequence_route_registered",
]
