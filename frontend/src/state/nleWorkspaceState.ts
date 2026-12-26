// Pure session state projected by the NLE workspace.
//
// Everything here is mount memory. It holds opaque identifiers, revisions, fingerprints,
// enumerated statuses, view geometry and explicit user script/storyboard drafts. No media bytes,
// paths, URLs, credentials or provider payloads. Draft persistence requires explicit consent.

import type { NleSurfaceCapability } from "../contracts/nleSurfaceCapability";
import type {
  ContinuationUnavailableReason,
  ManagedReadiness,
} from "../contracts/managedQualificationCodec";
import {
  DEFAULT_SEGMENT_JOINS,
  continuousJoinSuccessors,
  type AutomaticPlanProjection,
  type PlanningProjection,
  type SegmentJoins,
  type SegmentationPolicy,
} from "../contracts/productionPlanningCodec";
import type {
  ProductionAuthoringImportReceipt,
  ProductionAuthoringImportReceiptV2,
  ProductionAuthoringImportRequest,
} from "../contracts/productionAuthoringImportCodec";
import type { ProductionAuthoringImportRefusal } from "../host/productionAuthoringImportClient";
import { PIN_FRAMES } from "../contracts/continuationLattice";
import {
  initialClipTransitionState,
  type ClipTransitionState,
} from "./clipTransitionState";
import type { ProductionSegment } from "../contracts/productionWorkbenchCodec";
import type { OutputCapability } from "../contracts/authoringOutputCodec";
import type {
  ManagedSequenceProjection,
  ManagedSequenceSlotState,
} from "../host/managedSequenceClient";
import type { ManagedSerialReattachResult } from "../host/managedSequenceRunnerContract";
import type { SequenceRunnerDiagnostics } from "../host/managedSequenceDiagnostics";
import type { ReferenceRouteReason } from "../host/referenceRouteReason";
import type { ManagedGenerationDecision } from "../host/templateAcceleration";
import type {
  OverlayBounds,
  OverlayInternalPane,
} from "../runtime/nleOverlayGeometry";
import {
  DEFAULT_NLE_LAYOUT,
  type NleLayout,
} from "../runtime/nleLayoutGeometry";

export const NLE_CLOSE_REASONS = Object.freeze([
  "explicit_close",
  "escape",
  "function_switch",
  "top_level_navigation",
  "capability_or_mount_failure",
  "view_destroy",
] as const);
export type NleCloseReason = (typeof NLE_CLOSE_REASONS)[number];

export type NleSurfaceStatus =
  | "compact_ready"
  | "opening"
  | "expanded"
  | "closing"
  | "compact_unsupported"
  | "disposed";

export type NleSurfaceState = Readonly<{
  status: NleSurfaceStatus;
  capability: NleSurfaceCapability | null;
  bounds: OverlayBounds;
  pane: OverlayInternalPane;
  /** the three splitter positions as workspace shares; resolved against the stage. */
  layout: NleLayout;
  /** The last recorded close reason; cleared when the next open succeeds. */
  lastCloseReason: NleCloseReason | null;
  /** Monotonic open generation so late async work cannot remount a closed view. */
  generation: number;
}>;

export type NleImportStatus =
  | "idle"
  | "ensuring_target"
  | "importing"
  | "succeeded"
  | "uncertain"
  | "refused";

export type NleImportState = Readonly<{
  status: NleImportStatus;
  editorStatus: "unverified" | "ready" | "needs_action";
  requestId: string | null;
  /** The exact captured request retained for explicit same-ID replay after a lost response. */
  request: ProductionAuthoringImportRequest | null;
  receipt:
    | ProductionAuthoringImportReceipt
    | ProductionAuthoringImportReceiptV2
    | null;
  refusal: ProductionAuthoringImportRefusal | "target_unavailable" | null;
  highlightedAssetIds: readonly string[];
}>;

export type NlePlanningStatus =
  | "idle"
  | "preparing"
  | "prepared"
  | "admitting"
  | "admitted"
  | "proposing"
  | "proposed"
  | "importing"
  | "imported"
  | "error";

export type StoryboardShotDraft = Readonly<{
  shotId: string;
  ordinal: number;
  startMilliseconds: number;
  endMilliseconds: number;
  text: string;
  hardBoundary: boolean;
}>;

