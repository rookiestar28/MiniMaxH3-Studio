import type { ComfyPromptHistoryObservationV1 } from "./comfyPromptHistory";
import type { ModelFileChoices } from "./modelFileSettings";
import type {
  AppModeInputs,
  AppModeStartOptions,
  AppModeStartResult,
  ProductionCanonicalLowering,
} from "./appMode";
import type {
  SequenceCoordinatorAction,
  SequenceCoordinatorResult,
} from "./sequenceCoordinator";
import type { SaveVideoArtifactEvent } from "./sidebarHost";
import type {
  SequenceMediaBindingSet,
  VisualSequenceMediaBindingSet,
} from "./sequenceMediaBindings";
import type { ManagedGenerationAcceleration } from "./templateAcceleration";
import type { OpeningSourceSelection } from "./inputGeometry";
import {
  createManagedSequenceReattachStore,
  type EligibleSegmentExecution,
  type ManagedSequenceAction,
  type ManagedSequenceChildAuthority,
  type ManagedSequenceMutationResult,
  type ManagedSequenceProjection,
  type ManagedSequenceState,
} from "./managedSequenceClient";

export type ManagedSequenceAuthorizationIntent = Readonly<{
  workspace_handle: string;
  expected_workspace_revision: number;
  expected_workspace_fingerprint: string;
  expected_plan_fingerprint: string;
  generation_plan_fingerprint: string;
  compiler_fingerprint: string;
  host_capability_fingerprint: string;
  // the closed value Start decided for the whole sequence; it rides in the authorization.
  generation_acceleration: ManagedGenerationAcceleration;
  explicit_intent: "generate_approved_sequence";
  // The digest of the user's chosen model files; absent when every file is automatic.
  asset_choice_fingerprint?: string;
  // What the user set on the canvas, read at Generate; absent when nothing was set.
  canvas_parameters?: import("./canvasParametersWire").CanvasParametersWire;
}>;

export type ManagedSerialSequenceStartIntent = Readonly<{
  authorization: ManagedSequenceAuthorizationIntent;
  qualificationFingerprint: string;
  segmentIds: readonly string[];
  sequenceTaskMode?: "t2va" | "i2va" | "l2va" | "fl2va" | "ref2va";
  // The frame set for a frame parent, the visual set for a closed-recipe Ref2VA parent.
  mediaBindings?: SequenceMediaBindingSet | VisualSequenceMediaBindingSet;
  // The video a plan continues. Sent with Start only, with a receipt nothing else has claimed.
  openingSource?: OpeningSourceSelection;
  // Browser memory only: the chosen file names every child loads. Never sent; the authorization
  // carries their digest.
  modelFiles?: ModelFileChoices;
}>;

type RunnerOwnedStartOptions = Omit<
  AppModeStartOptions,
  | "prepareManaged"
  | "expectedIdentity"
  | "onQueueSubmitted"
  | "preparedCanonicalPrompt"
  | "preparedSequenceMedia"
  // the runner alone builds the fast-generation request from the authorized value, so a
  // resolver's own options can never carry (or override) one.
  | "fastGeneration"
  | "modelFiles"
>;

export type ManagedSerialChildPlan = Readonly<{
  inputs: AppModeInputs;
  options?: RunnerOwnedStartOptions;
  // the value the backend echoed in this child's prepared context, decoded closed.
  generationAcceleration: ManagedGenerationAcceleration;
  // The parent's chosen-file digest as the backend echoed it; absent for an automatic parent.
  assetChoiceFingerprint?: string;
  canonicalLowering?: ProductionCanonicalLowering;
  preparedSequenceMedia?: import("./preparedSequenceMedia").AnyPreparedSequenceMedia;
  workflowAuthority: object;
  activeWorkflowFingerprint: string;
  previousOwnedProjectionFingerprint: string;
}>;

export type ManagedSerialArtifactObservation = Readonly<{
  promptId: string;
  outputNodeId: string;
  locator: SaveVideoArtifactEvent["locator"];
}>;

export type ManagedSerialReuseAuthority = Readonly<{
  artifactReceiptFingerprint: string;
  byteLength: number;
  terminalFingerprint: string;
}>;

export type ManagedSerialReattachDisposition =
  | "recovery_unavailable"
  | "current"
  | "waiting_for_current_child"
  | "artifact_authority_unavailable"
  | "resumable"
  | "terminal_reconciled";

export type ManagedSerialReattachResult = Readonly<{
  disposition: ManagedSerialReattachDisposition;
  parentState: ManagedSequenceState | null;
  activePromptId: string | null;
}>;

