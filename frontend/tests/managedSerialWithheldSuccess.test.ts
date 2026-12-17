// A serial child that succeeds while another workflow is shown leaves its run attached, so the
// workflow-not-current hold forms and Resume launches the next slot. Every other terminal keeps
// its failure path.

import { describe, expect, it, vi } from "vitest";

import type {
  AppModeInputs,
  AppModeStartOptions,
  AppModeStartResult,
  ManagedAppModePreflight,
} from "../src/host/appMode";
import { createManagedSequenceReattachStore } from "../src/host/managedSequence";
import type { ManagedSequenceMutationResult } from "../src/host/managedSequence";
import type { SequenceCoordinatorResult } from "../src/host/sequenceCoordinator";
import type { ExecutionTerminalEvent } from "../src/host/sidebarHost";
import { createAppModeCorrelation } from "../src/lifecycle/appModeCorrelation";
import { createAppModeInterpreter } from "../src/lifecycle/interpreter";
import { createAppModeMachine } from "../src/lifecycle/appModeMachine";
import { createAppModeSession } from "../src/lifecycle/appModeSession";
import {
  createShellSession,
  type ShellActions,
  type ShellDeps,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";

const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
const parentSequenceId = "managed.sequence.withheld";
const segments = ["segment.1", "segment.2"];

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

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The real App Mode session, correlation and serial runner over fake wire clients. */
function harness() {
  const workflowAuthority = {};
  const host = { activeWorkflow: workflowAuthority as object };
  const { app } = fixtureBackedAppModeHost(
    {
      extensionManager: {
        workflow: {
          get activeWorkflow() {
            return host.activeWorkflow;
          },
        },
      },
    },
    {},
  );
  const parentActions: string[] = [];
  const queued: string[] = [];
  let revision = -1;
  let terminals = 0;
  let launching = "";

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
        parentActions.push(action);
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
  const onInvalidate = vi.fn(() => {
    // The same wiring as entry.tsx: an invalidation detaches the serial run.
    void shellActions.detachManagedSerialSequence();
  });
  const lifecycle = createAppModeInterpreter({
    machine: createAppModeMachine(),
    onInvalidate,
  });
  const shellActions = {
    serializeGraphForDiagnostics: vi.fn(() => ({})),
    releaseProjectionQuarantineIfGraphChanged: vi.fn(),
    currentProjection: vi.fn(() => undefined),
    renderCurrent: vi.fn(),
    recordManagedStage: vi.fn(),
    recordSurroundingsEvidence: vi.fn(),
  } as unknown as ShellActions;
  const controller = {
    capability: () => ({ status: "ready" as const }),
    admission: vi.fn(),
    start: async (
      _inputs: AppModeInputs,
      options: AppModeStartOptions = {},
    ): Promise<AppModeStartResult> => {
      const segmentId = launching;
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
      queued.push(`prompt.${segmentId}`);
      authority.onQueueSubmitted();
      shellActions.observeManagedSerialRunning(`prompt.${segmentId}`);
      const started: AppModeStartResult = {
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
      await authority.onQueueAccepted(started);
      return started;
    },
  };
  const deps = {
    app,
    managedSequenceClient: parentClient,
    managedSequenceReattachStore: createManagedSequenceReattachStore(
      memoryStorage(),
      () => 1_000,
    ),
    comfyPromptHistoryClient: { read: vi.fn() },
    sequenceCoordinator: coordinatorClient,
    appModeLifecycle: lifecycle,
    appModeController: controller,
  } as unknown as ShellDeps;
  const runtime = Object.freeze({
    session,
    deps,
    actions: shellActions,
  }) satisfies ShellRuntime;
  Object.assign(shellActions, createAppModeSession(runtime));
  Object.assign(shellActions, createAppModeCorrelation(runtime));
  const failSpy = vi.spyOn(shellActions, "failAppModeLifecycle");

  const start = () =>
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
        resolveChild: async () => ({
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
        }),
      },
    );

  /** What the host's terminal hook does, in its order. */
  const deliver = (
    promptId: string,
    kind: ExecutionTerminalEvent["kind"],
    sides: "both" | "app_mode" = "both",
  ) => {
    const event: ExecutionTerminalEvent = { promptId, kind };
    if (sides === "both") shellActions.observeManagedSerialTerminal(event);
    if (shellActions.consumeManagedTerminal(event)) return;
    shellActions.observeAppModeExecutionTerminal(event);
  };

  return {
    workflowAuthority,
    host,
    session,
    lifecycle,
    shellActions,
    failSpy,
    onInvalidate,
    parentActions,
    queued,
    start,
    deliver,
  };
}