export type NlePlanningState = Readonly<{
  /** User draft; session memory unless explicitly exported or recovery is enabled. */
  script?: string;
  targetSeconds: number;
  policy: SegmentationPolicy;
  status: NlePlanningStatus;
  projection: PlanningProjection | null;
  plan: AutomaticPlanProjection | null;
  /** Identity of the Production workspace the projection/plan were derived from. */
  boundWorkspaceFingerprint: string | null;
  storyboardReviewOpen: boolean;
  storyboardRows: readonly StoryboardShotDraft[];
  error: string | null;
  /** The join setting the next prepare asks for; session state, never saved in the project. */
  segmentJoins?: SegmentJoins;
  /**
   * What the user wrote in "Subject for the reference picture" (one line, cleaned as it is typed);
   * session state, never saved in the project. Empty is today's behaviour: the member is not sent.
   */
  referenceSubject?: string;
  /**
   * Whether a text-only film makes a reference picture first. The user's choice, on by default;
   * session state, never saved in the project. Only `false` changes anything: the proposal then
   * asks for no route, so every segment is generated from its own text.
   */
  referencePicture?: boolean;
  /**
   * The Load Video node whose video the film continues, or "" for none; session state, never saved
   * in the project.
   */
  openingVideo?: string;
  /**
   * The file that node held when the user chose it. Page memory only: never shown, stored, logged
   * or exported. Prepare sends nothing unless the node still holds it.
   */
  openingVideoFile?: string;
  /** The node no longer held that file: the user chooses again, and Prepare is held until then. */
  openingVideoChooseAgain?: boolean;
  /** Continuous boundaries (milliseconds) the user switched to cuts; propose sends them. */
  cutBoundaries?: readonly number[];
  /**
   * The capability the last readiness report found missing for a continuous join, or null once a
   * report found it available. It disables the continuous setting; it never restores it by itself.
   */
  continuationUnavailable?: ContinuationUnavailableReason | null;
  /** Why the last proposal did not run on the reference route; null when it did or never asked. */
  referenceRouteNotice?: ReferenceRouteReason | null;
}>;

export type NleReadinessStatus =
  "idle" | "requesting" | "held" | "ready" | "error";

export type NleReadinessState = Readonly<{
  status: NleReadinessStatus;
  readiness: ManagedReadiness | null;
  boundPlanFingerprint: string | null;
  error: string | null;
}>;

export type NleSequenceUiState =
  | "idle"
  | "starting"
  | "attached_current_child"
  | "detach_ready"
  | "detaching"
  | "safe_to_leave"
  | "reattach_reconciling"
  | "current_segment_completed"
  | "current_segment_still_owned"
  | "paused_unknown_ownership"
  | "resume_ready"
  | "workflow_not_current"
  | "recovery_unavailable_or_expired"
  | "finished"
  | "cancelled"
  | "failed";

/**
 * A sequence that is over: it succeeded (`finished`) or the user cancelled it (`cancelled`). The two
 * differ only in what the pane says. IMPORTANT: every "is it over" check must accept both, or a
 * cancelled sequence keeps Start disabled, keeps polling, or offers Cancel again.
 */
export function sequenceHasEnded(ui: NleSequenceUiState): boolean {
  return ui === "finished" || ui === "cancelled";
}

/**
 * A parent state the server never leaves. It says the parent is over, not that its slots have
 * stopped moving: see `projectionRowsAreFinal`.
 */
export function projectionIsTerminal(
  projection: ManagedSequenceProjection,
): boolean {
  return projection.state === "succeeded" || projection.state === "cancelled";
}

/** The slot states the host still owns: a segment is bound to, queued in or finishing in the host. */
export const NLE_IN_FLIGHT_SLOT_STATES: readonly ManagedSequenceSlotState[] = [
  "bound",
  "submitted",
  "running",
  "artifact_verified",
];

/**
 * Whether the slot rows of a projection are the sequence's last: the parent is over and no slot is
 * in flight.
 *
 * CRITICAL: a cancelled parent is not enough. The server keeps a host-owned slot through a Cancel
 * and accepts the segment's late artifact and terminal, so the rows of a cancelled parent still
 * move until nothing is in flight. Treating the parent's state as final rows freezes a segment
 * that has ended at "generating" under a chip that says the sequence is cancelled. Never fill a
 * slot's state in from `ui` either: that would invent an outcome the server did not report.
 */
export function projectionRowsAreFinal(
  projection: ManagedSequenceProjection,
): boolean {
  return (
    projectionIsTerminal(projection) &&
    !projection.slots.some((slot) =>
      (NLE_IN_FLIGHT_SLOT_STATES as readonly string[]).includes(slot.state),
    )
  );
}

/**
 * Whether the slot rows on screen can be the final rows of a sequence the pane says is over.
 *
 * IMPORTANT: `ui` comes from the runner and the rows come only from a projection the server
 * returned. A run that ends while the view is gone, or between two reads, leaves the two apart.
 * The rows then stay as last read and are marked as not current. A slot state is never filled in
 * from `ui`: that would invent an outcome the server did not report, and a rewritten row would
 * pass for one it read.
 */
