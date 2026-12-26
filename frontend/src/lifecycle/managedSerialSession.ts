import type { ModelFileChoices } from "../host/modelFileSettings";
import type {
  ManagedSerialAppModeStart,
  ManagedSerialResolveChild,
  ManagedSerialResolveReuse,
  ManagedSerialSequenceStartIntent,
} from "../host/managedSequence";
import {
  ManagedSequenceClientError,
  ManagedSerialSequenceRunnerError,
  createManagedSerialSequenceRunner,
} from "../host/managedSequence";
import { ComfyPromptHistoryError } from "../host/comfyPromptHistory";
import { SequenceCoordinatorClientError } from "../host/sequenceCoordinator";
import { AppModeError } from "../host/appModeContract";
import type { SequenceDiagnosticFailure } from "../host/managedSequenceDiagnostics";
import { ModelPatchRefusal } from "../host/templateModelPatches";
import { readActiveWorkflow } from "../host/canvasOwnedWrite";
import type {
  ExecutionTerminalEvent,
  SaveVideoArtifactEvent,
} from "../host/sidebarHost";
import type { ShellRuntime } from "./shellSession";

/**
 * The failure code the panel shows for each closed `AppModeError` code a segment's start can raise.
 *
 * CRITICAL: every code keeps its own name. A code mapped to the generic failure shows the person a
 * sentence about something else, and a failed film then has no named reason. The mapping is
 * exhaustive over the union, so a code added to `AppModeError` fails the type check here until it
 * is named. A template that cannot be written into reaches this point as `incompatible_seam`,
 * whatever the splice code: the route turns every `TemplateSpliceError` into it. The tempting
 * wrong edit is a short allowlist in `safeManagedSerialFailure`, which hides the other codes.
 */
const APP_MODE_SEQUENCE_FAILURE = {
  incompatible_seam: "incompatible_seam",
  incompatible_graph: "incompatible_graph",
  dirty_graph: "dirty_graph",
  invalid_request: "invalid_request",
  reference_capacity_exceeded: "reference_capacity_exceeded",
  fast_generation_child_mismatch: "fast_generation_child_mismatch",
  compile_failed: "compile_failed",
  queue_failed: "queue_failed",
  sequence_media_changed: "sequence_media_changed",
  sequence_media_unavailable: "sequence_media_unavailable",
  film_storage_full: "film_storage_full",
  execution_failed: "execution_failed",
  execution_interrupted: "execution_interrupted",
  ambiguous_host_ownership: "ambiguous_host_ownership",
  cancelled: "cancelled",
  stale_graph: "stale_graph",
  rollback_failed: "rollback_failed",
} as const satisfies Record<AppModeError["code"], SequenceDiagnosticFailure>;

export type ManagedSerialSequenceBindings = Readonly<{
  resolveChild: ManagedSerialResolveChild;
  resolveReuse?: ManagedSerialResolveReuse;
  readModelFiles?: () => ModelFileChoices | undefined;
  /** The workflow shown when Generate was pressed: the only one this sequence may write into. */
  generatedOn?: object;
  /** Told as each child's prompt is about to be queued, while the canvas holds what it wrote. */
  onChildQueued?: () => void;
}>;