describe("a serial child succeeds while another workflow is shown", () => {
  it("keeps the run attached, holds, and lets Resume launch the next slot unspent", async () => {
    const run = harness();
    await run.start();
    expect(run.queued).toEqual(["prompt.segment.1"]);

    // The user switches to another workflow tab during segment 1.
    run.host.activeWorkflow = {};
    run.deliver("prompt.segment.1", "success");
    await run.shellActions.settleManagedSerialSequence();
    await flush();

    expect(run.failSpy).not.toHaveBeenCalled();
    expect(run.onInvalidate).not.toHaveBeenCalled();
    expect(run.parentActions).not.toContain("detach_client");
    expect(run.shellActions.managedSerialSequenceSnapshot()).toMatchObject({
      attached: true,
      parentState: "active",
      holdReason: "workflow_not_current",
      live: true,
    });
    expect(run.lifecycle.getSnapshot().value).toBe("terminal.done");
    expect(run.session.state.status).not.toBe("error");
    expect(run.session.state.status).not.toBe("working");
    // Nothing of slot 2 was prepared or queued while the other workflow was shown.
    expect(run.queued).toEqual(["prompt.segment.1"]);

    // Back on the run's workflow, Resume releases the hold without a recovery row.
    run.host.activeWorkflow = run.workflowAuthority;
    await run.shellActions.resumeManagedSerialSequence();
    await run.shellActions.settleManagedSerialSequence();
    expect(run.queued).toEqual(["prompt.segment.1", "prompt.segment.2"]);
    expect(
      run.parentActions.filter((action) => action === "prepare_sequence_child"),
    ).toHaveLength(2);
    expect(run.parentActions).not.toContain("detach_client");
    expect(run.parentActions).not.toContain("resume_sequence");
    expect(run.parentActions).not.toContain("retry_slot");

    run.shellActions.observeManagedSerialTerminal({
      promptId: "prompt.segment.2",
      kind: "success",
    });
    await run.shellActions.settleManagedSerialSequence();
    expect(run.shellActions.managedSerialSequenceSnapshot()).toMatchObject({
      parentState: "succeeded",
    });
    expect(run.parentActions).not.toContain("detach_client");
  });

  it.each([
    ["error", "execution_failed"],
    ["interrupted", "execution_interrupted"],
  ] as const)(
    "still fails and detaches on a %s terminal",
    async (kind, code) => {
      const run = harness();
      await run.start();
      run.host.activeWorkflow = {};
      run.deliver("prompt.segment.1", kind, "app_mode");
      await run.shellActions.settleManagedSerialSequence();
      await flush();

      expect(run.failSpy).toHaveBeenCalledWith(
        expect.any(Number),
        code,
        "retry",
      );
      expect(run.session.state).toMatchObject({ status: "error", code });
      expect(run.onInvalidate).toHaveBeenCalled();
      expect(run.parentActions).toContain("detach_client");
    },
  );

  it("still fails and detaches on a success with no projection while its own workflow is shown", async () => {
    const run = harness();
    await run.start();
    run.deliver("prompt.segment.1", "success", "app_mode");
    await run.shellActions.settleManagedSerialSequence();
    await flush();

    expect(run.failSpy).toHaveBeenCalledWith(
      expect.any(Number),
      "projection_missing",
      "retry",
    );
    expect(run.session.state).toMatchObject({
      status: "error",
      code: "projection_missing",
    });
    expect(run.parentActions).toContain("detach_client");
  });

  it("leaves a success whose projection is retained on its existing path", async () => {
    const run = harness();
    await run.start();
    run.host.activeWorkflow = {};
    run.session.acceptedProjectionPromptIds.add("prompt.segment.1");
    run.session.state = {
      status: "projected",
      projection: { correlation: { prompt_id: "prompt.segment.1" } },
    } as unknown as typeof run.session.state;
    run.deliver("prompt.segment.1", "success", "app_mode");
    await flush();

    expect(run.failSpy).not.toHaveBeenCalled();
    expect(run.onInvalidate).not.toHaveBeenCalled();
    expect(run.session.state.status).toBe("projected");
    expect(run.lifecycle.getSnapshot().value).toBe("terminal.done");
  });
});