export function sequenceRowsAreCurrent(
  ui: NleSequenceUiState,
  projection: ManagedSequenceProjection | null,
  lastReadFailed = false,
): boolean {
  if (projection === null) return true;
  if (sequenceHasEnded(ui)) return projectionRowsAreFinal(projection);
  // A failed run polls no more, so a lost read is the only sign its rows are behind. A local
  // failure leaves the server's parent active, so the rows alone never show it.
  return !(ui === "failed" && lastReadFailed);
}

/** The sequence with `lastReadFailed` set; the same object when it already says so. */
export function withLastReadFailed(
  sequence: NleSequenceState,
  failed: boolean,
): NleSequenceState {
  if ((sequence.lastReadFailed ?? false) === failed) return sequence;
  return Object.freeze({ ...sequence, lastReadFailed: failed });
}

export type NleSequenceState = Readonly<{
  diagnostics?: SequenceRunnerDiagnostics | null;
  ui: NleSequenceUiState;
  parentSequenceId: string | null;
  recoveryExpiresAtEpochMs: number | null;
  projection: ManagedSequenceProjection | null;
  etag: string | null;
  /**
   * The last read of the managed-sequence route failed, so the rows may be older than the server's.
   * Written only when it changes, so a sequence that never lost a read has no such member.
   */
  lastReadFailed?: boolean;
  reattach: ManagedSerialReattachResult | null;
  failure: string | null;
  /** The node class a canvas refusal names, for the message's `{node}`. */
  failureNode?: string | null;
  polling: boolean;
  busy: boolean;
  /** The question asked before a longer video replaces the workflow in the tab is open. */
  replaceQuestion?: boolean;
  /**
   * What the last Start decided about fast generation, with the notice when the setting was on but
   * the sequence runs on the standard path. Absent until a Start decides; a new Start replaces it,
   * and it never changes whether Start is enabled.
   */
  fastGeneration?: ManagedGenerationDecision | null;
}>;

/** A one-shot request for the sidebar to select a Production function (consumed by generation). */
export type NleFunctionRequest = Readonly<{
  id: "clip_editor" | "production_workbench";
  generation: number;
}>;

/** The render capability as last read; `null` until the overlay reads it. */
export type NleRenderState = Readonly<{
  status: "unread" | "reading" | "read";
  capability: OutputCapability | null;
}>;

export type NleWorkspaceState = Readonly<{
  surface: NleSurfaceState;
  import: NleImportState;
  planning: NlePlanningState;
  readiness: NleReadinessState;
  sequence: NleSequenceState;
  functionRequest: NleFunctionRequest;
  render: NleRenderState;
  clipTransition: ClipTransitionState;
}>;

export const NLE_DEFAULT_TARGET_SECONDS = 60;
export const NLE_MAX_TARGET_SECONDS = 60;
export const NLE_MIN_TARGET_SECONDS = 4;

export const initialNleSurfaceState: NleSurfaceState = Object.freeze({
  status: "compact_ready",
  capability: null,
  bounds: Object.freeze({ width: 0, height: 0 }),
  pane: "assets",
  layout: DEFAULT_NLE_LAYOUT,
  lastCloseReason: null,
  generation: 0,
});

export const initialNleImportState: NleImportState = Object.freeze({
  status: "idle",
  editorStatus: "unverified",
  requestId: null,
  request: null,
  receipt: null,
  refusal: null,
  highlightedAssetIds: Object.freeze([]),
});

export const initialNlePlanningState: NlePlanningState = Object.freeze({
  script: "",
  targetSeconds: NLE_DEFAULT_TARGET_SECONDS,
  policy: "auto_storyboard",
  status: "idle",
  projection: null,
  plan: null,
  boundWorkspaceFingerprint: null,
  storyboardReviewOpen: false,
  storyboardRows: Object.freeze([]),
  error: null,
  segmentJoins: DEFAULT_SEGMENT_JOINS,
  referenceSubject: "",
  referencePicture: true,
  openingVideo: "",
  openingVideoFile: "",
  openingVideoChooseAgain: false,
  cutBoundaries: Object.freeze([]),
  continuationUnavailable: null,
  referenceRouteNotice: null,
});

export const initialNleReadinessState: NleReadinessState = Object.freeze({
  status: "idle",
  readiness: null,
  boundPlanFingerprint: null,
  error: null,
});

