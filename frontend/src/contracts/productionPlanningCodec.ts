import { receiptHandle } from "../host/inputGeometry";

export const PRODUCTION_PLANNING_ACTION_SCHEMA =
  "h3.context.production_planning.action.v1" as const;
export const PRODUCTION_PLANNING_PROJECTION_SCHEMA =
  "h3.context.production_planning.projection.v1" as const;
export const PRODUCTION_AUTOMATIC_PLAN_SCHEMA =
  "h3.context.production_automatic_plan_projection.v1" as const;

export type PlanningAction =
  | "prepare_context"
  | "admit_storyboard"
  | "propose"
  | "import_plan"
  | "read_plan"
  | "begin_reference_still"
  | "complete_reference_still"
  | "cancel_reference_still";
export type SegmentationPolicy =
  "auto_storyboard" | "fixed_5" | "fixed_10" | "fixed_12" | "fixed_15";
// The plan-level join setting. The planner joins a boundary inside one shot when it is
// "continuous"; a boundary at a shot change is always a cut.
export type SegmentJoins = "continuous" | "cuts";
export const SEGMENT_JOINS: readonly SegmentJoins[] = ["continuous", "cuts"];
// A prepare payload without `segment_joins` asks for this setting.
export const DEFAULT_SEGMENT_JOINS: SegmentJoins = "continuous";
// The global task modes whose plans may join continuously, and the one list of allowed joins:
// for a global mode, the only local shape a continued middle or last segment may have. The
// backend's `CONTINUOUS_TASK_MODES` and `CONTINUOUS_JOIN_SHAPES` are the authority; a test pins
// these mirrors to them, so a mode removed there is removed here in the same change.
export const CONTINUOUS_TASK_MODES: readonly string[] = ["t2va", "ref2va"];
export const CONTINUOUS_JOIN_SHAPES: Readonly<
  Record<string, Readonly<{ middle: string; last: string }>>
> = {
  t2va: { middle: "t2va", last: "t2va" },
  ref2va: { middle: "ref2va", last: "ref2va" },
};
/**
 * The global mode of a plan, read from its segments' local modes: segment 1 is local i2va only in
 * an i2va or fl2va plan, the last segment local l2va only in an l2va or fl2va plan, and every
 * segment of a Ref2VA plan is local ref2va. A single segment is its own mode.
 */
export function planGlobalTaskMode(
  segments: readonly Readonly<{ task_mode: string }>[],
): string | null {
  const first = segments[0]?.task_mode;
  const last = segments[segments.length - 1]?.task_mode;
  if (first === undefined || last === undefined) return null;
  if (segments.length === 1 || first === "ref2va") return first;
  // IMPORTANT: a frame plan must read as its own mode although the table holds none of them.
  // An l2va plan opens with a local t2va segment, so reading the first segment alone would take
  // it for a text plan and offer it joins the backend refuses.
  if (first === "i2va") return last === "l2va" ? "fl2va" : "i2va";
  return last === "l2va" ? "l2va" : "t2va";
}
export type SegmentJoinPolicy = "cut" | "continuation_v1";
export type PlanningSegment = Readonly<{
  segment_id: string;
  ordinal: number;
  task_mode: string;
  duration_seconds: number;
  join_policy: SegmentJoinPolicy;
  local_prompt: string;
}>;
export const EXECUTION_DESCRIPTOR_SCHEMA =
  "h3.context.sequence_execution_descriptor.v1" as const;
export const MAX_REFERENCE_STILL_STEPS = 200;
// What `propose` sends to ask for the reference route. A text-only film also says what its still is
// made with, because the model files and the steps are resolved here, in the browser.
export type ReferenceRouteRequest =
  | Readonly<{
      origin: "text_only";
      asset_binding_fingerprint: string;
      steps: number;
      fast_generation: boolean;
      // The user's own line about the subject, when they wrote one. Absent, never null or empty.
      subject_text?: string;
    }>
  | Readonly<{ origin: "user_references" }>;