export function createManagedSerialSession(
  ctx: ShellRuntime,
  startChild: ManagedSerialAppModeStart,
) {
  const { session, deps, actions } = ctx;
  type SerialRunner = ReturnType<typeof createManagedSerialSequenceRunner>;
  let managedSerialRunner: SerialRunner | undefined;
  let managedSerialFailure: string | null = null;
  let managedSerialDetachRequested = true;
  let managedSerialStarts = 0;
  // Start, resume and retry still awaiting their launch: the run is live before it is attached.
  let managedSerialIntents = 0;
  const managedSerialTasks = new Set<Promise<void>>();

  function safeManagedSerialFailure(error: unknown): string {
    // A canvas model patch a segment cannot honour keeps its own code, so the panel can say which.
    if (error instanceof ModelPatchRefusal) return error.refusal;
    // A code outside the closed union (a stale bundle, a cast) is the unknown case, never a name.
    if (
      error instanceof AppModeError &&
      Object.hasOwn(APP_MODE_SEQUENCE_FAILURE, error.code)
    )
      return APP_MODE_SEQUENCE_FAILURE[error.code];
    return error instanceof ManagedSerialSequenceRunnerError ||
      error instanceof ManagedSequenceClientError ||
      error instanceof SequenceCoordinatorClientError ||
      error instanceof ComfyPromptHistoryError
      ? error.code
      : "managed_sequence_failed";
  }

  function trackManagedSerialEvent(operation: Promise<void>): void {
    let tracked: Promise<void>;
    tracked = operation
      .catch((error: unknown) => {
        managedSerialFailure = safeManagedSerialFailure(error);
      })
      .finally(() => managedSerialTasks.delete(tracked));
    managedSerialTasks.add(tracked);
  }

  // CRITICAL: the next child resolves against what this one wrote. Its projection is not accepted
  // while another workflow is shown, and without the identity the successor reports an empty owned
  // canvas, which the backend reads as canvas drift.
  const startSerialChild: ManagedSerialAppModeStart = async (
    inputs,
    options,
  ) => {
    const result = await startChild(inputs, options);
    session.segmentPromptIds.add(result.queuePromptId);
    const pending = session.pendingAppMode;
    if (
      pending?.managedIdentity !== undefined &&
      pending.result?.queuePromptId === result.queuePromptId
    )
      session.acceptedManagedIdentity = pending.managedIdentity;
    return result;
  };

  // CRITICAL: a sequence writes only into the workflow where Generate was pressed. Each
  // child's App Mode write replaces the whole graph of the tab it lands on, so a first child that
  // took whichever tab is active when it resolves would replace the graph of a tab the user never
  // agreed to give up (the replace question is asked once, for the tab shown at Generate). The
  // capture is kept per runner, apart from the runner's label: the label is the workflow its bound
  // children carry, the backend fences resume and retry with it, and it must stay null until a
  // child binds. A runner made after a reload has no entry and behaves as before. The tempting
  // changes this forbids: binding the sequence to the tab active at the first resolve, and storing
  // this capture as the label.
  const startedOn = new WeakMap<object, object>();
  // the report of the Start that last used this runner, kept beside `startedOn` for the
  // same reason: a retained runner answers the next Start with the bindings it was made with.
  const queuedBy = new WeakMap<object, () => void>();

  // IMPORTANT: the queue observation is the last synchronous point before the host has the prompt,
  // so the canvas read there is the one this child wrote and no user edit can be in it.
  const reportingQueue = (
    options: Parameters<ManagedSerialAppModeStart>[1],
    report: (() => void) | undefined,
  ): Parameters<ManagedSerialAppModeStart>[1] =>
    report === undefined
      ? options
      : {
          ...options,
          onQueueSeamObserved: (observation) => {
            options?.onQueueSeamObserved?.(observation);
            report();
          },
        };

  function newManagedSerialRunner(
    bindings: ManagedSerialSequenceBindings,
  ): SerialRunner {
    const runner: SerialRunner = createManagedSerialSequenceRunner({
      parentClient: deps.managedSequenceClient,
      coordinatorClient: deps.sequenceCoordinator,
      reattachStore: deps.managedSequenceReattachStore,
      historyClient: deps.comfyPromptHistoryClient,
      startChild: (inputs, options) =>
        startSerialChild(inputs, reportingQueue(options, queuedBy.get(runner))),
      // The gate's hold cannot reach a prepared slot, which can be neither resumed nor prepared
      // again: a tab switched during the prepare round trips is refused here, before any write.
      resolveChild: async (execution, context, index) => {
        const plan = await bindings.resolveChild(execution, context, index);
        const origin = startedOn.get(runner);
        if (origin !== undefined && plan.workflowAuthority !== origin)
          throw new ManagedSequenceClientError(
            "workflow_identity_changed",
            409,
          );
        return plan;
      },
      resolveReuse: bindings.resolveReuse,
      readModelFiles: bindings.readModelFiles,
      // `null`: no child is bound yet; the answer comes from the Generate-time capture, if any.
      isWorkflowCurrent: (workflowAuthority) => {
        const expected = workflowAuthority ?? startedOn.get(runner);
        return (
          expected === undefined || readActiveWorkflow(deps.app) === expected
        );
      },
    });
    return runner;
  }

  function serialRunnerForStart(
    bindings: ManagedSerialSequenceBindings,
  ): SerialRunner {
    const current = managedSerialRunner?.snapshot();
    // IMPORTANT: replace only a terminal runner or one with no parent and no in-flight Start.
    // An authorized parent is retained only where its Start's outcome is unknown, or its release
    // was not answered: that parent may be live, so the same parent is asked again.
    if (
      managedSerialRunner === undefined ||
      current?.parentState === "succeeded" ||
      current?.parentState === "cancelled" ||
      (current?.parentState === null && managedSerialStarts === 0)
    )
      managedSerialRunner = newManagedSerialRunner(bindings);
    return managedSerialRunner;
  }

  async function launching(operation: Promise<void>): Promise<void> {
    managedSerialIntents += 1;
    try {
      await operation;
    } catch (error) {
      managedSerialFailure = safeManagedSerialFailure(error);
      throw error;
    } finally {
      managedSerialIntents -= 1;
    }
  }

  /** Whether this page still owns a run that may launch a child. */
  function managedSerialRunLive(): boolean {
    const snapshot = managedSerialRunner?.snapshot();
    return (
      snapshot !== undefined &&
      !managedSerialDetachRequested &&
      (managedSerialIntents > 0 ||
        (snapshot.attached && snapshot.parentState === "active"))
    );
  }

  /**
   * Release the authorized parent that a refused Start leaves behind, then forget its runner.
   *
   * Why: the sidebar reads a fresh qualification before every Start, and the qualification is part
   * of the start identity, so a runner that keeps this parent answers every later Start with
   * `invalid_start_intent` before any request, until a page reload: with the file restored, with a
   * new plan, and with the very same plan. The parent would also hold the Context workspace until
   * its idle lease runs out (15 minutes), and a reload leaves no control that could cancel it.
   *
   * CRITICAL: every 409 the server ANSWERS to a Start qualifies, whatever its code, because the
   * cancel is guarded by the revision: it carries the revision of the AUTHORIZED parent, and the
   * server refuses a cancel whose revision is not the parent's current one (`stale_parent`). A
   * Start that did commit moved the revision, and this runner then reads a started state, so it can
   * never be cancelled here. A 5xx or a transport failure never reaches the cancel: the outcome of
   * that Start is unknown, and the ambiguity rules own it. The tempting changes this forbids:
   * cancelling after any failed Start, and keeping the parent after a refusal the user can repair
   * so that "the same page retries" it.
   *
   * CRITICAL: a cancel that the server ANSWERS with a 4xx refusal (in practice `stale_parent`)
   * forgets the runner too. That parent can then be neither started again (its Start was refused
   * and the start id is bound to it) nor cancelled by this page, yet a kept runner stays at
   * `authorized`: the next Generate with a changed plan then throws `invalid_start_intent` before
   * any request, the same plan retries the dead parent, and Refresh keeps it, until a page reload.
   * The server keeps every authority, so a live parent holds its lease exactly as after a reload.
   * A 5xx or a transport failure keeps the runner: the cancel may have landed, and the ambiguity
   * rules own an unknown outcome. The tempting changes this forbids: forgetting after a 5xx or a
   * transport failure, telling `stale_parent` apart by widening the closed code list, and
   * retrying the cancel in a loop. The user still sees the Start's own refusal.
   */
  async function releaseRefusedStart(
    runner: SerialRunner,
    error: unknown,
  ): Promise<void> {
    if (
      !(error instanceof ManagedSequenceClientError) ||
      error.status !== 409 ||
      runner.snapshot().parentState !== "authorized"
    )
      return;
    try {
      await runner.cancel();
      if (managedSerialRunner === runner) managedSerialRunner = undefined;
    } catch (cancelError) {
      // An answered 4xx refusal of the cancel: this runner is dead weight (see CRITICAL above).
      if (
        cancelError instanceof ManagedSequenceClientError &&
        cancelError.status >= 400 &&
        cancelError.status < 500 &&
        managedSerialRunner === runner
      )
        managedSerialRunner = undefined;
      /* Otherwise the outcome is unknown: the runner stays. The user sees the Start's own refusal. */
    }
  }

  async function startManagedSerialSequence(
    intent: ManagedSerialSequenceStartIntent,
    bindings: ManagedSerialSequenceBindings,
  ): Promise<void> {
    managedSerialFailure = null;
    managedSerialDetachRequested = false;
    const runner = serialRunnerForStart(bindings);
    // The workflow shown at the press. None (no tab open) captures nothing and holds nothing.
    if (bindings.generatedOn === undefined) startedOn.delete(runner);
    else startedOn.set(runner, bindings.generatedOn);
    if (bindings.onChildQueued === undefined) queuedBy.delete(runner);
    else queuedBy.set(runner, bindings.onChildQueued);
    managedSerialStarts += 1;
    try {
      await launching(runner.start(intent));
    } catch (error) {
      await releaseRefusedStart(runner, error);
      throw error;
    } finally {
      managedSerialStarts -= 1;
    }
  }

  async function reattachManagedSerialSequence(
    bindings: ManagedSerialSequenceBindings,
  ) {
    managedSerialFailure = null;
    managedSerialDetachRequested = true;
    managedSerialRunner ??= newManagedSerialRunner(bindings);
    try {
      const reattached = await managedSerialRunner.reattach();
      // The segment that was running when the page was left holds no child here, so its Context is
      // told apart only by the prompt the parent names.
      if (reattached.activePromptId !== null)
        session.segmentPromptIds.add(reattached.activePromptId);
      return reattached;
    } catch (error) {
      managedSerialFailure = safeManagedSerialFailure(error);
      throw error;
    }
  }

  function observeManagedSerialRunning(promptId: string): boolean {
    const runner = managedSerialRunner;
    if (runner === undefined) return false;
    const matched = runner.snapshot().activeQueuePromptId === promptId;
    trackManagedSerialEvent(runner.recordRunning(promptId));
    return matched;
  }

  function observeManagedSerialArtifact(
    event: SaveVideoArtifactEvent,
  ): boolean {
    const runner = managedSerialRunner;
    if (runner === undefined) return false;
    const matched = runner.snapshot().activeQueuePromptId === event.promptId;
    trackManagedSerialEvent(runner.recordArtifact(event));
    return matched;
  }

  function observeManagedSerialTerminal(
    event: ExecutionTerminalEvent,
  ): boolean {
    const runner = managedSerialRunner;
    if (runner === undefined) return false;
    const matched = runner.snapshot().activeQueuePromptId === event.promptId;
    trackManagedSerialEvent(runner.recordTerminal(event));
    return matched;
  }

  // `cause` is also the pagehide Event, which is a leave like any other.
  async function detachManagedSerialSequence(
    cause?: Event | "dispose",
  ): Promise<void> {
    const runner = managedSerialRunner;
    // Before the guard: a disposal after a leave must still stop the launch in flight.
    if (cause === "dispose") runner?.revoke();
    // The runner revokes successor authority synchronously inside detach(). Avoid a second
    // best-effort backend signal when host loss, unmount and disposal collapse together.
    const parentState = runner?.snapshot().parentState;
    if (
      runner === undefined ||
      managedSerialDetachRequested ||
      parentState === "succeeded" ||
      parentState === "cancelled"
    )
      return;
    managedSerialDetachRequested = true;
    try {
      await runner.detach();
    } catch (error) {
      managedSerialFailure = safeManagedSerialFailure(error);
    }
  }

  async function cancelManagedSerialSequence(): Promise<void> {
    const runner = managedSerialRunner;
    if (runner === undefined)
      throw new ManagedSerialSequenceRunnerError("sequence_unavailable");
    managedSerialFailure = null;
    managedSerialDetachRequested = true;
    try {
      await runner.cancel();
    } catch (error) {
      managedSerialFailure = safeManagedSerialFailure(error);
      throw error;
    }
  }

  async function resumeManagedSerialSequence(identity?: {
    activeWorkflowFingerprint: string;
    ownedProjectionFingerprint: string;
  }): Promise<void> {
    const runner = managedSerialRunner;
    // A local hold never left the backend parent, so it resumes without one.
    const held = runner !== undefined && runner.snapshot().holdReason !== null;
    if (runner === undefined || (!held && identity === undefined))
      throw new ManagedSerialSequenceRunnerError("sequence_unavailable");
    managedSerialFailure = null;
    managedSerialDetachRequested = false;
    await launching(held ? runner.releaseHold() : runner.resume(identity!));
  }

  async function retryManagedSerialSequence(identity: {
    segmentId: string;
    activeWorkflowFingerprint: string;
    ownedProjectionFingerprint: string;
  }): Promise<void> {
    const runner = managedSerialRunner;
    if (runner === undefined)
      throw new ManagedSerialSequenceRunnerError("sequence_unavailable");
    managedSerialFailure = null;
    managedSerialDetachRequested = false;
    await launching(runner.retry(identity));
  }

  async function settleManagedSerialSequence(): Promise<void> {
    while (managedSerialTasks.size > 0)
      await Promise.all([...managedSerialTasks]);
  }

  function managedSerialSequenceSnapshot() {
    return Object.freeze({
      ...(managedSerialRunner?.snapshot() ?? {
        attached: false,
        parentSequenceId: null,
        parentState: null,
        parentRevision: null,
        activeSegmentId: null,
        activeQueuePromptId: null,
        holdReason: null,
        diagnostics: undefined,
      }),
      live: managedSerialRunLive(),
      failure: managedSerialFailure,
    });
  }

  /** The workflow label this session's runner bound its parent's children with, if any. */
  function managedSerialCanvasLabel() {
    return managedSerialRunner?.canvasLabel() ?? null;
  }

  return {
    cancelManagedSerialSequence,
    detachManagedSerialSequence,
    managedSerialCanvasLabel,
    managedSerialSequenceSnapshot,
    observeManagedSerialArtifact,
    observeManagedSerialRunning,
    observeManagedSerialTerminal,
    reattachManagedSerialSequence,
    resumeManagedSerialSequence,
    retryManagedSerialSequence,
    settleManagedSerialSequence,
    startManagedSerialSequence,
  };
}