export type ManagedParentClient = Readonly<{
  send(
    requestId: string,
    action: ManagedSequenceAction,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ManagedSequenceMutationResult>;
  read(
    parentSequenceId: string,
    readAuthorityFingerprint: string,
    ifNoneMatch?: string,
    signal?: AbortSignal,
  ): Promise<
    Readonly<{
      status: 200 | 304;
      etag: string;
      projection: ManagedSequenceProjection | null;
    }>
  >;
}>;

export type ChildCoordinatorClient = Readonly<{
  send(
    requestId: string,
    action: SequenceCoordinatorAction,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SequenceCoordinatorResult>;
}>;

export type PromptHistoryClient = Readonly<{
  read(
    promptId: string,
    signal?: AbortSignal,
  ): Promise<ComfyPromptHistoryObservationV1>;
}>;

export type ManagedReattachStore = ReturnType<
  typeof createManagedSequenceReattachStore
>;

export type ManagedSerialAppModeStart = (
  inputs: AppModeInputs,
  options?: AppModeStartOptions,
) => Promise<AppModeStartResult>;

export type ManagedSerialResolveReuse = (
  segmentId: string,
  index: number,
) => Promise<ManagedSerialReuseAuthority | null>;

export type ManagedSerialResolveChild = (
  execution: EligibleSegmentExecution,
  contextWorkspaceHandle: string,
  index: number,
) => Promise<ManagedSerialChildPlan>;

export type ParentAuthority = Readonly<{
  parentSequenceId: string;
  authorizationFingerprint: string;
  readAuthorityFingerprint: string;
  state: ManagedSequenceState;
  revision: number;
  parentExpiresAtEpochMs: number | null;
}>;

export type ActiveSerialChild = {
  execution: EligibleSegmentExecution;
  child: ManagedSequenceChildAuthority;
  plan: ManagedSerialChildPlan;
  coordinator: SequenceCoordinatorResult | null;
  queuePromptId: string | null;
  timeoutMs: number;
  writtenOwnedProjectionFingerprint: string | null;
  runningChildRecorded: boolean;
  runningRecorded: boolean;
  artifactChildRecorded: boolean;
  artifactRecordedByParent: boolean;
  terminalChildRecorded: boolean;
  terminalKind: "success" | "error" | "interrupted" | null;
  terminalFingerprint: string | null;
  childReleased: boolean;
};

export type ReattachedTerminal = {
  segmentId: string;
  attemptEpoch: number;
  runHandle: string;
  queuePromptId: string;
  kind: "success" | "error" | "interrupted";
  result: SequenceCoordinatorResult;
  childReleased: boolean;
};

import { withSequenceFailureAttribution } from "./managedSequenceDiagnostics";

export class ManagedSerialSequenceRunnerError extends Error {
  readonly code:
    | "already_started"
    | "invalid_start_intent"
    | "pointer_unavailable"
    | "sequence_unavailable"
    | "child_authority_mismatch"
    | "model_choice_drift"
    | "workflow_identity_changed"
    | "queue_callback_incomplete"
    | "terminal_authority_unavailable"
    | "child_release_refused"
    | "sequence_media_changed"
    | "sequence_media_unavailable";

  constructor(
    code: ManagedSerialSequenceRunnerError["code"],
    attribution?: unknown,
  ) {
    super(code);
    this.name = "ManagedSerialSequenceRunnerError";
    this.code = code;
    // CRITICAL: decode immediately; retaining the response would retain private execution data.
    withSequenceFailureAttribution(this, attribution);
  }
}

export type ManagedSerialSequenceRunnerDependencies = {
  parentClient: ManagedParentClient;
  coordinatorClient: ChildCoordinatorClient;
  reattachStore: ManagedReattachStore;
  startChild: ManagedSerialAppModeStart;
  historyClient?: PromptHistoryClient;
  resolveReuse?: ManagedSerialResolveReuse;
  resolveChild: ManagedSerialResolveChild;
  // The stored choice, read only after a reattach, when this runner holds no Start snapshot.
  readModelFiles?: () => ModelFileChoices | undefined;
  // Whether the workflow the parent's children are bound to is the open one. `null`: no child is
  // bound yet, and the question is about the workflow where Generate was pressed (true when none).
  isWorkflowCurrent?: (workflowAuthority: object | null) => boolean;
};

export function assertManagedSerialSequenceRunnerDependencies({
  parentClient,
  coordinatorClient,
  reattachStore,
  startChild,
  resolveChild,
  resolveReuse,
  isWorkflowCurrent,
}: ManagedSerialSequenceRunnerDependencies): void {
  if (
    typeof parentClient?.send !== "function" ||
    typeof coordinatorClient?.send !== "function" ||
    typeof reattachStore?.replace !== "function" ||
    typeof startChild !== "function" ||
    typeof resolveChild !== "function" ||
    (resolveReuse !== undefined && typeof resolveReuse !== "function") ||
    (isWorkflowCurrent !== undefined && typeof isWorkflowCurrent !== "function")
  )
    throw new Error("managed serial runner dependency is unavailable");
}
