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
import { readActiveWorkflow } from "../host/canvasOwnedWrite";
import type {
  ExecutionTerminalEvent,
  SaveVideoArtifactEvent,
} from "../host/sidebarHost";
import type { ShellRuntime } from "./shellSession";

export type ManagedSerialSequenceBindings = Readonly<{
  resolveChild: ManagedSerialResolveChild;
  resolveReuse?: ManagedSerialResolveReuse;
  readModelFiles?: () => ModelFileChoices | undefined;
  /** The workflow shown when Generate was pressed: the only one this sequence may write into. */
  generatedOn?: object;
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
    if (
      error instanceof AppModeError &&
      (error.code === "compile_failed" ||
        error.code === "sequence_media_changed" ||
        error.code === "sequence_media_unavailable")
    )
      return error.code;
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

  function newManagedSerialRunner(
    bindings: ManagedSerialSequenceBindings,
  ): SerialRunner {
    const runner: SerialRunner = createManagedSerialSequenceRunner({
      parentClient: deps.managedSequenceClient,
      coordinatorClient: deps.sequenceCoordinator,
      reattachStore: deps.managedSequenceReattachStore,
      historyClient: deps.comfyPromptHistoryClient,
      startChild: startSerialChild,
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
    // An authorized parent retained after a concrete-file refusal must retry that same parent.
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
   * Why: that parent holds the Context workspace until its idle lease runs out (15 minutes). A
   * reload leaves the fresh runner with no authority over it and no control to cancel it, so the
   * next Apply and queue is refused for the whole lease; a retry on this page would also send a
   * stale qualification. Only a generic 409 qualifies: the client turns every start refusal
   * outside its closed list into `managed_sequence_rejected`, and that list must stay closed. The
   * media, storage and continuation refusals are not matched, so they keep the retained parent
   * that the same page retries.
   *
   * CRITICAL: the cancel carries the revision of the AUTHORIZED parent, and the server refuses a
   * cancel whose revision is not the parent's current one (`stale_parent`). A Start that did commit
   * moved the revision, and this runner then reads a started state, so it can never be cancelled
   * here, whatever the 409 meant. A 5xx or a transport failure never reaches the cancel either:
   * the outcome of that Start is unknown, and the ambiguity rules own it. The tempting change this
   * forbids: cancelling after any failed Start, or widening the refusal codes to tell the drift apart.
   * Best effort: a refused cancel keeps the runner and the Start's own failure.
   */
  async function releaseRefusedStart(
    runner: SerialRunner,
    error: unknown,
  ): Promise<void> {
    if (
      !(error instanceof ManagedSequenceClientError) ||
      error.code !== "managed_sequence_rejected" ||
      error.status !== 409 ||
      runner.snapshot().parentState !== "authorized"
    )
      return;
    try {
      await runner.cancel();
      if (managedSerialRunner === runner) managedSerialRunner = undefined;
    } catch {
      /* The parent keeps its lease; the user sees the Start's own refusal. */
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
      return await managedSerialRunner.reattach();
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
