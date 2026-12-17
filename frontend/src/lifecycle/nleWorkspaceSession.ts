//  NLE workspace session: the overlay lifecycle, the explicit Production-output import,
// the M26 planning/readiness/sequence/assembly projection and the B1 leave/return flow, all
// held in the one shell session and dispatched as named backend actions.
//
// Nothing here compiles prompts, decides eligibility, computes storyboards, schedules queue
// work or reconstructs media. Every mutation is one existing accepted action; every read is a
// bounded, effect-free projection read. Mount, remount, navigation, polling and recovery never
// plan, import, qualify or queue on their own.

import { chosenModelFiles } from "../host/modelFileSettings";
import { captureReferenceCardBindings } from "../host/referenceCardBinding";
import type { AuthoringIntent } from "../state/authoringViewState";
import type { ProductionIntent } from "../components/ProductionWorkbench";
import type { AssemblyOutputProfileId } from "../contracts/productionWorkbenchCodec";
import { deriveNleSurfaceCapability } from "../contracts/nleSurfaceCapability";
import type { ManagedReadinessSelection } from "../contracts/managedQualificationCodec";
import { continuousJoinSuccessors } from "../contracts/productionPlanningCodec";
import type { CanvasParameters } from "../host/canvasParameters";
import { readActiveWorkflow } from "../host/canvasOwnedWrite";
import {
  probeFetchApi,
  serializeGraph,
  withHostFetchPolicy,
} from "../host/hostSeams";
import { captureQualifiedSequenceMediaBindings } from "../host/sequenceMediaCapture";
import { withVisualStartMedia } from "../host/visualSequenceMediaCapture";
import { SequenceMediaBindingError } from "../host/sequenceMediaBindings";
import type { ManagedSequenceProjection } from "../host/managedSequenceClient";
import {
  buildQualifiedManagedStartIntent,
  planStartHoldsResolvedByQualification,
} from "../host/managedQualificationActions";
import { createProductionManagedChildResolver } from "../host/productionManagedChildResolver";
import { type SegmentSeedRoute, segmentSeedRouteOf } from "../host/segmentSeed";
import {
  observeOwnedGraph,
  type OwnedGraphReference,
} from "../host/ownedGraphIdentity";
import { isSidebarFocusKey } from "../navigation/focusRegistry";
import {
  ACCEPTED_RUNTIME_QUALIFICATION,
  RUNTIME_QUALIFICATION_AUTHORITY,
} from "../runtime/acceptedRuntimeQualification";
import {
  evaluateMediaCapabilities,
  observeBrowserMediaCapabilities,
} from "../runtime/mediaCapabilities";
import {
  clampOverlayBounds,
  overlayDefaultBounds,
  overlayPaneOrDefault,
  type OverlayViewport,
} from "../runtime/nleOverlayGeometry";
import { normalizeLayout } from "../runtime/nleLayoutGeometry";
import {
  initialNleSequenceState,
  initialNleSurfaceState,
  planningIsStale,
  projectionIsTerminal,
  readinessIsStale,
  type NleCloseReason,
  type NleSequenceState,
  sequenceHasEnded,
  type NleSequenceUiState,
  type NleWorkspaceState,
} from "../state/nleWorkspaceState";
import { UNSCOPED } from "../state/sidebarRetention";
import { deriveSequenceUi, reattachUi } from "./nleSequenceUi";
import { createNleSequenceFinalRows } from "./nleSequenceFinalRows";
import { readNleStartCanvas, type StartCanvasCapture } from "./nleStartCanvas";
import { createNleFastGenerationStart } from "./nleFastGenerationStart";
import { createNleOverlayViewActions } from "./nleOverlayViewActions";
import { createNleWorkspaceImport } from "./nleWorkspaceImport";
import { createNleWorkspaceOwnerRenewal } from "./nleWorkspaceOwnerRenewal";
import { createNleWorkspacePlanning } from "./nleWorkspacePlanning";
import { createRenderCapabilityRead } from "./nleRenderCapabilityRead";
import { createNleSequenceRewrite } from "./nleSequenceRewrite";
import type { ShellRuntime } from "./shellSession";

/**
 * The reference used before any managed child has written an owned projection. The accepted
 * child resolver captures the current canvas against this reference (an empty owned set), which
 * is exactly how the accepted host qualification seeded its first child.
 */
export const UNBOUND_OWNED_GRAPH_REFERENCE: OwnedGraphReference = Object.freeze(
  {
    nodeIds: Object.freeze([]),
    linkIds: Object.freeze([]),
    anchorNodeId: "unbound",
    authoredWidgetNodeIds: Object.freeze([]),
  },
);

export const NLE_SEQUENCE_POLL_INTERVAL_MS = 2_000;
export const NLE_LAUNCHER_FOCUS_KEY = "nle-open-overlay" as const;
export const NLE_CLOSE_FOCUS_KEY = "nle-close-overlay" as const;

/**
 * Sequence UI states whose arrival changes which Production actions the pane may offer.
 *
 * IMPORTANT: `detach_ready` is the state a run enters. A start queues child 1's prompt at once,
 * and an attached run with a queued prompt is `detach_ready`; it is `attached_current_child` only
 * between prompts. Without `detach_ready` here, the first read after a start waits for child 1's
 * prompt to end, and the pane keeps offering selection and edits the server now refuses.
 * `starting` stays out: a start ends in `detach_ready`, or in `idle` on a refusal, and both read.
 */