export type ExecutionDescriptor = Readonly<{
  schema: typeof EXECUTION_DESCRIPTOR_SCHEMA;
  execution_mode: "ref2va";
  origin: "text_only" | "user_references";
  card: Readonly<{
    state: "pending" | "ready";
    recipe_key: string;
    receipt_fingerprint: string | null;
  }> | null;
}>;
// One open still run: all the browser needs to build and queue the still's graph.
export type ReferenceStillRun = Readonly<{
  operation_id: string;
  output_prefix: string;
  text: string;
  noise_seed: number;
  steps: number;
  fast_generation: boolean;
  sampler_name: string;
  scheduler: string;
  denoise: number;
  shift_video: string;
  shift_audio: string;
  width: number;
  height: number;
}>;
// The adopted picture, under the host's input folder.
export type ReferenceCardFile = Readonly<{
  locator: string;
  image_digest: string;
}>;
export type PlanningProposal = Readonly<{
  proposal_id: string;
  revision: number;
  fingerprint: string;
  importable: boolean;
  blocker_codes: readonly string[];
  start_hold_codes: readonly string[];
  segments: readonly PlanningSegment[];
  // Present only for a plan that asked for the reference route.
  execution?: ExecutionDescriptor;
  // While the card is pending and a run is open; then, once it is ready, its file.
  still_run?: ReferenceStillRun;
  card_file?: ReferenceCardFile;
}>;
/** Prepare was refused because the project holds an imported plan. */
export const PLANNING_SOURCE_MISMATCH = "planning_source_mismatch";

/** Why the server refused a selected video. A test pins this list to the backend's. */
export const OPENING_VIDEO_REFUSALS = [
  "opening_source_too_short",
  "opening_source_colour_unsupported",
  "opening_source_mode",
  "opening_source_unreadable",
  "reference_codec_unsupported",
  "reference_container_unsupported",
  "media_tools_unavailable",
  "host_input_unavailable",
  "geometry_identity_unavailable",
  "geometry_capacity",
  "geometry_receipt_stale",
  "geometry_receipt_mismatch",
  "input_unavailable",
  "input_changed",
  "input_unsafe",
  "input_too_large",
  "media_type_rejected",
] as const;
export type OpeningVideoRefusal = (typeof OPENING_VIDEO_REFUSALS)[number];
/** What the server says about the video a plan continues: never a name or a locator. */
export type OpeningSourceFacts = Readonly<{
  width: number;
  height: number;
  duration_milliseconds: number;
  has_sound: boolean;
}>;
export type PlanningProjection = Readonly<{
  schema: typeof PRODUCTION_PLANNING_PROJECTION_SCHEMA;
  request_id: string;
  workspace_handle: string;
  workspace_id: string;
  workspace_revision: number;
  workspace_fingerprint: string;
  planning_context_id: string;
  planning_revision: number;
  source_duration_seconds: number;
  target_seconds: number;
  policy: SegmentationPolicy;
  segment_joins: SegmentJoins;
  /** Present exactly when the plan continues a video the user selected. */
  opening_source?: OpeningSourceFacts;
  admission_id: string | null;
  proposal: PlanningProposal | null;
}>;
export type AutomaticPlanProjection = Readonly<{
  schema: typeof PRODUCTION_AUTOMATIC_PLAN_SCHEMA;
  request_id: string;
  workspace_id: string;
  workspace_revision: number;
  workspace_fingerprint: string;
  proposal_id: string;
  proposal_revision: number;
  proposal_fingerprint: string;
  plan_fingerprint: string;
  segment_ids: readonly string[];
  materialization_receipt_fingerprints: readonly string[];
  cut_boundary_receipts: readonly (
    CutBoundaryReceipt | ContinuationBoundaryReceipt
  )[];
  manifest_fingerprints: readonly string[];
  reconstruction_order: readonly string[];
  start_hold_codes: readonly string[];
  startable: boolean;
}>;
export type PlanningResponse = PlanningProjection | AutomaticPlanProjection;

/** One boundary of a proposal: the start of segment `ordinal`, and the join the plan gave it. */
export type ProposalBoundary = Readonly<{
  ordinal: number;
  milliseconds: number;
  joinPolicy: SegmentJoinPolicy;
}>;

