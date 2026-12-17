// The page owns a managed serial run, not the sidebar view or the open workflow tab. This drives
// the real extension registration, App Mode session and serial runner together.

import { describe, expect, it, vi } from "vitest";

import { createLocaleStore } from "../src/i18n/localeStore";
import type {
  AppModeInputs,
  AppModeStartOptions,
  AppModeStartResult,
  ManagedAppModePreflight,
} from "../src/host/appMode";
import { createManagedSequenceReattachStore } from "../src/host/managedSequence";
import type { ManagedSequenceMutationResult } from "../src/host/managedSequence";
import type { SequenceCoordinatorResult } from "../src/host/sequenceCoordinator";
import { createAppModeCorrelation } from "../src/lifecycle/appModeCorrelation";
import { createAppModeMachine } from "../src/lifecycle/appModeMachine";
import { createAppModeSession } from "../src/lifecycle/appModeSession";
import { createExtensionRegistration } from "../src/lifecycle/extensionRegistration";
import { createAppModeInterpreter } from "../src/lifecycle/interpreter";
import {
  createShellSession,
  type ShellActions,
  type ShellDeps,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { initialShellState } from "../src/state/shellState";

const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
const segments = ["segment.1", "segment.2", "segment.3"];
const parentSequenceId = "managed.sequence.view";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

const preflight: ManagedAppModePreflight = {
  bootstrap: { output: {}, workflow: {} },
  observation: {
    schema: "h3.context.prepared_graph_observation.v4",
    route: "existing",
    graph_fingerprint: fp("5"),
    compiled_prompt_fingerprint: fp("6"),
    owned_projection_fingerprint: fp("9"),
    owned_node_ids: ["1"],
    owned_link_ids: [],
    model_fingerprint: fp("7"),
    runtime_fingerprint: fp("8"),
    fingerprint_domain: "output_producing_graph",
    expected_frames: 192,
    source_identity: null,
    timeout_ms: 60_000,
    native_anchor_node_id: "native.1",
  },
  productShellNodeId: "product.shell.1",
  nativeAnchorNodeId: "native.1",
};

type RegisteredView = Readonly<{
  mountView(container: HTMLElement): void;
  unmountView(): void;
  disposeExtension(): void;
  onGraph(inspection: unknown, source?: string): void;
}>;

function harness() {
  const workflowAuthority = {};
  const workflows = { activeWorkflow: workflowAuthority as object };
  const actions: string[] = [];
  const queued: string[] = [];
  let revision = -1;
  let terminals = 0;
  let launching = "";
  let duringLaunch: (() => void) | undefined;
  // What the product's resolver reads for each child: the owned nodes of the canvas last written.
  const resolvedAgainst: (readonly string[] | undefined)[] = [];

  const result = (
    state: ManagedSequenceMutationResult["state"],
    extra: Partial<ManagedSequenceMutationResult> = {},
  ): ManagedSequenceMutationResult =>
    Object.freeze({
      schema: "h3.context.managed_sequence_result.v1",
      parentSequenceId,
      authorizationFingerprint: fp("1"),
      readAuthorityFingerprint: fp("2"),
      state,
      revision: ++revision,
      execution: null,
      childAuthority: null,
      contextWorkspaceHandle: null,
      parentExpiresAtEpochMs: 87_400_000,
      replayed: false,
      ...extra,
    });

  const parentClient = {
    read: vi.fn(),
    send: vi.fn(
      async (
        _requestId: string,
        action: string,
        payload: Record<string, unknown>,
      ) => {
        actions.push(action);
        if (action === "authorize_sequence") return result("authorized");
        if (action === "detach_client") return result("paused_client_absent");
        if (action === "cancel_sequence") return result("cancelled");
        if (action === "record_terminal") {
          terminals += 1;
          return result(terminals === segments.length ? "succeeded" : "active");
        }
        if (action === "prepare_sequence_child") {
          launching = payload.segment_id as string;
          const next = result("active", {
            contextWorkspaceHandle: `ws_${"c".repeat(40)}`,
          });
          return Object.freeze({
            ...next,
            execution: Object.freeze({
              parentSequenceId,
              parentAuthorizationFingerprint: fp("1"),
              segmentId: launching,
              slotRevision: next.revision,
              attemptEpoch: 1,
              materializationReceiptFingerprint: fp("3"),
              predecessorTerminalFingerprint:
                payload.predecessor_terminal_fingerprint as string | null,
              requestId: `prepare.${launching}`,
              jobCount: 1,
              fingerprint: fp("4"),
            }),
          });
        }
        if (action === "bind_prepared_child")
          return result("active", {
            childAuthority: {
              schema: "h3.context.managed_sequence_child_authority.v1",
              runHandle: `mc_${"1".repeat(40)}`,
              stateFingerprint: fp("4"),
              jobId: "job.1",
              transactionId: "transaction.1",
            },
          });
        return result("active");
      },
    ),
  };
  const coordinatorClient = {
    send: vi.fn(
      async (
        _requestId: string,
        action: string,
        payload: Record<string, unknown>,
      ) =>
        ({
          schema: "h3.context.generation_coordinator.response.v1",
          runHandle: payload.run_handle as string,
          disposition: action === "release_sequence" ? "released" : "submitted",
          artifactAuthority:
            action === "record_terminal"
              ? { receiptFingerprint: fp("a"), byteLength: 1 }
              : null,
          terminalFingerprint: action === "record_terminal" ? fp("b") : null,
          sequence: { state_fingerprint: fp("c") },
          production: {},
        }) as unknown as SequenceCoordinatorResult,
    ),
  };

  const session = createShellSession();
  session.appModeAdmissions.set("t2va", { status: "admitted" });
  const shellActions = {
    serializeGraphForDiagnostics: vi.fn(() => ({})),
    releaseProjectionQuarantineIfGraphChanged: vi.fn(),
    clearDeferredAppModeProjections: vi.fn(),
    clearDeferredAppModeTerminals: vi.fn(),
    clearDeferredManagedArtifacts: vi.fn(),
    clearActiveAppModeExecution: vi.fn(),
    currentProjection: vi.fn(() => undefined),
    currentProjectionSuppression: vi.fn(() => undefined),
    interruptedShellState: vi.fn(() => initialShellState),
    closeProductionMediaPreview: vi.fn(),
    renderCurrent: vi.fn(),
    recordManagedStage: vi.fn(),
    recordSurroundingsEvidence: vi.fn(),
    captureViewFocus: vi.fn(),
    ensureBuildProvenance: vi.fn(),
    ensureProductionWorkspace: vi.fn(),
    ensureProviderProjection: vi.fn(),
    invalidateViewFocusClaim: vi.fn(),
    nleDisposeOverlay: vi.fn(),
    nleStopOwnerRenewal: vi.fn(),
    nleSyncOwnerRenewal: vi.fn(),
    recordPageLocalFocus: vi.fn(),
    releaseMediaRuntime: vi.fn(),
    releaseProviderSession: vi.fn(),
    resumeProductionSession: vi.fn(),
    retainedAssetsLeave: vi.fn(),
    workspaceStateLeave: vi.fn(),
  } as unknown as ShellActions;

  // Wired as `entry.tsx` wires it: disposal reaches the run only through the interpreter.
  const lifecycle = createAppModeInterpreter({
    machine: createAppModeMachine(),
    onInvalidate: () => {
      void shellActions.detachManagedSerialSequence();
    },
    onDispose: () => {
      void shellActions.detachManagedSerialSequence("dispose");
    },
  });
  const start = vi.fn(
    async (
      _inputs: AppModeInputs,
      options: AppModeStartOptions = {},
    ): Promise<AppModeStartResult> => {
      const segmentId = launching;
      duringLaunch?.();
      duringLaunch = undefined;
      const authority = await options.prepareManaged!(preflight);
      authority.bindCanvasIdentity?.({
        workflowAuthority,
        ownedReference: {
          nodeIds: ["1"],
          linkIds: [],
          anchorNodeId: "1",
          authoredWidgetNodeIds: [],
        },
      });
      queued.push(segmentId);
      authority.onQueueSubmitted();
      const accepted: AppModeStartResult = {
        queueResult: {
          prompt_id: `prompt.${segmentId}`,
          number: 1,
          nodeErrorClassTypes: Object.freeze([]),
          nodeErrorTypes: Object.freeze([]),
        },
        graphFingerprint: preflight.observation.graph_fingerprint,
        compiledPromptFingerprint:
          preflight.observation.compiled_prompt_fingerprint,
        ownedProjectionFingerprint: fp("9"),
        ownedNodeIds: ["1"],
        ownedLinkIds: [],
        queuePromptId: `prompt.${segmentId}`,
        route: "existing",
      };
      await authority.onQueueAccepted(accepted);
      return accepted;
    },
  );

  let registered: RegisteredView | undefined;
  const deps = {
    app: { extensionManager: { workflow: workflows } },
    appModeLifecycle: lifecycle,
    appModeController: {
      capability: () => ({ status: "ready" as const }),
      admission: vi.fn(),
      start,
    },
    managedSequenceClient: parentClient,
    managedSequenceReattachStore: createManagedSequenceReattachStore(
      memoryStorage(),
      () => 1_000,
    ),
    comfyPromptHistoryClient: { read: vi.fn() },
    sequenceCoordinator: coordinatorClient,
    entrySetup: {
      setup(install: () => void) {
        install();
        return true;
      },
      dispose(cleanup: () => void) {
        cleanup();
        return true;
      },
    },
    host: {
      register(next: RegisteredView) {
        registered = next;
      },
    },
    localeStore: createLocaleStore(),
    mount: { mount: vi.fn(), unmount: vi.fn(), update: vi.fn() },
    pageRegistry: {
      getSnapshot: () => ({ selected: "context" as const }),
      subscribe: () => vi.fn(),
    },
    performanceRecorder: {
      measure(_name: string, operation: () => void) {
        operation();
      },
    },
    productionProposalDispatcher: {
      clearSensitive: vi.fn(),
      dispose: vi.fn(),
      resetAll: vi.fn(),
    },
  } as unknown as ShellDeps;
  const runtime = Object.freeze({
    session,
    deps,
    actions: shellActions,
  }) satisfies ShellRuntime;
  Object.assign(shellActions, createAppModeSession(runtime));
  shellActions.managedCanvasIdentityFromPreparation =
    createAppModeCorrelation(runtime).managedCanvasIdentityFromPreparation;
  const extension = createExtensionRegistration(runtime);
  extension.setup();
  if (registered === undefined) throw new Error("view was not registered");
  const view = registered;

  const begin = () =>
    shellActions.startManagedSerialSequence(
      {
        authorization: {
          workspace_handle: `pw_${"w".repeat(40)}`,
          expected_workspace_revision: 1,
          expected_workspace_fingerprint: fp("1"),
          expected_plan_fingerprint: fp("2"),
          generation_plan_fingerprint: fp("3"),
          compiler_fingerprint: fp("4"),
          host_capability_fingerprint: fp("5"),
          generation_acceleration: {
            image_to_video: { mode: "lightning" as const, steps: 6 },
          },
          explicit_intent: "generate_approved_sequence",
        },
        qualificationFingerprint: fp("6"),
        segmentIds: segments,
      },
      {
        resolveChild: async () => (
          resolvedAgainst.push(
            session.acceptedManagedIdentity?.ownedReference.nodeIds,
          ),
          {
            inputs: {
              task_mode: "t2va",
              user_intent: "synthetic",
              duration_milliseconds: 8_000,
              frame_count: 192,
            },
            options: { useExisting: true },
            workflowAuthority,
            activeWorkflowFingerprint: fp("7"),
            generationAcceleration: {
              image_to_video: { mode: "lightning" as const, steps: 6 },
            },
            previousOwnedProjectionFingerprint: fp("8"),
          }
        ),
      },
    );
  // As the host's success event does: the runner first, then the App Mode run.
  const finish = async (segmentId: string) => {
    const run = lifecycle.getRunSequence();
    shellActions.observeManagedSerialTerminal({
      promptId: `prompt.${segmentId}`,
      kind: "success",
    });
    shellActions.completeAppModeLifecycle(run);
    await shellActions.settleManagedSerialSequence();
  };
  const show = (workflow: object) => {
    workflows.activeWorkflow = workflow;
    extension.beforeConfigureGraph();
  };
  // A tab the host has finished loading also reports its graph to the registered view.
  const reportGraph = () =>
    view.onGraph(
      { status: "ready", nodeCount: 0, anchors: [], executionNodeId: "1" },
      "graph",
    );
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = () => {
    view.disposeExtension();
    container.remove();
  };

  return {
    session,
    shellActions,
    actions,
    queued,
    resolvedAgainst,
    view,
    container,
    workflowAuthority,
    begin,
    finish,
    show,
    reportGraph,
    dispose,
    onNextLaunch(act: () => void) {
      duringLaunch = act;
    },
  };
}

describe("a managed serial run and the page that owns it", () => {
  it("queues each segment once across a closed view and a workflow switch and return", async () => {
    const run = harness();
    run.view.mountView(run.container);
    await run.begin();

    run.view.unmountView();
    run.view.mountView(run.container);
    run.view.unmountView();

    // The queue establishes it: no projection is accepted while another workflow is shown, and
    // the next child is resolved against what this one wrote.
    const written = run.session.acceptedManagedIdentity;
    expect(written).toMatchObject({
      workflowAuthority: run.workflowAuthority,
      ownedReference: { nodeIds: ["1"] },
    });
    run.show({});
    expect(run.session.acceptedManagedIdentity).toBe(written);

    await run.finish("segment.1");
    expect(run.queued).toEqual(["segment.1"]);
    expect(run.shellActions.managedSerialSequenceSnapshot()).toMatchObject({
      attached: true,
      parentState: "active",
      holdReason: "workflow_not_current",
      live: true,
    });

    run.show(run.workflowAuthority);
    run.reportGraph();
    await run.shellActions.resumeManagedSerialSequence();
    await run.finish("segment.2");
    await run.finish("segment.3");

    expect(run.queued).toEqual(segments);
    expect(run.resolvedAgainst).toEqual([undefined, ["1"], ["1"]]);
    expect(run.actions).not.toContain("detach_client");
    expect(run.actions).not.toContain("resume_sequence");
    expect(run.shellActions.managedSerialSequenceSnapshot()).toMatchObject({
      parentState: "succeeded",
      holdReason: null,
      failure: null,
      live: false,
    });
    run.dispose();
  });

  it("lets a launch in flight finish when the canvas is configured under it", async () => {
    const run = harness();
    await run.begin();

    run.onNextLaunch(() => run.show(run.workflowAuthority));
    await run.finish("segment.1");

    expect(run.queued).toEqual(["segment.1", "segment.2"]);
    expect(run.actions).not.toContain("detach_client");
    expect(run.actions).not.toContain("fail_prepared_child");
    expect(run.shellActions.managedSerialSequenceSnapshot()).toMatchObject({
      attached: true,
      failure: null,
      live: true,
    });
    run.dispose();
  });

  it("still detaches when the page ends", async () => {
    const run = harness();
    run.view.mountView(run.container);
    await run.begin();
    run.view.unmountView();
    expect(run.shellActions.managedSerialSequenceSnapshot().attached).toBe(
      true,
    );

    run.view.mountView(run.container);
    window.dispatchEvent(new Event("pagehide"));
    await run.shellActions.settleManagedSerialSequence();
    await run.finish("segment.1");

    expect(run.actions).toContain("detach_client");
    expect(run.queued).toEqual(["segment.1"]);
    run.dispose();
  });

  it("detaches when the extension is disposed with the view already closed", async () => {
    const run = harness();
    run.view.mountView(run.container);
    await run.begin();
    run.view.unmountView();

    run.dispose();
    await run.shellActions.settleManagedSerialSequence();

    expect(run.actions).toContain("detach_client");
  });

  it("clears the accepted identity on a configure once no run is live", async () => {
    const run = harness();
    await run.begin();
    await run.shellActions.cancelManagedSerialSequence();

    run.session.acceptedManagedIdentity = Object.freeze({}) as never;
    run.show({});

    expect(run.session.acceptedManagedIdentity).toBeUndefined();
    run.dispose();
  });
});