export const initialNleSequenceState: NleSequenceState = Object.freeze({
  ui: "idle",
  parentSequenceId: null,
  recoveryExpiresAtEpochMs: null,
  projection: null,
  etag: null,
  reattach: null,
  failure: null,
  polling: false,
  busy: false,
});

export const initialNleWorkspaceState: NleWorkspaceState = Object.freeze({
  surface: initialNleSurfaceState,
  import: initialNleImportState,
  planning: initialNlePlanningState,
  readiness: initialNleReadinessState,
  sequence: initialNleSequenceState,
  functionRequest: Object.freeze({ id: "clip_editor", generation: 0 }),
  render: Object.freeze({ status: "unread", capability: null }),
  clipTransition: initialClipTransitionState,
});

export function clampTargetSeconds(value: number): number {
  if (!Number.isFinite(value)) return NLE_DEFAULT_TARGET_SECONDS;
  return Math.min(
    NLE_MAX_TARGET_SECONDS,
    Math.max(NLE_MIN_TARGET_SECONDS, Math.round(value)),
  );
}

/**
 * A planning projection or plan is stale once the Production workspace it was derived from
 * has moved: a material edit invalidates storyboard admission and proposal approval.
 */
export function planningIsStale(
  planning: NlePlanningState,
  currentWorkspaceFingerprint: string | undefined,
): boolean {
  return (
    planning.boundWorkspaceFingerprint !== null &&
    planning.boundWorkspaceFingerprint !== currentWorkspaceFingerprint
  );
}

/**
 * Whether the plan's segments are already published in its workspace. The server starts nothing
 * more from such a plan, because a second run would be refused only when its last segment ends.
 * A new import clears the results.
 */
export function planAlreadyGenerated(
  planning: NlePlanningState,
  production:
    | Readonly<{
        workspaceId: string;
        workspaceRevision: number;
        runState: string;
        generationSequence: unknown;
      }>
    | undefined,
): boolean {
  return (
    planning.plan !== null &&
    production !== undefined &&
    production.workspaceId === planning.plan.workspace_id &&
    // A later edit of the workspace keeps the results; a production view still older than a
    // new import holds the previous plan's, and says nothing about this one.
    production.workspaceRevision >= planning.plan.workspace_revision &&
    production.generationSequence !== null &&
    production.runState === "succeeded"
  );
}

export function readinessIsStale(
  readiness: NleReadinessState,
  planFingerprint: string | undefined,
): boolean {
  return (
    readiness.boundPlanFingerprint !== null &&
    readiness.boundPlanFingerprint !== planFingerprint
  );
}

/**
 * The segments the live automatic plan joins continuously to their predecessor: empty unless the
 * browser holds an imported plan bound to the current Production workspace. After any edit of the
 * workspace (a replace included) the plan is stale and the set is empty, so a boundary is again
 * named by its relation alone.
 */
export function liveContinuousJoins(
  planning: NlePlanningState | undefined,
  currentWorkspaceFingerprint: string | undefined,
): ReadonlySet<string> {
  if (
    planning === undefined ||
    planning.plan === null ||
    currentWorkspaceFingerprint === undefined ||
    planning.boundWorkspaceFingerprint !== currentWorkspaceFingerprint
  )
    return new Set();
  return continuousJoinSuccessors(planning.plan, planning.projection);
}

/**
 * The segments whose boundary the Production workbench names as a continuous join.
 *
 * CRITICAL: a published run decides whenever one exists. A delivered head trim of `PIN_FRAMES` is a
 * join, and a trim of 0 is not, whatever a live plan says: a degraded join keeps its predecessor
 * relation and the plan's continuous receipt, but it ran as its cut. Only a segment with no
 * published run falls back to the live plan's own receipts, a join that is planned and has not
 * run. Reading the plan first, or accepting either source, names a degraded join as joined;
 * dropping the run source loses the label after a selection change or a reload, which drop the
 * plan and keep the runs. Every other boundary, manual projects included, keeps its relation's
 * name.
 */
export function workbenchContinuousJoins(
  segments:
    | readonly Pick<ProductionSegment, "segmentId" | "deliveredGeometry">[]
    | undefined,
  planning: NlePlanningState | undefined,
  currentWorkspaceFingerprint: string | undefined,
): ReadonlySet<string> {
  const planned = liveContinuousJoins(planning, currentWorkspaceFingerprint);
  const joined = new Set<string>();
  for (const segment of segments ?? []) {
    const geometry = segment.deliveredGeometry;
    if (
      geometry !== null
        ? geometry.headTrimFrames === PIN_FRAMES
        : planned.has(segment.segmentId)
    )
      joined.add(segment.segmentId);
  }
  return joined;
}