/**
 * The boundaries of a proposal, each at the running sum of the earlier segments' lengths: the
 * value `propose` takes in `cut_boundaries_milliseconds`. The partition does not depend on the
 * per-boundary switch, so a switched boundary keeps its position.
 */
export function proposalBoundaries(
  segments: readonly PlanningSegment[],
): readonly ProposalBoundary[] {
  const boundaries: ProposalBoundary[] = [];
  let milliseconds = 0;
  segments.forEach((segment, index) => {
    if (index > 0)
      boundaries.push(
        Object.freeze({
          ordinal: segment.ordinal,
          milliseconds,
          joinPolicy: segment.join_policy,
        }),
      );
    milliseconds += segment.duration_seconds * 1000;
  });
  return Object.freeze(boundaries);
}

/**
 * The segments an imported plan joins continuously: to their predecessor, from its own receipts,
 * and segment 1 to the user's video when the proposal it was imported from joins it.
 */
export function continuousJoinSuccessors(
  plan: AutomaticPlanProjection | null,
  projection: PlanningProjection | null,
): ReadonlySet<string> {
  const joined = new Set(
    (plan?.cut_boundary_receipts ?? [])
      .filter((receipt) => receipt.join_policy === "continuation_v1")
      .map((receipt) => receipt.successor_segment_id),
  );
  // IMPORTANT: the join to the user's video has no boundary receipt, having no predecessor
  // segment. Read by receipts alone, a one-segment plan has no join at all, and the canvas size
  // check of a joined run is skipped.
  const first = projection?.proposal?.segments[0];
  if (
    first?.join_policy === "continuation_v1" &&
    first.segment_id === plan?.segment_ids[0]
  )
    joined.add(first.segment_id);
  return joined;
}

export const PRODUCTION_CUT_BOUNDARY_RECEIPT_SCHEMA =
  "h3.context.production_cut_boundary_receipt.v1" as const;
export const PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA =
  "h3.context.production_continuation_boundary_receipt.v1" as const;
const CONTINUATION_ROUTE = "r_g_l";

type CutBoundaryReceipt = Readonly<{
  schema: typeof PRODUCTION_CUT_BOUNDARY_RECEIPT_SCHEMA;
  predecessor_segment_id: string;
  successor_segment_id: string;
  boundary_milliseconds: number;
  join_policy: "cut";
  predecessor_artifact_required: false;
}>;
// A continuous join is a sibling of the cut receipt and never a variant of it, so a cut receipt
// keeps its bytes. It needs the predecessor's retained pair and names the one fixed trim.
type ContinuationBoundaryReceipt = Readonly<{
  schema: typeof PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA;
  predecessor_segment_id: string;
  successor_segment_id: string;
  boundary_milliseconds: number;
  join_policy: "continuation_v1";
  predecessor_artifact_required: true;
  route: typeof CONTINUATION_ROUTE;
  trim_receipt_fingerprint: string;
}>;

const identifier = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const fingerprint = /^sha256:[0-9a-f]{64}$/;
const workspace = /^pw_[A-Za-z0-9_-]{32,96}$/;
const context = /^ws_[A-Za-z0-9_-]{32,96}$/;
const policies = new Set([
  "auto_storyboard",
  "fixed_5",
  "fixed_10",
  "fixed_12",
  "fixed_15",
]);
const modes = new Set(["t2va", "i2va", "fl2va", "l2va", "ref2va"]);
const codes = new Set([
  "hard_content_crosses_boundary",
  "native_mapping_unavailable",
  "required_asset_missing",
  "managed_execution_qualification_pending",
  "managed_execution_unsupported",
  "local_reference_unavailable",
  "sequence_reference_capacity_exceeded",
  "continuation_head_not_quiet",
  "fixed_segment_too_long_to_continue",
  "continuation_shot_change_too_late",
]);
const joinSettings = new Set<string>(SEGMENT_JOINS);
const joinPolicies = new Set(["cut", "continuation_v1"]);
const cas = [
  "workspace_handle",
  "expected_workspace_revision",
  "expected_workspace_fingerprint",
];
const plan = [...cas, "planning_context_id", "expected_planning_revision"];
const payloadKeys: Record<PlanningAction, readonly string[]> = {
  prepare_context: [
    ...cas,
    "context_workspace_handle",
    "expected_report_revision",
    "expected_report_fingerprint",
    "expected_planning_revision",
    "target_seconds",
    "policy",
  ],
  admit_storyboard: [...plan, "source_kind", "typed_rows", "user_reviewed"],
  propose: [...plan, "admission_id"],
  import_plan: [...plan, "proposal_id"],
  read_plan: plan,
  begin_reference_still: [...plan, "proposal_id"],
  complete_reference_still: [
    ...plan,
    "proposal_id",
    "operation_id",
    "filename",
    "subfolder",
  ],
  cancel_reference_still: [...plan, "proposal_id", "operation_id"],
};
// Optional members: absent means the default join, no boundary switched to a cut, and a plan that
// runs in the task mode it was planned in.
const optionalPayloadKeys: Partial<Record<PlanningAction, readonly string[]>> =
  {
    prepare_context: ["segment_joins", "opening_source"],
    propose: ["cut_boundaries_milliseconds", "reference_route"],
  };
