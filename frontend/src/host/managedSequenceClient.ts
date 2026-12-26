import { sha256Text } from "../contracts/canonicalFingerprint";
import { withSequenceFailureAttribution } from "./managedSequenceDiagnostics";

export const MANAGED_SEQUENCE_ACTION_SCHEMA =
  "h3.context.managed_sequence_action.v1" as const;
export const MANAGED_SEQUENCE_RESULT_SCHEMA =
  "h3.context.managed_sequence_result.v1" as const;
export const MANAGED_SEQUENCE_RESULT_V2_SCHEMA =
  "h3.context.managed_sequence_result.v2" as const;
export type FrameSequenceMode = "i2va" | "l2va" | "fl2va";
// The typed v2 result names the parent's mode. A visual Ref2VA parent answers it from its
// first read, so the result shape never changes between authorization and Start.
export type ResultSequenceMode = FrameSequenceMode | "ref2va";
/**
 * GUARD: the modes whose parent answers with the typed v2 result and may be failed with a media
 * reason. The v2 result decoder and the prepared-child media failure validator must both read this
 * ONE list, and the backend result v2 must hold the same modes. A mode missing from the validator
 * is not refused loudly: the runner's `failPrepared` call at the compile phase swallows the throw,
 * so the parent silently stays `active` instead of `paused_failure` and only a browser journey sees
 * it. Never copy this list into a literal at either site.
 */
export const RESULT_SEQUENCE_MODES = [
  "i2va",
  "l2va",
  "fl2va",
  "ref2va",
] as const satisfies readonly ResultSequenceMode[];
function isResultSequenceMode(value: unknown): value is ResultSequenceMode {
  return (RESULT_SEQUENCE_MODES as readonly unknown[]).includes(value);
}
export type SequenceMediaFailureCode =
  "sequence_media_changed" | "sequence_media_unavailable";
export const MANAGED_SEQUENCE_PROJECTION_SCHEMA =
  "h3.context.managed_sequence_projection.v1" as const;
export const MANAGED_SEQUENCE_REATTACH_POINTER_SCHEMA =
  "h3.context.managed_sequence_reattach_pointer.v1" as const;
export const MANAGED_SEQUENCE_CHILD_AUTHORITY_SCHEMA =
  "h3.context.managed_sequence_child_authority.v1" as const;
export const MANAGED_SEQUENCE_ROUTE =
  "/h3-context/v1/managed-sequences" as const;
export const MAX_MANAGED_OWNED_NODE_IDS = 32;
export const MAX_MANAGED_OWNED_LINK_IDS = 40;
export const MANAGED_SEQUENCE_REATTACH_STORAGE_KEY =
  "h3-context.managed-sequence-reattach.v1" as const;

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const fingerprint = /^sha256:[0-9a-f]{64}$/;
const contextHandle = /^ws_[A-Za-z0-9_-]{32,96}$/;
const runHandle = /^mc_[A-Za-z0-9_-]{32,96}$/;
const binary64 = /^[0-9a-f]{16}$/;
const states = new Set([
  "authorized",
  "active",
  "paused_client_absent",
  "paused_unknown_ownership",
  "paused_canvas_drift",
  "paused_failure",
  "cancelled",
  "succeeded",
]);
/** Every slot state the server's projection can carry; the decoder refuses any other. */
export const managedSequenceSlotStates = [
  "pending",
  "eligible",
  "prepared",
  "bound",
  "submitted",
  "running",
  "artifact_verified",
  "succeeded",
  "reused",
  "failed",
  "interrupted",
  "cancelled",
  "unknown_ownership",
] as const;
export type ManagedSequenceSlotState =
  (typeof managedSequenceSlotStates)[number];
const slotStates: ReadonlySet<string> = new Set(managedSequenceSlotStates);

export type ManagedSequenceAction =
  | "authorize_sequence"
  | "start_sequence"
  | "prepare_sequence_child"
  | "bind_prepared_child"
  | "fail_prepared_child"
  | "fail_bound_child"
  | "mark_invocation_unknown"
  | "record_submission"
  | "record_running"
  | "record_artifact"
  | "record_terminal"
  | "record_reuse"
  | "detach_client"
  | "resume_sequence"
  | "record_canvas_rollback"
  | "mark_unknown_ownership"
  | "retry_segment"
  | "cancel_sequence";

export type ManagedSequenceState =
  | "authorized"
  | "active"
  | "paused_client_absent"
  | "paused_unknown_ownership"
  | "paused_canvas_drift"
  | "paused_failure"
  | "cancelled"
  | "succeeded";

