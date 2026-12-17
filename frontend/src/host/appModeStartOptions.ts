/** What one App Mode start is asked to do. Moved from the contract module, which re-exports it. */
import type {
  ManagedAppModeExecutionProjector,
  ManagedAppModePreflight,
  ManagedAppModeQueueAuthority,
  ProductionCanonicalLowering,
} from "./appModeContract";
import type { CanvasParameters } from "./canvasParameters";
import type {
  InputGeometryReceipt,
  InputGeometryRequest,
  InputVideoIdentityReceipt,
  InputVideoIdentityRequest,
} from "./inputGeometry";
import type { PreparedContinuationFields } from "./managedPreparedContextContract";
import type { ModelFileChoices } from "./modelFileSettings";
import type { AnyPreparedSequenceMedia } from "./preparedSequenceMedia";
import type { QueueSeamObservation } from "./queueSeam";
import type { FastGenerationRequest } from "./templateAcceleration";

export type AppModeStartOptions = {
  /** Explicitly replace an existing canvas after the user chose that action. */
  replaceExisting?: boolean;
  /** Sidebar intent: prepare canvas without generation; entry dispatches prepareCanvas. */
  prepareOnly?: boolean;
  /** Queue the currently visible, compatible H3 graph without replacing it. */
  useExisting?: boolean;
  /**
   *  D13: splice the context pipeline into the graph already on the
   * canvas, rewiring only the designated native H3 anchor's `prompt`.
   *
   * Choosing this route is the consent: like `replaceExisting`, it mutates a
   * user-assembled canvas and is legal only after the UI has surfaced it and the
   * user has picked it. `anchorNodeId` is mandatory when the graph carries more
   * than one anchor.
   */
  connectExisting?: { anchorNodeId?: number };
  /** Abort local work before the host queue operation has been submitted. */
  signal?: AbortSignal;
  /** Monotonic UI transaction identity used to correlate a projection. */
  transactionId?: number;
  /** Marks the irreversible boundary where host queue ownership begins. */
  onQueueSubmitted?: () => void;
  /** Bounded metadata for the exact queue callable this run invokes. */
  onQueueSeamObserved?: (observation: QueueSeamObservation) => void;
  /**
   *  (D13): invoked when the one candidate write had to happen before
   * the compile because the candidate carries subgraph definitions that only
   * the host's own load reconciles; the compile that follows is the root
   * compile of the written canvas.
   */
  onHostLoadBeforeCompile?: () => void;
  /**
   * what this run asks of the template's Lightning switch. Absent, the run is built exactly
   * as before. A single clip passes the user's setting; a managed child receives the value its
   * parent was authorized with, as a runner-owned option. It is never defaulted from the live
   * setting inside the controller or the session, because a child would then read the setting
   * instead of the value its parent was authorized with.
   */
  fastGeneration?: FastGenerationRequest;
  /** The user's chosen files; absent, all automatic. Passed on like `fastGeneration`. */
  modelFiles?: ModelFileChoices;
  /**
   * the values the parent was authorized with from the canvas, which every child writes
   * into its template before the splice. Resolver-set; absent, the template's own values run.
   */
  canvasParameters?: CanvasParameters;
  /** Runner-reserved authority for the exact reproducible Production lowering. */
  preparedCanonicalPrompt?: ProductionCanonicalLowering;
  /** Runner-reserved, volatile source bindings for one frame-parent child. */
  preparedSequenceMedia?: AnyPreparedSequenceMedia;
  /**
   * The join of one T2VA child that takes part in a continuous join, as its prepared V3 context
   * issued it. Its two handles are private to this run: they reach only the queue envelope.
   */
  preparedContinuation?: PreparedContinuationFields;
  /** Resolver-set position of a long film's Ref2VA child: its noise seed derives from it (`segmentSeed.ts`). */
  segmentSeedIndex?: number;
  /** Optional backend-issued identities that must match before host ownership begins. */
  expectedIdentity?: {
    graphFingerprint: string;
    compiledPromptFingerprint: string;
  };
  /**
   *  D5: the content-free workspace identifier this run's artifact belongs
   * to. It becomes one path segment of the sink prefix, so two workspaces never
   * write into each other's output. Absent, the run is scoped to the session.
   */
  artifactScope?: string;
  /**
   * Establish backend sequence authority from the ProductShell projection of
   * the same prompt after this controller crosses the one native queue boundary.
   */
  prepareManaged?: (
    prepared: ManagedAppModePreflight,
  ) => Promise<ManagedAppModeQueueAuthority>;
  /**
   * Optional, fail-closed execution projection for a managed transaction.
   * The controller derives it independently at final compile and preflight,
   * then queues only the byte-equivalent validated clone.
   */
  projectManagedExecution?: ManagedAppModeExecutionProjector;
  /**
   * observe the exact operator-selected I2VA source immediately before
   * managed preparation. The transient locator exists only in this request and
   * never enters the prepared observation or a diagnostic.
   */
  observeSourceIdentity?: (
    request: InputGeometryRequest,
    signal?: AbortSignal,
  ) => Promise<InputGeometryReceipt>;
  /**
   * the video counterpart, used only by a visual Ref2VA child whose retained set holds
   * a video. A request that omits it cannot be observed, so such a child is refused.
   */
  observeVideoSourceIdentity?: (
    request: InputVideoIdentityRequest,
    signal?: AbortSignal,
  ) => Promise<InputVideoIdentityReceipt>;
};