function reject(): never {
  throw new Error("invalid production planning contract");
}
function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return reject();
  const wire = value as Record<string, unknown>;
  if (
    Object.keys(wire).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(wire, key))
  )
    return reject();
  return wire;
}
function text(value: unknown, pattern = identifier): string {
  if (typeof value !== "string" || !pattern.test(value)) return reject();
  return value;
}
function integer(value: unknown, min = 1, max = 1_000_000): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    return reject();
  return value;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) return reject();
  return value;
}
function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") return reject();
  return value;
}
function strings(
  value: unknown,
  max: number,
  pattern = identifier,
): readonly string[] {
  return Object.freeze(array(value, max).map((row) => text(row, pattern)));
}
function enumCodes(value: unknown): readonly string[] {
  // Codes are distinct members of the closed set, so the set's size is the bound.
  const rows = strings(value, codes.size);
  if (rows.some((row) => !codes.has(row)) || new Set(rows).size !== rows.length)
    return reject();
  return rows;
}
function content(value: unknown, max = 8192): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.includes("\0")
  )
    return reject();
  return value;
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const MAX_REFERENCE_SUBJECT_CODE_POINTS = 400;
const SUBJECT_TEXT_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

// CRITICAL: this is the browser's copy of the backend's `require_subject_text`, and the two must
// agree on every request: both read the text in its NFC form, count code points there (not UTF-16
// units), allow 1 to 400 of them, and refuse an edge space and any control, format or line-separator
// character. If this end accepted a text the backend refuses, the plan would be proposed and then
// refused at its first still; if it refused one the backend accepts, the user could not use it. The
// shared route fixture pins both ends, and its `expands_under_nfc` case
// is the one a count of the raw text gets wrong (300 characters that become 600).
export function isReferenceSubjectText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const composed = value.normalize("NFC");
  const count = Array.from(composed).length;
  return (
    count >= 1 &&
    count <= MAX_REFERENCE_SUBJECT_CODE_POINTS &&
    composed === composed.trim() &&
    !SUBJECT_TEXT_FORBIDDEN.test(composed)
  );
}

/**
 * What the field holds, made safe to keep: the NFC form, a line break or tab turned into one space,
 * any other control or format character dropped, and at most 400 code points. An edge space stays,
 * so that a word being typed is not eaten; `referenceSubjectToSend` removes it.
 */
export function cleanReferenceSubject(value: string): string {
  const composed = value
    .normalize("NFC")
    .replace(/[\p{Zl}\p{Zp}\r\n\t]+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "");
  return Array.from(composed)
    .slice(0, MAX_REFERENCE_SUBJECT_CODE_POINTS)
    .join("");
}

/** The text `propose` carries, or `undefined` when the field holds nothing to send. */
export function referenceSubjectToSend(
  value: string | undefined,
): string | undefined {
  const trimmed = cleanReferenceSubject(value ?? "").trim();
  return isReferenceSubjectText(trimmed) ? trimmed : undefined;
}