export type ManagedSequenceSlot = Readonly<{
  segmentId: string;
  ordinal: number;
  state: string;
  attemptEpoch: number;
  eligibleExecutionFingerprint: string | null;
  childRunHandle: string | null;
  childStateFingerprint: string | null;
  graphFingerprint: string | null;
  compiledPromptFingerprint: string | null;
  canvasWriteFingerprint: string | null;
  queuePromptId: string | null;
  artifactReceiptFingerprint: string | null;
  terminalFingerprint: string | null;
  // Present only on a slot whose continuous join ran as a cut (F18). Every other slot decodes to
  // exactly the shape it always had, with no member at all.
  degradedJoinReason?: DegradedJoinReason;
}>;

export type ManagedSequenceProjection = Readonly<{
  schema: typeof MANAGED_SEQUENCE_PROJECTION_SCHEMA;
  parentSequenceId: string;
  authorizationFingerprint: string;
  state: ManagedSequenceState;
  revision: number;
  etag: string;
  lease: Readonly<{
    createdAt: string;
    idleDeadline: string;
    activeDeadline: string | null;
    absoluteDeadline: string;
    idleExpiryHandled: boolean;
  }>;
  activeSegmentId: string | null;
  slots: readonly ManagedSequenceSlot[];
}>;

export type EligibleSegmentExecution = Readonly<{
  parentSequenceId: string;
  parentAuthorizationFingerprint: string;
  segmentId: string;
  slotRevision: number;
  attemptEpoch: number;
  materializationReceiptFingerprint: string;
  predecessorTerminalFingerprint: string | null;
  requestId: string;
  jobCount: 1;
  fingerprint: string;
  // Present only for a continuous join (execution v2). A cut slot decodes to exactly the shape it
  // always had, with no member at all, so cut-v1 documents and their consumers never change.
  continuation?: ContinuationExecution;
}>;

export const ELIGIBLE_SEGMENT_EXECUTION_SCHEMA =
  "h3.context.eligible_segment_execution.v1" as const;
export const ELIGIBLE_SEGMENT_EXECUTION_CONTINUATION_SCHEMA =
  "h3.context.eligible_segment_execution.v2" as const;
// The one route and the one pin this contract speaks: 39 frames, in-graph (route R-G/L).
export const CONTINUATION_ROUTE = "r_g_l" as const;
export const CONTINUATION_PIN_FRAMES = 39 as const;

// F18: the two reasons a continuous join runs as a cut. They are the handle store's own refusals
// for the predecessor's held ending, and only the server names them: a prepare request has no
// such member, so the browser reads a reason and never claims one.
export const DEGRADED_JOIN_REASONS = ["tail_expired", "tail_missing"] as const;
export type DegradedJoinReason = (typeof DEGRADED_JOIN_REASONS)[number];

function isDegradedJoinReason(value: unknown): value is DegradedJoinReason {
  return (
    typeof value === "string" &&
    (DEGRADED_JOIN_REASONS as readonly string[]).includes(value)
  );
}

export type ContinuationExecution = Readonly<{
  joinPolicy: "continuation_v1";
  route: typeof CONTINUATION_ROUTE;
  pinFrames: typeof CONTINUATION_PIN_FRAMES;
  headTrimFrames: typeof CONTINUATION_PIN_FRAMES;
  // Present only when the join ran as a cut. The execution still names the authorized join, pin
  // and trim; the prepared Context the host runs is the cut.
  degradedJoinReason?: DegradedJoinReason;
}>;

export type ManagedSequenceMutationResult = Readonly<{
  schema:
    | typeof MANAGED_SEQUENCE_RESULT_SCHEMA
    | typeof MANAGED_SEQUENCE_RESULT_V2_SCHEMA;
  parentSequenceId: string;
  authorizationFingerprint: string;
  readAuthorityFingerprint: string;
  state: ManagedSequenceState;
  revision: number;
  execution: EligibleSegmentExecution | null;
  childAuthority: ManagedSequenceChildAuthority | null;
  contextWorkspaceHandle: string | null;
  parentExpiresAtEpochMs: number | null;
  replayed: boolean;
  sequenceTaskMode?: ResultSequenceMode;
  failureCode?: SequenceMediaFailureCode | null;
}>;

export type ManagedSequenceChildAuthority = Readonly<{
  schema: typeof MANAGED_SEQUENCE_CHILD_AUTHORITY_SCHEMA;
  runHandle: string;
  stateFingerprint: string;
  jobId: string;
  transactionId: string;
}>;