const PROJECTION_REREAD_STATES: ReadonlySet<NleSequenceUiState> = new Set([
  "detach_ready",
  "attached_current_child",
  "idle",
  "finished",
  "cancelled",
  "failed",
]);

export function createNleWorkspaceSession(ctx: ShellRuntime) {
  const { session, deps, actions } = ctx;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollAbort: AbortController | undefined;
  let requestCounter = 0;
  let viewIntentEpoch = 0;
  // One random token per browser session keeps mutation request IDs unique across reloads
  // without persisting anything; the counter keeps them unique within the session.
  const sessionToken = (() => {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return [...bytes]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  })();

  function nextRequestId(prefix: string): string {
    requestCounter += 1;
    return `${prefix}.${sessionToken}.${requestCounter}`;
  }

  function authoringHistoryIsMissing(): boolean {
    const authoring = session.authoringState;
    if (authoring.status !== "ready") return false;
    // CRITICAL: an empty V2 authoring history is initialized even when it has no render snapshot.
    // Checking only the retired V1 slot reinitializes accepted V2 state on every editor open.
    const v1 =
      "timelineHistory" in authoring ? authoring.timelineHistory : undefined;
    const v2 =
      "timelineHistoryV2" in authoring
        ? authoring.timelineHistoryV2
        : undefined;
    return v1 === undefined && v2 === undefined;
  }

  function state(): NleWorkspaceState {
    return session.nleWorkspace;
  }

  function patch(next: Partial<NleWorkspaceState>): void {
    const previousSequenceUi = session.nleWorkspace.sequence.ui;
    session.nleWorkspace = Object.freeze({ ...session.nleWorkspace, ...next });
    actions.renderCurrent();
    // IMPORTANT (B-M2522-ASSEMBLY-01,): the serial runner never touches the Production
    // projection this pane renders, and that projection decides whether selection, the manual
    // edits and Assemble are offered. Read it once on each transition into a state where they
    // change: a run attaching (they are withheld), and a run ending in `idle`, `finished`, `cancelled` or
    // `failed` (they come back). Without these reads the pane keeps a stale action list, so
    // Assemble stays disabled after a run, or selection stays disabled after a cancel, until a
    // reload. Trigger on the transition only, never on a repeated patch in the same state.
    if (
      next.sequence !== undefined &&
      next.sequence.ui !== previousSequenceUi &&
      PROJECTION_REREAD_STATES.has(next.sequence.ui)
    )
      void Promise.resolve(
        actions.runProductionIntent({ action: "read_projection" }),
      ).catch(() => undefined);
  }

  const {
    productionProjection,
    nleSyncOwnerRenewal,
    nleStopOwnerRenewal,
    nleNoteProductionExchange,
  } = createNleWorkspaceOwnerRenewal(ctx);

  function contextProjection() {
    return session.workspaceState.status === "awaiting"
      ? undefined
      : session.workspaceState.projection;
  }

  function currentViewport(): OverlayViewport {
    const visual = globalThis.visualViewport;
    return {
      width: visual?.width ?? globalThis.innerWidth ?? 0,
      height: visual?.height ?? globalThis.innerHeight ?? 0,
    };
  }

  // ------------------------------------------------------------------ overlay lifecycle

  function nleSurfaceCapability() {
    const runtime = evaluateMediaCapabilities(
      observeBrowserMediaCapabilities(),
      ACCEPTED_RUNTIME_QUALIFICATION,
      RUNTIME_QUALIFICATION_AUTHORITY,
    );
    return deriveNleSurfaceCapability({
      runtime,
      documentAvailable:
        typeof document !== "undefined" && document.body !== null,
      mountAdmitted: session.container?.isConnected === true,
      focusReturnToken: NLE_LAUNCHER_FOCUS_KEY,
      viewportBounds: overlayDefaultBounds(currentViewport()),
    });
  }

  function nleRuntimeDisposition() {
    return evaluateMediaCapabilities(
      observeBrowserMediaCapabilities(),
      ACCEPTED_RUNTIME_QUALIFICATION,
      RUNTIME_QUALIFICATION_AUTHORITY,
    );
  }

  /** The launcher is enabled only for an accepted `overlay_v1` capability. */
  function nleLauncherCapability() {
    const capability = nleSurfaceCapability();
    return capability.capability === "overlay_v1" ? capability : null;
  }

  function nleOpenOverlay(): void {
    const surface = state().surface;
    // Opening is busy and cannot create a second request/root; expanded/closing repeat opens
    // are idempotent no-ops.
    if (
      surface.status !== "compact_ready" &&
      surface.status !== "compact_unsupported"
    )
      return;
    const capability = nleSurfaceCapability();
    if (capability.capability !== "overlay_v1") {
      patch({
        surface: Object.freeze({
          ...surface,
          status: "compact_unsupported",
          capability,
          lastCloseReason: "capability_or_mount_failure",
        }),
      });
      return;
    }
    const generation = surface.generation + 1;
    // only this explicit open applies retained geometry, clamped to today's viewport.
    const retained = session.retention.restore("nle.overlay", UNSCOPED).value;
    patch({
      surface: Object.freeze({
        ...surface,
        status: "opening",
        capability,
        bounds:
          retained?.bounds === undefined
            ? overlayDefaultBounds(currentViewport())
            : clampOverlayBounds(currentViewport(), retained.bounds),
        pane: overlayPaneOrDefault(retained?.pane),
        layout: normalizeLayout(retained?.layout),
        lastCloseReason: null,
        generation,
      }),
    });
    // A newly created compact workspace has no NLE history projection yet.
    // Initialize it through the accepted CAS route on this explicit open;
    // reading an uninitialized history returns 422 and leaves the editor empty.
    if (authoringHistoryIsMissing()) {
      void actions.runAuthoringIntent({
        action: "initialize_timeline_history",
      });
    }
  }

  /** Called by the overlay root after its owned dialog is connected and focused. */
  function nleOverlayMounted(generation: number): void {
    const surface = state().surface;
    if (surface.status !== "opening" || surface.generation !== generation)
      return;
    patch({ surface: Object.freeze({ ...surface, status: "expanded" }) });
    void nleReadRenderCapability(generation);
    // A run goes on while the view is gone, so a reopened pane asks its runner again.
    if (actions.managedSerialSequenceSnapshot().parentSequenceId === null)
      return;
    syncSequenceFromRunner();
    startSequencePolling();
    // A run that ended or failed while the view was gone starts no poll, so its rows are read once
    // here. A failed run keeps its pointer, so that read is the ordinary one, with its ETag.
    const { ui } = state().sequence;
    if (sequenceHasEnded(ui) || ui === "failed")
      void refreshSequenceProjection();
  }

  const capabilityRead = createRenderCapabilityRead({
    read: () => deps.authoringOutputCapabilityClient.read(),
    state,
    patch,
  });
  const nleReadRenderCapability = capabilityRead.start;
  const releaseCapabilityRead = capabilityRead.release;

  /** Called by the overlay root when its owned mount failed; releases and records the failure. */
  function nleOverlayMountFailed(generation: number): void {
    const surface = state().surface;
    if (surface.generation !== generation) return;
    if (surface.status !== "opening" && surface.status !== "expanded") return;
    stopSequencePolling();
    releaseCapabilityRead();
    patch({
      surface: Object.freeze({
        ...surface,
        status: "compact_unsupported",
        capability:
          surface.capability === null
            ? null
            : Object.freeze({
                ...surface.capability,
                capability: "unsupported" as const,
                failureDisposition: "mount_admission_refused" as const,
              }),
        lastCloseReason: "capability_or_mount_failure",
      }),
    });
  }

  function nleCloseOverlay(reason: NleCloseReason): void {
    viewIntentEpoch += 1;
    const surface = state().surface;
    if (surface.status !== "opening" && surface.status !== "expanded") return;
    stopSequencePolling();
    releaseCapabilityRead();

    // Close cancels only unaccepted local pointer/transport work; accepted commands stay.
    patch({
      surface: Object.freeze({
        ...surface,
        status: "closing",
        lastCloseReason: reason,
      }),
    });
  }

  /** Called by the overlay root after teardown completed; returns to the compact surface. */
  function nleOverlayReleased(generation: number): void {
    const surface = state().surface;
    if (surface.generation !== generation || surface.status !== "closing")
      return;
    patch({
      surface: Object.freeze({
        ...surface,
        status: "compact_ready",
        bounds: Object.freeze({ width: 0, height: 0 }),
        pane: "assets",
      }),
    });
  }

  /** Full view destroy: geometry and pane reset; the close reason is recorded once. */
  function nleDisposeOverlay(): void {
    viewIntentEpoch += 1;
    stopSequencePolling();
    releaseCapabilityRead();
    planningSlice.abortAtViewDestroy();
    importSlice.abortAtViewDestroy();
    const surface = state().surface;
    const wasOpen =
      surface.status === "opening" ||
      surface.status === "expanded" ||
      surface.status === "closing";
    session.nleWorkspace = Object.freeze({
      ...session.nleWorkspace,
      surface: Object.freeze({
        ...initialNleSurfaceState,
        generation: surface.generation,
        lastCloseReason: wasOpen ? "view_destroy" : surface.lastCloseReason,
      }),
    });
  }

  const { nleResizeOverlay, nleSelectPane, nleSetLayout } =
    createNleOverlayViewActions({
      retention: session.retention,
      state,
      patch,
      viewport: currentViewport,
    });

  /**
   *  (one NLE): the create action the retired compact editor was the only home of. It
   * creates the Authoring workspace from the current Context; while the overlay is open it then
   * initializes the timeline history, because an explicit open is otherwise the only initializer
   * and the open already happened.
   */
  async function nleStartAuthoring(): Promise<void> {
    await actions.runAuthoringIntent({ action: "create_authoring_workspace" });
    const status = state().surface.status;
    if (
      (status === "opening" || status === "expanded") &&
      authoringHistoryIsMissing()
    )
      await actions.runAuthoringIntent({
        action: "initialize_timeline_history",
      });
  }

  // ------------------------------------------------------------------ import

  const importSlice = createNleWorkspaceImport({
    ctx,
    state,
    patch,
    nextRequestId,
    productionProjection,
    viewIntentEpoch: () => viewIntentEpoch,
    focusClipEditor: () => nleFocusClipEditor(),
  });
  const {
    nleImportSelectionState,
    nleImportSelectedOutputs,
    nleRetryImport,
    nleOpenImportedEditor,
    nleImportStateForCurrentOwner,
    nleClearImportHighlight,
  } = importSlice;

  // ------------------------------------------------------------------ M26 planning

  const planningSlice = createNleWorkspacePlanning({
    ctx,
    state,
    patch,
    nextRequestId,
    productionProjection,
    contextProjection,
  });
  const {
    nleAdmitStoryboard,
    nleSetPlanningScript,
    nleApproveAndImportPlan,
    nleCreatePlannedProject,
    nleOpenStoryboardReview,
    nlePrepareContext,
    nlePropose,
    nleSetSegmentJoins,
    nleSetSegmentationPolicy,
    nleSetStoryboardRows,
    nleSetTargetSeconds,
    nleSwitchJoinBoundary,
  } = planningSlice;

  // ------------------------------------------------------------------ readiness

  function readinessSelection(): ManagedReadinessSelection | undefined {
    const plan = state().planning.plan;
    const production = productionProjection();
    if (plan === null || production === undefined) return undefined;
    if (
      plan.workspace_revision !== production.workspaceRevision ||
      plan.workspace_fingerprint !== production.workspaceFingerprint
    )
      return undefined;
    return {
      workspace_handle: production.workspaceHandle,
      expected_workspace_revision: plan.workspace_revision,
      expected_workspace_fingerprint: plan.workspace_fingerprint,
      expected_plan_fingerprint: plan.plan_fingerprint,
    };
  }

  /** Explicit readiness request; a held row cannot start and names its reason. */
  async function nleRequestReadiness(): Promise<void> {
    const readiness = state().readiness;
    if (readiness.status === "requesting") return;
    const selection = readinessSelection();
    if (selection === undefined) return;
    patch({
      readiness: Object.freeze({
        ...readiness,
        status: "requesting",
        error: null,
      }),
    });
    try {
      const result = await deps.managedQualificationClient.send(
        nextRequestId("readiness"),
        "prepare_managed_readiness",
        selection,
      );
      patch({
        readiness: Object.freeze({
          status: result.status,
          readiness: result,
          boundPlanFingerprint: selection.expected_plan_fingerprint,
          error: null,
        }),
      });
      planningSlice.nleAdoptContinuationReadiness(result);
    } catch {
      patch({
        readiness: Object.freeze({
          status: "error",
          readiness: null,
          boundPlanFingerprint: selection.expected_plan_fingerprint,
          error: "managed_readiness_unavailable",
        }),
      });
    }
  }

  function nleSequenceStartable(): boolean {
    const { planning, readiness, sequence } = state();
    const production = productionProjection();
    return (
      production !== undefined &&
      planning.plan !== null &&
      !planningIsStale(planning, production.workspaceFingerprint) &&
      readiness.status === "ready" &&
      readiness.readiness !== null &&
      !readinessIsStale(readiness, planning.plan.plan_fingerprint) &&
      // The exact-plan readiness above is the authority for the pending-qualification hold.
      planStartHoldsResolvedByQualification(planning.plan) &&
      // A paused failed parent still owns its runner (B-M1605-SEQ-02): retry or cancel it first.
      (sequence.ui === "idle" || sequenceHasEnded(sequence.ui)) &&
      !sequence.busy
    );
  }

  // ------------------------------------------------------------------ M26 sequence + B1

  /**
   * The busy state an explicit retry, resume or cancel starts from. IMPORTANT (B-M1605-SEQ-01):
   * the sync below keeps `previous.failure` whenever the runner reports none, so it can keep a
   * local failure such as canvas_revalidation_unavailable. An action that clears the runner's
   * failure must therefore clear the pane's copy as well, or a recovered sequence keeps showing
   * its old error.
   */
  function clearedSequence(sequence: NleSequenceState): NleSequenceState {
    return Object.freeze({ ...sequence, busy: true, failure: null });
  }

  // The pane's one read of the sequence at a time is `pollAbort`; the final read shares it.
  const finalRows = createNleSequenceFinalRows(ctx, {
    state,
    patch,
    adoptProjection,
    beginRead: () => {
      pollAbort?.abort();
      return (pollAbort = new AbortController());
    },
    isCurrent: (read) => pollAbort === read,
    endRead: (read) => {
      if (pollAbort === read) pollAbort = undefined;
    },
  });

  function syncSequenceFromRunner(
    overrides: Partial<NleSequenceState> = {},
  ): void {
    const snapshot = actions.managedSerialSequenceSnapshot();
    const previous = state().sequence;
    const ui = deriveSequenceUi(previous.ui, snapshot);
    const pointer = finalRows.readPointer();
    patch({
      sequence: Object.freeze({
        ...previous,
        ui,
        diagnostics: snapshot.diagnostics ?? previous.diagnostics,
        parentSequenceId:
          snapshot.parentSequenceId ?? previous.parentSequenceId,
        recoveryExpiresAtEpochMs:
          pointer?.parentSequenceId === snapshot.parentSequenceId
            ? pointer.expiresAtEpochMs
            : null,
        failure: snapshot.failure ?? previous.failure,
        ...overrides,
      }),
    });
  }

  function currentOwnedGraphReference(): OwnedGraphReference {
    return (
      session.acceptedManagedIdentity?.ownedReference ??
      UNBOUND_OWNED_GRAPH_REFERENCE
    );
  }

  function sequenceBindings(route?: SegmentSeedRoute) {
    // CRITICAL: pass the fetchApi bound by probeFetchApi, never `deps.api.fetchApi` itself. The
    // host's fetchApi reads `this`, so a detached reference throws a TypeError before the first
    // child's request, and every managed sequence stops on its first child as
    // managed_sequence_failed.
    const fetchApi = probeFetchApi(deps.api);
    const proposal = state().planning.projection?.proposal;
    const resolveChild = createProductionManagedChildResolver({
      app: deps.app,
      fetchApi: (fetchApi.status === "ready"
        ? withHostFetchPolicy(fetchApi.value)
        : undefined) as unknown as (
        path: string,
        init: RequestInit,
      ) => Promise<Response>,
      currentOwnedGraphReference,
      //  A1: read once, when the runner is built. A recovery (`route` given) never reads the
      // proposal the session holds now: it may be another plan's, and the recovered film's
      // Ref2VA children are seeded all the same (see `segmentSeedOption`).
      referenceRoute: route ?? segmentSeedRouteOf(proposal),
    });
    const modelFileSettings = session.modelFileSettingsAdapter;
    return {
      resolveChild,
      ...(modelFileSettings === undefined
        ? {}
        : {
            readModelFiles: () => chosenModelFiles(modelFileSettings.read()),
          }),
    };
  }

  const decideFastGenerationAtStart = createNleFastGenerationStart(ctx);

  const rewrite = createNleSequenceRewrite(ctx, {
    state,
    patch,
    clearedSequence,
    syncSequenceFromRunner,
    startSequencePolling,
    currentCanvasIdentity,
  });

  /** Explicit `Generate approved sequence`: asks before a filled tab is replaced, then starts. */
  async function nleStartSequence(): Promise<void> {
    if (!nleSequenceStartable()) return;
    // CRITICAL: the tab shown at the press is the only one this run may write into. The question
    // and the reads after it wait on the user, who may switch tabs meanwhile.
    const generatedOn = readActiveWorkflow(deps.app);
    // IMPORTANT: asked before anything is captured, authorized or written. After a yes,
    // `startSequence` reads everything again, because the tab may have changed meanwhile.
    const asked = rewrite.askForNewSequence();
    if (asked !== undefined && !(await asked)) return;
    finalRows.release();
    await startSequence(generatedOn);
  }

  /** Authorizes and starts exactly the qualified plan. */
  async function startSequence(generatedOn?: object): Promise<void> {
    if (!nleSequenceStartable()) return;
    const { planning, readiness } = state();
    const selection = readinessSelection();
    const plan = planning.plan;
    const generationPlanFingerprint =
      planning.projection?.proposal?.fingerprint;
    if (
      selection === undefined ||
      plan === null ||
      readiness.readiness === null ||
      generationPlanFingerprint === undefined
    )
      return;
    // the one acceleration decision of this sequence, fixed by the authorization below.
    // The chosen model files are read once, so the step decision and the authorization see the same.
    const modelFiles = chosenModelFiles(
      session.modelFileSettingsAdapter?.read(),
    );
    const fastGeneration = await decideFastGenerationAtStart(
      planning.projection?.proposal,
      contextProjection()?.task_mode,
      () =>
        nleSequenceStartable() &&
        state().planning.plan === plan &&
        state().readiness.readiness === readiness.readiness,
      modelFiles,
    );
    if (fastGeneration === undefined) return;
    // CRITICAL: a qualification lives 60 seconds, and the server refuses a Start that carries an
    // expired one (`qualification_claim_drift`). Everything before this line can wait on the user:
    // the question about replacing the tab and the host question about fast generation. So the
    // readiness shown when the button was pressed may already be expired, and Start reads it again
    // here, after the last decision and before the intent. Never "save a call" by reusing the
    // readiness held in the session, and never cache one across a decision: the retry of a Start
    // refused for this reason would send the same expired fingerprint again.
    await nleRequestReadiness();
    const current = state().readiness;
    if (
      // A read that did not happen (the plan moved, or a read was already running) leaves the old
      // object in place; only a new answer for this exact plan may go on.
      current.readiness === null ||
      current.readiness === readiness.readiness ||
      state().planning.plan !== plan ||
      !nleSequenceStartable()
    )
      return;
    const qualified = current.readiness;
    const buildIntent = (canvasParameters?: CanvasParameters) =>
      buildQualifiedManagedStartIntent(
        qualified,
        selection,
        plan,
        generationPlanFingerprint,
        fastGeneration.acceleration,
        modelFiles,
        canvasParameters,
      );
    let intent;
    try {
      intent = buildIntent();
    } catch {
      patch({
        readiness: Object.freeze({
          ...current,
          status: "error",
          error: "managed_start_unqualified",
        }),
      });
      return;
    }
    patch({
      sequence: Object.freeze({
        ...initialNleSequenceState,
        ui: "starting",
        busy: true,
        fastGeneration,
      }),
    });
    let capturingMedia = false;
    try {
      const context = contextProjection();
      const mode = context?.task_mode;
      const card = planning.projection?.proposal;
      const cardFile =
        card?.execution?.card?.state === "ready" ? card.card_file : undefined;
      // the settings and the media come from one snapshot of the canvas.
      const canvas = await readNleStartCanvas(
        deps,
        // IMPORTANT: the graph read stays here. The host seam census names every file that
        // touches app.graph, and it names this one, not the capture helper.
        () => deps.app.graph,
        {
          taskMode: cardFile === undefined ? (mode ?? "t2va") : "ref2va",
          continuousJoins: continuousJoinSuccessors(plan).size > 0,
        },
        () =>
          contextProjection() === context &&
          state().planning.plan === plan &&
          state().readiness.readiness === qualified,
      );
      if (canvas.status === "refused") {
        const { failure, failureNode } = canvas;
        patch({
          sequence: Object.freeze({
            ...state().sequence,
            ui: "idle",
            failure,
            failureNode,
          }),
        });
        return;
      }
      intent = buildIntent(canvas.values);
      const captureOnCanvas: StartCanvasCapture = (read) => {
        capturingMedia = true;
        return canvas.capture(read);
      };
      if (cardFile !== undefined) {
        // The film runs on its card: the one picture is bound from its own file, and nothing of
        // the canvas is read, because the card is not a loader on the user's canvas.
        capturingMedia = true;
        intent = {
          ...intent,
          sequenceTaskMode: "ref2va" as const,
          mediaBindings: await captureReferenceCardBindings(
            cardFile,
            (request) => deps.inputGeometryClient.observe(request),
          ),
        };
      } else if (
        context !== undefined &&
        (mode === "i2va" || mode === "l2va" || mode === "fl2va")
      ) {
        const roles =
          mode === "i2va"
            ? ["first_frame"]
            : mode === "l2va"
              ? ["last_frame"]
              : ["first_frame", "last_frame"];
        const assets = roles.map((role) => {
          const candidate = context.reference_candidates.find(
            (row) => row.asset_id === `${role}_1` && row.kind === "image",
          );
          if (candidate === undefined)
            throw new SequenceMediaBindingError("sequence_media_unavailable");
          return { asset_id: candidate.asset_id, kind: candidate.kind, role };
        });
        const bindings = await captureOnCanvas((visibleGraph, compiled) =>
          captureQualifiedSequenceMediaBindings(
            visibleGraph,
            compiled,
            context.correlation.execution_node_id,
            assets,
            (request) => deps.inputGeometryClient.observe(request),
          ),
        );
        intent = { ...intent, sequenceTaskMode: mode, mediaBindings: bindings };
      } else if (context !== undefined && mode === "ref2va") {
        // IMPORTANT: the backend answers every Ref2VA parent with a V2 result, so the intent always
        // names the mode. Only a closed visual recipe carries retained bindings. The browser never
        // forms another Ref2VA intent (readiness holds it); the backend refuses it at authorize.
        intent = await withVisualStartMedia(
          intent,
          context,
          deps,
          captureOnCanvas,
          () => {
            capturingMedia = true;
          },
        );
      }
      capturingMedia = false;
      await actions.startManagedSerialSequence(intent, {
        ...sequenceBindings(),
        generatedOn,
      });
    } catch (error) {
      if (capturingMedia) {
        const failure =
          error instanceof SequenceMediaBindingError &&
          error.category !== "sequence_media_unavailable"
            ? "sequence_media_changed"
            : "sequence_media_unavailable";
        patch({
          sequence: Object.freeze({ ...state().sequence, ui: "idle", failure }),
        });
      }
      // The session recorded the safe failure code in its snapshot.
    } finally {
      syncSequenceFromRunner({ busy: false });
      startSequencePolling();
    }
  }

  /** `Continue current segment while I leave`: one idempotent detach after queue acceptance. */
  async function nleDetachSequence(): Promise<void> {
    const sequence = state().sequence;
    if (sequence.ui !== "detach_ready" || sequence.busy) return;
    patch({
      sequence: Object.freeze({ ...sequence, ui: "detaching", busy: true }),
    });
    try {
      await actions.detachManagedSerialSequence();
    } finally {
      // IMPORTANT: detach may race a terminal or ownership result; do not overwrite
      // the runner's disposition with a fabricated safe-to-leave state.
      syncSequenceFromRunner({ busy: false });
    }
  }

  /** Return: projection-first read-only reconciliation, then exact-prompt history if needed. */
  async function nleReattachSequence(): Promise<void> {
    const sequence = state().sequence;
    if (sequence.busy) return;
    patch({
      sequence: Object.freeze({
        ...sequence,
        ui: "reattach_reconciling",
        busy: true,
        failure: null,
      }),
    });
    let ui: NleSequenceUiState = "recovery_unavailable_or_expired";
    let reattach: NleSequenceState["reattach"] = null;
    try {
      reattach = await actions.reattachManagedSerialSequence(
        sequenceBindings("unknown"),
      );
      ui = reattachUi(reattach);
    } catch {
      ui = "recovery_unavailable_or_expired";
    } finally {
      syncSequenceFromRunner({ busy: false, ui, reattach });
      await refreshSequenceProjection();
      startSequencePolling();
    }
  }

  function currentCanvasIdentity() {
    // IMPORTANT (B-M2522-RESUME-01): present the runner's bound workflow label, never a hash of
    // the canvas now. Every child write and host rewrite changes the whole graph, so a fresh hash
    // is refused as canvas_drift at the first resume after a completed child. The label is valid
    // only while its workflow object is still the active open tab; the owned projection is
    // observed now, through the accepted reference the children were written against. Without
    // that reference the backend's written projection cannot be matched, so resume stays local
    // and typed rather than sending an identity that can only drift.
    const label = actions.managedSerialCanvasLabel();
    const reference = session.acceptedManagedIdentity?.ownedReference;
    const workflow = readActiveWorkflow(deps.app);
    const openWorkflows = deps.app.extensionManager?.workflow?.openWorkflows;
    const serialized = serializeGraph(deps.app);
    if (
      label === null ||
      reference === undefined ||
      workflow === undefined ||
      workflow !== label.workflowAuthority ||
      !Array.isArray(openWorkflows) ||
      !openWorkflows.includes(workflow) ||
      serialized.status !== "ready"
    )
      return undefined;
    return {
      activeWorkflowFingerprint: label.activeWorkflowFingerprint,
      ownedProjectionFingerprint: observeOwnedGraph(serialized.value, reference)
        .fingerprint,
    };
  }

  async function nleCancelSequence(): Promise<void> {
    const sequence = state().sequence;
    if (
      sequence.busy ||
      sequence.ui === "idle" ||
      sequenceHasEnded(sequence.ui)
    )
      return;
    patch({ sequence: clearedSequence(sequence) });
    try {
      await actions.cancelManagedSerialSequence();
    } catch {
      // Retained in the snapshot.
    } finally {
      syncSequenceFromRunner({ busy: false });
      await refreshSequenceProjection();
    }
  }

  /** Adopts a 200 projection read: its rows, its ETag and the UI the runner and the parent agree on. */
  function adoptProjection(read: {
    etag: string;
    projection: ManagedSequenceProjection;
  }): void {
    const snapshot = actions.managedSerialSequenceSnapshot();
    const previous = state().sequence;
    patch({
      sequence: Object.freeze({
        ...previous,
        ui: deriveSequenceUi(previous.ui, {
          ...snapshot,
          parentState: read.projection.state,
          activeSegmentId: read.projection.activeSegmentId,
        }),
        parentSequenceId: read.projection.parentSequenceId,
        projection: read.projection,
        etag: read.etag,
        ...(previous.lastReadFailed ? { lastReadFailed: false } : {}),
        failure: projectionIsTerminal(read.projection)
          ? null
          : (snapshot.failure ?? previous.failure),
      }),
    });
  }

  /**
   * Bounded read of the current managed-sequence projection through the accepted non-ledger
   * route with its ETag. It carries no mutation request ID, consumes no ledger row, renews no
   * lease and cannot prune or cause host effects.
   */
  async function refreshSequenceProjection(): Promise<void> {
    const pointer = finalRows.readPointer();
    const sequence = state().sequence;
    if (pointer === undefined) {
      // IMPORTANT: successful completion clears the pointer before the next UI tick. The rows are
      // read first, so the pane never shows a finished chip over rows that are still running.
      await finalRows.readEnded();
      syncSequenceFromRunner();
      return;
    }
    pollAbort?.abort();
    const abort = new AbortController();
    pollAbort = abort;
    try {
      const read = await deps.managedSequenceClient.read(
        pointer.parentSequenceId,
        pointer.readAuthorityFingerprint,
        sequence.etag ?? undefined,
        abort.signal,
      );
      if (pollAbort !== abort) return;
      if (read.status === 200 && read.projection !== null)
        adoptProjection({ etag: read.etag, projection: read.projection });
      else finalRows.noteRead(false);
    } catch {
      // A failed read leaves the last accepted projection in place; it never infers an outcome.
      // It is noted, unless a newer read or a stop of polling ended this one.
      if (pollAbort === abort) finalRows.noteRead(true);
    } finally {
      if (pollAbort === abort) {
        const snapshot = actions.managedSerialSequenceSnapshot();
        const previous = state().sequence;
        // IMPORTANT: unchanged or missing projection data must not hide a known local failure;
        // a failed GET never creates an outcome or overrides an authoritative terminal parent.
        if (
          snapshot.failure !== null &&
          snapshot.parentState === "active" &&
          snapshot.parentSequenceId === pointer.parentSequenceId &&
          (previous.projection === null ||
            previous.projection.parentSequenceId ===
              pointer.parentSequenceId) &&
          (previous.projection?.state ?? snapshot.parentState) === "active"
        )
          patch({
            sequence: Object.freeze({
              ...previous,
              ui: "failed",
              failure: snapshot.failure,
            }),
          });
        const current = state().sequence;
        if (
          snapshot.diagnostics !== undefined &&
          JSON.stringify(current.diagnostics) !==
            JSON.stringify(snapshot.diagnostics)
        )
          patch({
            sequence: Object.freeze({
              ...current,
              diagnostics: snapshot.diagnostics,
            }),
          });
        // IMPORTANT: a hold is the runner's alone. No backend revision announces it, so a 304
        // would leave the pane saying a segment is running, with Resume off.
        if (snapshot.holdReason && current.ui !== "workflow_not_current")
          syncSequenceFromRunner();
        pollAbort = undefined;
      }
    }
  }

  function startSequencePolling(): void {
    stopSequencePolling();
    const sequence = state().sequence;
    if (
      state().surface.status !== "expanded" ||
      sequence.ui === "idle" ||
      finalRows.readsAreOver(sequence) ||
      sequence.ui === "failed" ||
      sequence.ui === "recovery_unavailable_or_expired"
    )
      return;
    patch({ sequence: Object.freeze({ ...state().sequence, polling: true }) });
    const tick = () => {
      pollTimer = undefined;
      void refreshSequenceProjection().finally(() => {
        const current = state().sequence;
        if (
          !current.polling ||
          finalRows.readsAreOver(current) ||
          current.ui === "failed" ||
          current.ui === "recovery_unavailable_or_expired"
        ) {
          if (current.polling)
            patch({ sequence: Object.freeze({ ...current, polling: false }) });
          return;
        }
        pollTimer = setTimeout(tick, NLE_SEQUENCE_POLL_INTERVAL_MS);
      });
    };
    pollTimer = setTimeout(tick, NLE_SEQUENCE_POLL_INTERVAL_MS);
  }

  function stopSequencePolling(): void {
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    pollTimer = undefined;
    pollAbort?.abort();
    pollAbort = undefined;
    const sequence = state().sequence;
    if (sequence.polling)
      session.nleWorkspace = Object.freeze({
        ...session.nleWorkspace,
        sequence: Object.freeze({ ...sequence, polling: false }),
      });
  }

  /** Recovery entry on mount: report only whether a pointer exists; no read, no queue. */
  function nleRecoveryPointerPresent(): boolean {
    return deps.managedSequenceReattachStore.read() !== undefined;
  }

  // ------------------------------------------------------------------ assembly

  async function nleAssembly(
    action: "assemble_sequence" | "cancel_assembly" | "retry_assembly",
    outputProfileId?: AssemblyOutputProfileId,
  ): Promise<void> {
    const production = productionProjection();
    if (production === undefined || !production.allowedActions.includes(action))
      return;
    await actions.runProductionIntent(
      action === "assemble_sequence" && outputProfileId !== undefined
        ? { action, outputProfileId }
        : { action },
    );
  }

  async function nleRefreshProduction(): Promise<void> {
    await actions.runProductionIntent({ action: "read_projection" });
  }

  function nleDispatchTimeline(intent: AuthoringIntent): Promise<void> {
    return Promise.resolve(actions.runAuthoringIntent(intent));
  }

  /**
   * Switch the sidebar to the Production page and its `clip_editor` function so the imported
   * rows are visible in the compact editor. The request is a generation counter the sidebar
   * consumes once; it never opens the overlay.
   */
  function nleFocusClipEditor(): void {
    actions.selectPage("production");
    patch({
      functionRequest: Object.freeze({
        id: "clip_editor" as const,
        generation: state().functionRequest.generation + 1,
      }),
    });
  }

  function nleFocusKeyForReturn(): string {
    const surface = state().surface;
    switch (surface.lastCloseReason) {
      case "function_switch":
      case "top_level_navigation":
        return "";
      default:
        return NLE_LAUNCHER_FOCUS_KEY;
    }
  }

  function nleIsSidebarFocusKey(value: unknown): boolean {
    return isSidebarFocusKey(value);
  }

  return {
    nleAdmitStoryboard,
    nleSetPlanningScript,
    nleApproveAndImportPlan,
    nleCreatePlannedProject,
    nleAssembly,
    nleCancelSequence,
    nleClearImportHighlight,
    nleCloseOverlay,
    nleDetachSequence,
    nleDispatchTimeline,
    nleDisposeOverlay,
    nleFocusClipEditor,
    nleFocusKeyForReturn,
    nleImportSelectedOutputs,
    nleImportSelectionState,
    nleIsSidebarFocusKey,
    nleLauncherCapability,
    nleOpenOverlay,
    nleOpenStoryboardReview,
    nleOverlayMountFailed,
    nleOverlayMounted,
    nleOverlayReleased,
    nlePrepareContext,
    nlePropose,
    nleReadRenderCapability,
    nleReattachSequence,
    nleRecoveryPointerPresent,
    nleRefreshProduction,
    nleRefreshSequenceProjection: refreshSequenceProjection,
    nleRequestReadiness,
    nleResizeOverlay,
    nleResumeSequence: rewrite.resume,
    nleAnswerReplaceQuestion: rewrite.answer,
    nleRetryImport,
    nleOpenImportedEditor,
    nleImportStateForCurrentOwner,
    nleRetrySegment: rewrite.retrySegment,
    nleRuntimeDisposition,
    nleSelectPane,
    nleSequenceStartable,
    nleSetLayout,
    nleSetSegmentJoins,
    nleSetSegmentationPolicy,
    nleSetStoryboardRows,
    nleSetTargetSeconds,
    nleStartAuthoring,
    nleStartSequence,
    nleNoteProductionExchange,
    nleStopOwnerRenewal,
    nleSurfaceCapability,
    nleSwitchJoinBoundary,
    nleSyncOwnerRenewal,
  };
}

export type NleWorkspaceActions = ReturnType<typeof createNleWorkspaceSession>;