function checkReferenceRoute(value: unknown): void {
  const origin = (value as Record<string, unknown> | null)?.origin;
  if (origin === "user_references") {
    object(value, ["origin"]);
    return;
  }
  if (origin !== "text_only") return reject();
  const wire = object(value, [
    "origin",
    "asset_binding_fingerprint",
    "steps",
    "fast_generation",
    // The member is optional and never null: a request without a subject text has no key for it.
    ...(Object.hasOwn(value as object, "subject_text") ? ["subject_text"] : []),
  ]);
  text(wire.asset_binding_fingerprint, fingerprint);
  integer(wire.steps, 1, MAX_REFERENCE_STILL_STEPS);
  boolean(wire.fast_generation);
  if (
    Object.hasOwn(wire, "subject_text") &&
    !isReferenceSubjectText(wire.subject_text)
  )
    return reject();
}

// The backend's `SequenceExecutionDescriptorV1`: a text-only plan has a card, and a plan with the
// user's references never does. Both ends read the same cases.
export function decodeExecutionDescriptor(value: unknown): ExecutionDescriptor {
  const wire = object(value, ["schema", "execution_mode", "origin", "card"]);
  if (
    wire.schema !== EXECUTION_DESCRIPTOR_SCHEMA ||
    wire.execution_mode !== "ref2va"
  )
    return reject();
  if (wire.origin === "user_references") {
    if (wire.card !== null) return reject();
  } else if (wire.origin === "text_only") {
    const card = object(wire.card, [
      "state",
      "recipe_key",
      "receipt_fingerprint",
    ]);
    text(card.recipe_key, fingerprint);
    if (card.state === "ready") text(card.receipt_fingerprint, fingerprint);
    else if (card.state !== "pending" || card.receipt_fingerprint !== null)
      return reject();
  } else return reject();
  return freeze(structuredClone(wire)) as ExecutionDescriptor;
}

const STILL_FOLDER = "h3-context/stills";

function checkStillRun(value: unknown): void {
  const wire = object(value, [
    "operation_id",
    "output_prefix",
    "text",
    "noise_seed",
    "steps",
    "fast_generation",
    "sampler_name",
    "scheduler",
    "denoise",
    "shift_video",
    "shift_audio",
    "width",
    "height",
  ]);
  const operation = text(wire.operation_id);
  // The graph saves under this prefix and nowhere else.
  if (wire.output_prefix !== `${STILL_FOLDER}/${operation}/still`)
    return reject();
  content(wire.text, 65536);
  integer(wire.noise_seed, 0, 2 ** 52 - 1);
  integer(wire.steps, 1, MAX_REFERENCE_STILL_STEPS);
  boolean(wire.fast_generation);
  text(wire.sampler_name);
  text(wire.scheduler);
  integer(wire.denoise, 1, 1);
  for (const shift of [wire.shift_video, wire.shift_audio]) content(shift, 16);
  integer(wire.width, 16, 8192);
  integer(wire.height, 16, 8192);
}

function checkCardFile(value: unknown): void {
  const wire = object(value, ["locator", "image_digest"]);
  const digest = text(wire.image_digest, fingerprint);
  if (wire.locator !== `${STILL_FOLDER}/${digest.slice("sha256:".length)}.png`)
    return reject();
}

/** The selected video of a `prepare_context`: a locator and the identity the server issued. */
function checkOpeningSelection(value: unknown): void {
  const wire = object(value, ["locator", "source_identity"]);
  if (
    typeof wire.locator !== "string" ||
    !wire.locator ||
    wire.locator.length > 512
  )
    return reject();
  const identity = object(wire.source_identity, [
    "schema",
    "kind",
    "receipt_handle",
    "source_fingerprint",
  ]);
  if (
    identity.schema !== "h3.context.input_geometry.receipt.v3" ||
    identity.kind !== "video"
  )
    return reject();
  // IMPORTANT: the length is the server's choice inside the shared pattern; it issues
  // `secrets.token_urlsafe(40)`, 54 characters. A fixed length here refuses every real opening
  // video before the request is sent, and only a handle of the server's length shows it.
  text(identity.receipt_handle, receiptHandle);
  text(identity.source_fingerprint, fingerprint);
}