export type ManagedSequenceReattachPointerV1 = Readonly<{
  schema: typeof MANAGED_SEQUENCE_REATTACH_POINTER_SCHEMA;
  parentSequenceId: string;
  readAuthorityFingerprint: string;
  expiresAtEpochMs: number;
  /** Only a run that continues a video: the content fingerprint segment 1 is prepared against. */
  openingSourceFingerprint?: string;
}>;

type FetchResponse = Readonly<{
  ok: boolean;
  status: number;
  headers: Readonly<{ get(name: string): string | null }>;
  json(): Promise<unknown>;
}>;

export class ManagedSequenceClientError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, attribution?: unknown) {
    super(code);
    this.name = "ManagedSequenceClientError";
    this.code = code;
    this.status = status;
    withSequenceFailureAttribution(this, attribution);
  }
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ManagedSequenceClientError("invalid_response", 500);
  return value as Record<string, unknown>;
}

function closed(wire: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(wire).sort().join() !== [...keys].sort().join())
    throw new ManagedSequenceClientError("invalid_response", 500);
}

function requiredIdentifier(value: unknown): string {
  if (typeof value !== "string" || !identifier.test(value))
    throw new ManagedSequenceClientError("invalid_response", 500);
  return value;
}

function requiredFingerprint(value: unknown): string {
  if (typeof value !== "string" || !fingerprint.test(value))
    throw new ManagedSequenceClientError("invalid_response", 500);
  return value;
}

function nullableFingerprint(value: unknown): string | null {
  return value === null ? null : requiredFingerprint(value);
}

function boundedRevision(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > 1_000_000
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  return value as number;
}

function decodeState(value: unknown): ManagedSequenceState {
  if (typeof value !== "string" || !states.has(value))
    throw new ManagedSequenceClientError("invalid_response", 500);
  return value as ManagedSequenceState;
}

function decodeSlot(value: unknown): ManagedSequenceSlot {
  const wire = object(value);
  // IMPORTANT: the member is optional on the wire, present only on a degraded slot. A present
  // member must name a known reason; a null or unknown one is refused, never read as "not
  // degraded", so a slot that ran as a cut is never shown as joined.
  const degraded = Object.hasOwn(wire, "degraded_join_reason");
  closed(wire, [
    "schema",
    "segment_id",
    "ordinal",
    "state",
    "attempt_epoch",
    "eligible_execution_fingerprint",
    "child_run_handle",
    "child_state_fingerprint",
    "graph_fingerprint",
    "compiled_prompt_fingerprint",
    "canvas_write_fingerprint",
    "queue_prompt_id",
    "artifact_receipt_fingerprint",
    "terminal_fingerprint",
    ...(degraded ? ["degraded_join_reason"] : []),
  ]);
  if (
    (degraded && !isDegradedJoinReason(wire.degraded_join_reason)) ||
    wire.schema !== "h3.context.managed_sequence_slot.v1" ||
    !Number.isSafeInteger(wire.ordinal) ||
    (wire.ordinal as number) < 1 ||
    (wire.ordinal as number) > 15 ||
    typeof wire.state !== "string" ||
    !slotStates.has(wire.state) ||
    (wire.attempt_epoch !== 1 && wire.attempt_epoch !== 2) ||
    (wire.child_run_handle !== null &&
      (typeof wire.child_run_handle !== "string" ||
        !runHandle.test(wire.child_run_handle))) ||
    (wire.queue_prompt_id !== null &&
      (typeof wire.queue_prompt_id !== "string" ||
        !identifier.test(wire.queue_prompt_id)))
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  return Object.freeze({
    segmentId: requiredIdentifier(wire.segment_id),
    ordinal: wire.ordinal as number,
    state: wire.state,
    attemptEpoch: wire.attempt_epoch,
    eligibleExecutionFingerprint: nullableFingerprint(
      wire.eligible_execution_fingerprint,
    ),
    childRunHandle: wire.child_run_handle as string | null,
    childStateFingerprint: nullableFingerprint(wire.child_state_fingerprint),
    graphFingerprint: nullableFingerprint(wire.graph_fingerprint),
    compiledPromptFingerprint: nullableFingerprint(
      wire.compiled_prompt_fingerprint,
    ),
    canvasWriteFingerprint: nullableFingerprint(wire.canvas_write_fingerprint),
    queuePromptId: wire.queue_prompt_id as string | null,
    artifactReceiptFingerprint: nullableFingerprint(
      wire.artifact_receipt_fingerprint,
    ),
    terminalFingerprint: nullableFingerprint(wire.terminal_fingerprint),
    ...(degraded
      ? { degradedJoinReason: wire.degraded_join_reason as DegradedJoinReason }
      : {}),
  });
}

function decodeExecution(
  value: unknown,
  executionFingerprint: unknown,
): EligibleSegmentExecution | null {
  if (value === null) {
    if (executionFingerprint !== null)
      throw new ManagedSequenceClientError("invalid_response", 500);
    return null;
  }
  const wire = object(value);
  // The schema alone picks the key set. A version this reader does not know falls to the cut key
  // set below and is refused there, so an unknown continuation document is never read as a cut.
  const joined = wire.schema === ELIGIBLE_SEGMENT_EXECUTION_CONTINUATION_SCHEMA;
  // Only a continuous join can degrade, so the member is in the key set of the continuation
  // schema alone: a cut execution that carries it is refused by the closed set below.
  const degraded = joined && Object.hasOwn(wire, "degraded_join_reason");
  closed(wire, [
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
    ...(joined
      ? ["join_policy", "route", "pin_frames", "head_trim_frames"]
      : []),
    ...(degraded ? ["degraded_join_reason"] : []),
  ]);
  if (
    (wire.schema !== ELIGIBLE_SEGMENT_EXECUTION_SCHEMA && !joined) ||
    (wire.attempt_epoch !== 1 && wire.attempt_epoch !== 2) ||
    wire.job_count !== 1
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  if (
    joined &&
    (wire.join_policy !== "continuation_v1" ||
      wire.route !== CONTINUATION_ROUTE ||
      wire.pin_frames !== CONTINUATION_PIN_FRAMES ||
      wire.head_trim_frames !== CONTINUATION_PIN_FRAMES ||
      // A continuous successor is pinned to a predecessor, so the pair it waits for must exist.
      wire.predecessor_terminal_fingerprint === null ||
      (degraded && !isDegradedJoinReason(wire.degraded_join_reason)))
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  const normalized = {
    parentSequenceId: requiredIdentifier(wire.parent_sequence_id),
    parentAuthorizationFingerprint: requiredFingerprint(
      wire.parent_authorization_fingerprint,
    ),
    segmentId: requiredIdentifier(wire.segment_id),
    slotRevision: boundedRevision(wire.slot_revision),
    attemptEpoch: wire.attempt_epoch,
    materializationReceiptFingerprint: requiredFingerprint(
      wire.materialization_receipt_fingerprint,
    ),
    predecessorTerminalFingerprint: nullableFingerprint(
      wire.predecessor_terminal_fingerprint,
    ),
    requestId: requiredIdentifier(wire.request_id),
    jobCount: 1 as const,
  };
  return Object.freeze({
    ...normalized,
    fingerprint: requiredFingerprint(executionFingerprint),
    ...(joined
      ? {
          continuation: Object.freeze({
            joinPolicy: "continuation_v1" as const,
            route: CONTINUATION_ROUTE,
            pinFrames: CONTINUATION_PIN_FRAMES,
            headTrimFrames: CONTINUATION_PIN_FRAMES,
            ...(degraded
              ? {
                  degradedJoinReason:
                    wire.degraded_join_reason as DegradedJoinReason,
                }
              : {}),
          }),
        }
      : {}),
  });
}

function decodeChildAuthority(
  value: unknown,
): ManagedSequenceChildAuthority | null {
  if (value === null) return null;
  const wire = object(value);
  closed(wire, [
    "schema",
    "run_handle",
    "state_fingerprint",
    "job_id",
    "transaction_id",
  ]);
  if (
    wire.schema !== MANAGED_SEQUENCE_CHILD_AUTHORITY_SCHEMA ||
    typeof wire.run_handle !== "string" ||
    !runHandle.test(wire.run_handle)
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  return Object.freeze({
    schema: MANAGED_SEQUENCE_CHILD_AUTHORITY_SCHEMA,
    runHandle: wire.run_handle,
    stateFingerprint: requiredFingerprint(wire.state_fingerprint),
    jobId: requiredIdentifier(wire.job_id),
    transactionId: requiredIdentifier(wire.transaction_id),
  });
}

export function decodeManagedSequenceMutationResult(
  value: unknown,
  expectedSequenceMode?: "t2va" | ResultSequenceMode,
  attribution?: unknown,
): ManagedSequenceMutationResult {
  const wire = object(value);
  const isV2 = wire.schema === MANAGED_SEQUENCE_RESULT_V2_SCHEMA;
  closed(wire, [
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
    ...(isV2 ? ["sequence_task_mode", "failure_code"] : []),
  ]);
  if (
    (!isV2 && wire.schema !== MANAGED_SEQUENCE_RESULT_SCHEMA) ||
    typeof wire.replayed !== "boolean" ||
    (wire.context_workspace_handle !== null &&
      (typeof wire.context_workspace_handle !== "string" ||
        !contextHandle.test(wire.context_workspace_handle))) ||
    (wire.parent_expires_at_epoch_ms !== null &&
      (!Number.isSafeInteger(wire.parent_expires_at_epoch_ms) ||
        (wire.parent_expires_at_epoch_ms as number) < 0))
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  if (
    isV2 &&
    (!isResultSequenceMode(String(wire.sequence_task_mode)) ||
      (wire.failure_code !== null &&
        (!["sequence_media_changed", "sequence_media_unavailable"].includes(
          String(wire.failure_code),
        ) ||
          wire.state !== "paused_failure")))
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  if (
    expectedSequenceMode !== undefined &&
    (isV2
      ? wire.sequence_task_mode !== expectedSequenceMode
      : expectedSequenceMode !== "t2va")
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  return Object.freeze(
    withSequenceFailureAttribution<ManagedSequenceMutationResult>(
      {
        schema: isV2
          ? MANAGED_SEQUENCE_RESULT_V2_SCHEMA
          : MANAGED_SEQUENCE_RESULT_SCHEMA,
        parentSequenceId: requiredIdentifier(wire.parent_sequence_id),
        authorizationFingerprint: requiredFingerprint(
          wire.authorization_fingerprint,
        ),
        readAuthorityFingerprint: requiredFingerprint(
          wire.read_authority_fingerprint,
        ),
        state: decodeState(wire.state),
        revision: boundedRevision(wire.revision),
        execution: decodeExecution(wire.execution, wire.execution_fingerprint),
        childAuthority: decodeChildAuthority(wire.child_authority),
        contextWorkspaceHandle: wire.context_workspace_handle as string | null,
        parentExpiresAtEpochMs: wire.parent_expires_at_epoch_ms as
          number | null,
        replayed: wire.replayed,
        ...(isV2
          ? {
              sequenceTaskMode: wire.sequence_task_mode as ResultSequenceMode,
              failureCode: wire.failure_code as SequenceMediaFailureCode | null,
            }
          : {}),
      },
      isV2 && wire.failure_code !== null ? attribution : undefined,
    ),
  );
}

export function decodeManagedSequenceProjection(
  value: unknown,
): ManagedSequenceProjection {
  const wire = object(value);
  closed(wire, [
    "schema",
    "parent_sequence_id",
    "authorization_fingerprint",
    "state",
    "revision",
    "etag",
    "lease",
    "active_segment_id",
    "slots",
  ]);
  const lease = object(wire.lease);
  closed(lease, [
    "schema",
    "created_at",
    "idle_deadline",
    "active_deadline",
    "absolute_deadline",
    "idle_expiry_handled",
  ]);
  if (
    wire.schema !== MANAGED_SEQUENCE_PROJECTION_SCHEMA ||
    lease.schema !== "h3.context.managed_sequence_lease.v1" ||
    typeof lease.created_at !== "string" ||
    !binary64.test(lease.created_at) ||
    typeof lease.idle_deadline !== "string" ||
    !binary64.test(lease.idle_deadline) ||
    (lease.active_deadline !== null &&
      (typeof lease.active_deadline !== "string" ||
        !binary64.test(lease.active_deadline))) ||
    typeof lease.absolute_deadline !== "string" ||
    !binary64.test(lease.absolute_deadline) ||
    typeof lease.idle_expiry_handled !== "boolean" ||
    (wire.active_segment_id !== null &&
      (typeof wire.active_segment_id !== "string" ||
        !identifier.test(wire.active_segment_id))) ||
    !Array.isArray(wire.slots) ||
    wire.slots.length < 1 ||
    wire.slots.length > 15
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  const slots = wire.slots.map(decodeSlot);
  if (
    new Set(slots.map((row) => row.segmentId)).size !== slots.length ||
    slots.some((row, index) => row.ordinal !== index + 1) ||
    (wire.active_segment_id !== null &&
      !slots.some((row) => row.segmentId === wire.active_segment_id))
  )
    throw new ManagedSequenceClientError("invalid_response", 500);
  return Object.freeze({
    schema: MANAGED_SEQUENCE_PROJECTION_SCHEMA,
    parentSequenceId: requiredIdentifier(wire.parent_sequence_id),
    authorizationFingerprint: requiredFingerprint(
      wire.authorization_fingerprint,
    ),
    state: decodeState(wire.state),
    revision: boundedRevision(wire.revision),
    etag: requiredFingerprint(wire.etag),
    lease: Object.freeze({
      createdAt: lease.created_at,
      idleDeadline: lease.idle_deadline,
      activeDeadline: lease.active_deadline as string | null,
      absoluteDeadline: lease.absolute_deadline,
      idleExpiryHandled: lease.idle_expiry_handled,
    }),
    activeSegmentId: wire.active_segment_id as string | null,
    slots: Object.freeze(slots),
  });
}

/**
 * CRITICAL: the only refusal codes that may cross into product state, each only from the actions
 * that can return it. Every other refusal stays `managed_sequence_rejected`. Never reflect arbitrary
 * backend error text or any other response member, and never widen a code to another action.
 * - `sequence_media_changed` and `sequence_media_unavailable`: a Start with media bindings or with
 *   an opening video, or the prepare of a child, whose declared source changed or went missing;
 *   the copy names the source to restore. A prepare reads the opening video again, so without the
 *   code here its pause would say nothing the user can act on.
 * - `qualification_continuation_unavailable`: a Start of a plan with a continuous join on a host
 *   whose readiness found continuation unavailable; the copy names the remedy, a plan with cuts.
 * - `continuation_unavailable`: authorize or prepare of a plan with a continuous join on a server
 *   that holds no continuation support; the same remedy.
 * - `film_storage_full`: a Start when this server's film store cannot take another film; only a
 *   restart of ComfyUI frees it, so no other store failure may carry this code.
 */
function passedRefusalCodes(
  action: ManagedSequenceAction,
  payload: Record<string, unknown>,
): readonly string[] {
  if (action === "start_sequence")
    return Object.hasOwn(payload, "media_bindings") ||
      Object.hasOwn(payload, "opening_source")
      ? [
          "sequence_media_changed",
          "sequence_media_unavailable",
          "qualification_continuation_unavailable",
          "film_storage_full",
        ]
      : ["qualification_continuation_unavailable", "film_storage_full"];
  if (action === "authorize_sequence") return ["continuation_unavailable"];
  if (action === "prepare_sequence_child")
    return [
      "continuation_unavailable",
      "sequence_media_changed",
      "sequence_media_unavailable",
    ];
  return [];
}

function validatePreparedOwnership(observation: unknown): void {
  const graph = observation as {
    owned_node_ids?: unknown;
    owned_link_ids?: unknown;
  } | null;
  const nodes = graph?.owned_node_ids;
  const links = graph?.owned_link_ids;
  if (
    !Array.isArray(nodes) ||
    nodes.length < 1 ||
    nodes.length > MAX_MANAGED_OWNED_NODE_IDS ||
    !Array.isArray(links) ||
    links.length > MAX_MANAGED_OWNED_LINK_IDS
  )
    throw new ManagedSequenceClientError(
      "invalid_prepared_graph_ownership",
      400,
    );
}

export function createManagedSequenceClient({
  fetchApi,
}: {
  fetchApi(path: string, init: RequestInit): Promise<FetchResponse>;
}) {
  if (typeof fetchApi !== "function")
    throw new Error("supported same-origin managed sequence seam is absent");
  return Object.freeze({
    async send(
      requestId: string,
      action: ManagedSequenceAction,
      payload: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<ManagedSequenceMutationResult> {
      if (!identifier.test(requestId))
        throw new ManagedSequenceClientError("invalid_request_id", 400);
      if (action === "fail_prepared_child")
        validatePreparedMediaFailurePayload(payload);
      if (action === "bind_prepared_child")
        validatePreparedOwnership(payload.observation);
      const body = JSON.stringify({
        schema: MANAGED_SEQUENCE_ACTION_SCHEMA,
        request_id: requestId,
        action,
        payload,
      });
      if (body.length > 32_768)
        throw new ManagedSequenceClientError("request_too_large", 413);
      const response = await fetchApi(MANAGED_SEQUENCE_ROUTE, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body,
        signal,
      });
      const attribution = {
        origin: "backend-comparison",
        boundary:
          action === "bind_prepared_child"
            ? "managed-bind"
            : action === "start_sequence"
              ? "source-observe"
              : action === "prepare_sequence_child"
                ? "materialize"
                : "unattributed",
        managedAction:
          action === "bind_prepared_child" ||
          action === "start_sequence" ||
          action === "prepare_sequence_child"
            ? action
            : "unattributed",
        httpStatusClass:
          response.status >= 200 && response.status < 300
            ? "2xx"
            : response.status >= 400 && response.status < 500
              ? "4xx"
              : response.status >= 500 && response.status < 600
                ? "5xx"
                : "unattributed",
      };
      if (!response.ok) {
        let code = "managed_sequence_rejected";
        const passed = passedRefusalCodes(action, payload);
        if (passed.length > 0) {
          try {
            const refusal = object(await response.json());
            if (
              Object.keys(refusal).length === 1 &&
              typeof refusal.error === "string" &&
              passed.includes(refusal.error)
            )
              code = refusal.error;
          } catch {
            /* A malformed refusal remains the existing generic failure. */
          }
        }
        throw new ManagedSequenceClientError(
          code,
          response.status,
          attribution,
        );
      }
      if (response.status !== 200)
        throw new ManagedSequenceClientError(
          "unexpected_status",
          response.status,
        );
      return decodeManagedSequenceMutationResult(
        await response.json(),
        undefined,
        attribution,
      );
    },

    async read(
      requestedParentSequenceId: string,
      readAuthorityFingerprint: string,
      ifNoneMatch?: string,
      signal?: AbortSignal,
    ): Promise<
      Readonly<{
        status: 200 | 304;
        etag: string;
        projection: ManagedSequenceProjection | null;
      }>
    > {
      if (
        !identifier.test(requestedParentSequenceId) ||
        !fingerprint.test(readAuthorityFingerprint) ||
        (ifNoneMatch !== undefined && !fingerprint.test(ifNoneMatch))
      )
        throw new ManagedSequenceClientError("invalid_read_authority", 400);
      const headers: Record<string, string> = { accept: "application/json" };
      if (ifNoneMatch !== undefined) headers["if-none-match"] = ifNoneMatch;
      const path = `${MANAGED_SEQUENCE_ROUTE}/${encodeURIComponent(
        requestedParentSequenceId,
      )}?read_authority_fingerprint=${encodeURIComponent(readAuthorityFingerprint)}`;
      const response = await fetchApi(path, {
        method: "GET",
        credentials: "same-origin",
        headers,
        signal,
      });
      const etag = response.headers.get("etag");
      if (typeof etag !== "string" || !fingerprint.test(etag))
        throw new ManagedSequenceClientError(
          "invalid_response",
          response.status,
        );
      if (response.status === 304)
        return Object.freeze({ status: 304, etag, projection: null });
      if (!response.ok || response.status !== 200)
        throw new ManagedSequenceClientError(
          "managed_sequence_read_rejected",
          response.status,
        );
      const projection = decodeManagedSequenceProjection(await response.json());
      if (
        projection.parentSequenceId !== requestedParentSequenceId ||
        projection.etag !== etag
      )
        throw new ManagedSequenceClientError(
          "cross_parent_authority_response",
          500,
        );
      return Object.freeze({ status: 200, etag, projection });
    },
  });
}

/** A media reason is display-only and cannot turn a failure into child authority. */
export function validatePreparedMediaFailurePayload(
  payload: Record<string, unknown>,
  sequenceMode?: string,
): void {
  const hasCode = Object.hasOwn(payload, "failure_code");
  closed(payload, [
    "parent_sequence_id",
    "expected_revision",
    "authorization_fingerprint",
    "segment_id",
    "eligible_execution_fingerprint",
    "failure_fingerprint",
    ...(hasCode ? ["failure_code"] : []),
  ]);
  requiredIdentifier(payload.parent_sequence_id);
  requiredIdentifier(payload.segment_id);
  boundedRevision(payload.expected_revision);
  requiredFingerprint(payload.authorization_fingerprint);
  requiredFingerprint(payload.eligible_execution_fingerprint);
  requiredFingerprint(payload.failure_fingerprint);
  if (
    hasCode &&
    ((payload.failure_code !== "sequence_media_changed" &&
      payload.failure_code !== "sequence_media_unavailable") ||
      // A reason belongs to a typed-result mode only; T2VA and an unknown mode stay refused.
      (sequenceMode !== undefined && !isResultSequenceMode(sequenceMode)))
  )
    throw new ManagedSequenceClientError("invalid_prepared_failure_code", 400);
}

function decodePointer(value: unknown): ManagedSequenceReattachPointerV1 {
  const wire = object(value);
  const continues = Object.hasOwn(wire, "opening_source_fingerprint");
  closed(wire, [
    ...(continues ? ["opening_source_fingerprint"] : []),
    "schema",
    "parent_sequence_id",
    "read_authority_fingerprint",
    "expires_at_epoch_ms",
  ]);
  if (
    wire.schema !== MANAGED_SEQUENCE_REATTACH_POINTER_SCHEMA ||
    !Number.isSafeInteger(wire.expires_at_epoch_ms) ||
    (wire.expires_at_epoch_ms as number) < 0
  )
    throw new ManagedSequenceClientError("invalid_reattach_pointer", 400);
  return Object.freeze({
    schema: MANAGED_SEQUENCE_REATTACH_POINTER_SCHEMA,
    parentSequenceId: requiredIdentifier(wire.parent_sequence_id),
    readAuthorityFingerprint: requiredFingerprint(
      wire.read_authority_fingerprint,
    ),
    expiresAtEpochMs: wire.expires_at_epoch_ms as number,
    ...(continues
      ? {
          openingSourceFingerprint: requiredFingerprint(
            wire.opening_source_fingerprint,
          ),
        }
      : {}),
  });
}

export function createManagedSequenceReattachStore(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  nowEpochMs: () => number = Date.now,
) {
  if (
    storage === null ||
    typeof storage !== "object" ||
    typeof nowEpochMs !== "function"
  )
    throw new Error("managed sequence pointer storage is invalid");
  const remove = (): void => {
    try {
      storage.removeItem(MANAGED_SEQUENCE_REATTACH_STORAGE_KEY);
    } catch {
      // Storage availability is optional. Backend read authority remains the source of truth.
    }
  };
  return Object.freeze({
    replace(value: Omit<ManagedSequenceReattachPointerV1, "schema">): boolean {
      let pointer: ManagedSequenceReattachPointerV1;
      try {
        pointer = decodePointer({
          schema: MANAGED_SEQUENCE_REATTACH_POINTER_SCHEMA,
          parent_sequence_id: value.parentSequenceId,
          read_authority_fingerprint: value.readAuthorityFingerprint,
          expires_at_epoch_ms: value.expiresAtEpochMs,
          ...(value.openingSourceFingerprint === undefined
            ? {}
            : {
                opening_source_fingerprint: value.openingSourceFingerprint,
              }),
        });
        // CRITICAL: an already-expired pointer is no recovery authority. Reporting persistence
        // success here would let the runner reach its first queue with nothing valid to reattach.
        if (pointer.expiresAtEpochMs <= nowEpochMs()) {
          remove();
          return false;
        }
        storage.setItem(
          MANAGED_SEQUENCE_REATTACH_STORAGE_KEY,
          JSON.stringify({
            schema: pointer.schema,
            parent_sequence_id: pointer.parentSequenceId,
            read_authority_fingerprint: pointer.readAuthorityFingerprint,
            expires_at_epoch_ms: pointer.expiresAtEpochMs,
            ...(pointer.openingSourceFingerprint === undefined
              ? {}
              : {
                  opening_source_fingerprint: pointer.openingSourceFingerprint,
                }),
          }),
        );
        return true;
      } catch {
        remove();
        return false;
      }
    },
    read(): ManagedSequenceReattachPointerV1 | undefined {
      try {
        const raw = storage.getItem(MANAGED_SEQUENCE_REATTACH_STORAGE_KEY);
        if (raw === null || raw.length > 1024) {
          if (raw !== null) remove();
          return undefined;
        }
        const pointer = decodePointer(JSON.parse(raw) as unknown);
        if (pointer.expiresAtEpochMs <= nowEpochMs()) {
          remove();
          return undefined;
        }
        return pointer;
      } catch {
        remove();
        return undefined;
      }
    },
    clear: remove,
  });
}

export function createBrowserManagedSequenceReattachStore(
  nowEpochMs: () => number = Date.now,
) {
  // CRITICAL: keep raw browser storage inside this host adapter. Moving these calls into the
  // entry shell breaks the composition boundary, and eager access lets disabled-origin errors
  // escape before the bounded store can fail closed and prevent queue authority.
  const browserStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (key: string) => globalThis.localStorage.getItem(key),
    setItem: (key: string, value: string) =>
      globalThis.localStorage.setItem(key, value),
    removeItem: (key: string) => globalThis.localStorage.removeItem(key),
  };
  return createManagedSequenceReattachStore(browserStorage, nowEpochMs);
}