export function encodeProductionPlanningAction(
  requestId: string,
  action: PlanningAction,
  payload: Record<string, unknown>,
) {
  text(requestId);
  if (!Object.hasOwn(payloadKeys, action)) return reject();
  const optional = (optionalPayloadKeys[action] ?? []).filter((key) =>
    Object.hasOwn(payload, key),
  );
  const wire = object(payload, [...payloadKeys[action], ...optional]);
  text(wire.workspace_handle, workspace);
  integer(wire.expected_workspace_revision);
  text(wire.expected_workspace_fingerprint, fingerprint);
  integer(
    wire.expected_planning_revision,
    action === "prepare_context" ? 0 : 1,
  );
  if (action === "prepare_context") {
    text(wire.context_workspace_handle, context);
    integer(wire.expected_report_revision, 0);
    text(wire.expected_report_fingerprint, fingerprint);
    integer(wire.target_seconds, 4, 60);
    if (!policies.has(text(wire.policy))) return reject();
    if (
      Object.hasOwn(wire, "segment_joins") &&
      !joinSettings.has(text(wire.segment_joins))
    )
      return reject();
    if (Object.hasOwn(wire, "opening_source"))
      checkOpeningSelection(wire.opening_source);
  } else text(wire.planning_context_id);
  if (action === "propose") {
    text(wire.admission_id);
    if (Object.hasOwn(wire, "reference_route"))
      checkReferenceRoute(wire.reference_route);
    if (Object.hasOwn(wire, "cut_boundaries_milliseconds")) {
      const switched = array(wire.cut_boundaries_milliseconds, 14).map((row) =>
        integer(row, 1, 59999),
      );
      if (
        switched.some((row, index) => index > 0 && row <= switched[index - 1]!)
      )
        return reject();
    }
  }
  if (Object.hasOwn(wire, "proposal_id")) text(wire.proposal_id);
  if (Object.hasOwn(wire, "operation_id")) text(wire.operation_id);
  if (action === "complete_reference_still") {
    // Bounded text only: the backend decides whether it names this run's file.
    for (const [value, limit] of [
      [wire.filename, 128],
      [wire.subfolder, 256],
    ] as const)
      if (typeof value !== "string" || value.length > limit) return reject();
  }
  if (action === "admit_storyboard") {
    boolean(wire.user_reviewed);
    const rows = array(wire.typed_rows, 64);
    if (wire.source_kind === "canonical_optimized_prompt") {
      if (rows.length || wire.user_reviewed) return reject();
    } else if (
      wire.source_kind !== "user_reviewed_typed_rows" ||
      wire.user_reviewed !== true ||
      !rows.length
    )
      return reject();
    rows.forEach((row) => {
      const shot = object(row, [
        "schema",
        "shot_id",
        "ordinal",
        "start_milliseconds",
        "end_milliseconds",
        "text",
        "subject_ids",
        "asset_ids",
        "exact_dialogue",
        "visible_text",
        "hard_boundary",
        "source_span",
      ]);
      if (shot.schema !== "h3.context.storyboard_shot.v1") return reject();
      text(shot.shot_id);
      integer(shot.ordinal, 1, 64);
      integer(shot.start_milliseconds, 0, 59999);
      integer(shot.end_milliseconds, 1, 60000);
      if (
        (shot.end_milliseconds as number) <= (shot.start_milliseconds as number)
      )
        return reject();
      content(shot.text);
      strings(shot.subject_ids, 64);
      strings(shot.asset_ids, 64);
      boolean(shot.hard_boundary);
      array(shot.exact_dialogue, 64).forEach((row) => content(row));
      array(shot.visible_text, 64).forEach((row) => content(row));
      const span = array(shot.source_span, 2);
      if (span.length !== 2) return reject();
      span.forEach((row) => integer(row, 0, 65536));
    });
  }
  const result = {
    schema: PRODUCTION_PLANNING_ACTION_SCHEMA,
    request_id: requestId,
    action,
    payload,
  };
  const serialized = JSON.stringify(result);
  if (new TextEncoder().encode(serialized).byteLength > 262144) return reject();
  return freeze(JSON.parse(serialized) as typeof result);
}

export function planningSelectors(
  projection: PlanningProjection,
): Record<string, unknown> {
  return {
    workspace_handle: projection.workspace_handle,
    expected_workspace_revision: projection.workspace_revision,
    expected_workspace_fingerprint: projection.workspace_fingerprint,
    planning_context_id: projection.planning_context_id,
    expected_planning_revision: projection.planning_revision,
  };
}

export function decodeProductionPlanningResponse(
  value: unknown,
): PlanningResponse {
  if (JSON.stringify(value)?.length > 1_048_576) return reject();
  const schema = (value as Record<string, unknown> | null)?.schema;
  if (schema === PRODUCTION_PLANNING_PROJECTION_SCHEMA) {
    const continues = Object.hasOwn(Object(value), "opening_source");
    const wire = object(value, [
      ...(continues ? ["opening_source"] : []),
      "schema",
      "request_id",
      "workspace_handle",
      "workspace_id",
      "workspace_revision",
      "workspace_fingerprint",
      "planning_context_id",
      "planning_revision",
      "source_duration_seconds",
      "target_seconds",
      "policy",
      "segment_joins",
      "admission_id",
      "proposal",
    ]);
    text(wire.request_id);
    text(wire.workspace_handle, workspace);
    text(wire.workspace_id);
    integer(wire.workspace_revision);
    text(wire.workspace_fingerprint, fingerprint);
    text(wire.planning_context_id);
    integer(wire.planning_revision);
    integer(wire.source_duration_seconds, 4, 15);
    integer(wire.target_seconds, 4, 60);
    if (!policies.has(text(wire.policy))) return reject();
    if (!joinSettings.has(text(wire.segment_joins))) return reject();
    if (continues) {
      const source = object(wire.opening_source, [
        "width",
        "height",
        "duration_milliseconds",
        "has_sound",
      ]);
      integer(source.width, 1, 32768);
      integer(source.height, 1, 32768);
      integer(source.duration_milliseconds, 1, 86_400_000);
      boolean(source.has_sound);
    }
    if (wire.admission_id !== null) text(wire.admission_id);
    if (wire.proposal !== null) {
      const described = Object.hasOwn(Object(wire.proposal), "execution");
      const still = ["still_run", "card_file"].filter((key) =>
        Object.hasOwn(Object(wire.proposal), key),
      );
      const proposal = object(wire.proposal, [
        "proposal_id",
        "revision",
        "fingerprint",
        "importable",
        "blocker_codes",
        "start_hold_codes",
        "segments",
        ...(described ? ["execution"] : []),
        ...still,
      ]);
      // A text-only film is still planned as text; one with the user's references as Ref2VA.
      const descriptor = described
        ? decodeExecutionDescriptor(proposal.execution)
        : null;
      const describedMode =
        descriptor === null
          ? null
          : descriptor.origin === "text_only"
            ? "t2va"
            : "ref2va";
      // Only a pending card has a run to make it, and only a ready card has a file.
      if (still.includes("still_run")) {
        if (descriptor?.card?.state !== "pending") return reject();
        checkStillRun(proposal.still_run);
      }
      if (still.includes("card_file")) {
        if (descriptor?.card?.state !== "ready") return reject();
        checkCardFile(proposal.card_file);
      }
      text(proposal.proposal_id);
      integer(proposal.revision);
      text(proposal.fingerprint, fingerprint);
      boolean(proposal.importable);
      const blockers = enumCodes(proposal.blocker_codes);
      enumCodes(proposal.start_hold_codes);
      if (
        proposal.importable !== (blockers.length === 0) ||
        wire.admission_id === null
      )
        return reject();
      const segments = array(proposal.segments, 15);
      if (!segments.length) return reject();
      const ids = new Set<string>();
      let duration = 0;
      segments.forEach((row, index) => {
        const segment = object(row, [
          "segment_id",
          "ordinal",
          "task_mode",
          "duration_seconds",
          "join_policy",
          "local_prompt",
        ]);
        const id = text(segment.segment_id);
        if (
          ids.has(id) ||
          integer(segment.ordinal, 1, 15) !== index + 1 ||
          !modes.has(text(segment.task_mode)) ||
          (describedMode !== null && segment.task_mode !== describedMode) ||
          !joinPolicies.has(text(segment.join_policy)) ||
          // Segment 1 is joined exactly to a video the plan continues. With one it may be a cut
          // only in a plan blocked because its fixed length cannot be joined.
          (index === 0 &&
            (segment.join_policy === "continuation_v1"
              ? !continues
              : continues &&
                !blockers.includes("fixed_segment_too_long_to_continue")))
        )
          return reject();
        ids.add(id);
        duration += integer(segment.duration_seconds, 4, 15);
        content(segment.local_prompt, 65536);
      });
      if (duration !== wire.target_seconds) return reject();
    }
    return freeze(structuredClone(wire)) as PlanningProjection;
  }
  if (schema !== PRODUCTION_AUTOMATIC_PLAN_SCHEMA) return reject();
  const wire = object(value, [
    "schema",
    "request_id",
    "workspace_id",
    "workspace_revision",
    "workspace_fingerprint",
    "proposal_id",
    "proposal_revision",
    "proposal_fingerprint",
    "plan_fingerprint",
    "segment_ids",
    "materialization_receipt_fingerprints",
    "cut_boundary_receipts",
    "manifest_fingerprints",
    "reconstruction_order",
    "start_hold_codes",
    "startable",
  ]);
  text(wire.request_id);
  text(wire.workspace_id);
  integer(wire.workspace_revision);
  text(wire.workspace_fingerprint, fingerprint);
  text(wire.proposal_id);
  integer(wire.proposal_revision);
  text(wire.proposal_fingerprint, fingerprint);
  text(wire.plan_fingerprint, fingerprint);
  const ids = strings(wire.segment_ids, 15);
  if (!ids.length || new Set(ids).size !== ids.length) return reject();
  const receipts = strings(
    wire.materialization_receipt_fingerprints,
    15,
    fingerprint,
  );
  const manifests = strings(wire.manifest_fingerprints, 15, fingerprint);
  const order = strings(wire.reconstruction_order, 15);
  const cuts = array(wire.cut_boundary_receipts, 14);
  if (
    receipts.length !== ids.length ||
    manifests.length !== ids.length ||
    order.length !== ids.length ||
    order.some((id, i) => id !== ids[i]) ||
    cuts.length !== ids.length - 1
  )
    return reject();
  let boundary = 0;
  cuts.forEach((row, index) => {
    // IMPORTANT: the schema alone picks the closed key set. A receipt of a version this reader does
    // not know takes the cut key set, fails it and is refused; it is never read as a cut.
    const joined =
      typeof row === "object" &&
      row !== null &&
      (row as Record<string, unknown>).schema ===
        PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA;
    const cut = object(row, [
      "schema",
      "predecessor_segment_id",
      "successor_segment_id",
      "boundary_milliseconds",
      "join_policy",
      "predecessor_artifact_required",
      ...(joined ? ["route", "trim_receipt_fingerprint"] : []),
    ]);
    const next = integer(cut.boundary_milliseconds, 1, 59999);
    if (
      cut.schema !==
        (joined
          ? PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA
          : PRODUCTION_CUT_BOUNDARY_RECEIPT_SCHEMA) ||
      cut.predecessor_segment_id !== ids[index] ||
      cut.successor_segment_id !== ids[index + 1] ||
      cut.join_policy !== (joined ? "continuation_v1" : "cut") ||
      cut.predecessor_artifact_required !== joined ||
      next <= boundary
    )
      return reject();
    if (joined) {
      text(cut.trim_receipt_fingerprint, fingerprint);
      if (cut.route !== CONTINUATION_ROUTE) return reject();
    }
    boundary = next;
  });
  const holds = enumCodes(wire.start_hold_codes);
  if (boolean(wire.startable) !== (holds.length === 0)) return reject();
  return freeze(structuredClone(wire)) as AutomaticPlanProjection;
}
