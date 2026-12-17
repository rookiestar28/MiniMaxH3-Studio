// Leaving the view, or showing another workflow, stops successors and never the child already
// launching. Cancel and disposal stop that child too.

import { describe, expect, it, vi } from "vitest";

import {
  createManagedSequenceReattachStore,
  createManagedSerialSequenceRunner,
  type ManagedSequenceMutationResult,
  type ManagedSerialSequenceStartIntent,
} from "../src/host/managedSequence";
import type {
  AppModeStartResult,
  ManagedAppModePreflight,
} from "../src/host/appMode";
import type { SequenceCoordinatorResult } from "../src/host/sequenceCoordinator";

const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
const segments = ["segment.1", "segment.2", "segment.3"];
const parentSequenceId = "managed.sequence.1";

const intent: ManagedSerialSequenceStartIntent = {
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
};

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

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

type Window = "reuse" | "prepare" | "resolve" | "compile";

function harness() {
  const workflowAuthority = {};
  const host = { activeWorkflow: workflowAuthority as object };
  const actions: string[] = [];
  const queued: string[] = [];
  const holds = new Map<string, ReturnType<typeof deferred>>();
  let revision = -1;
  let terminals = 0;
  let launching = "";

  // Parks the launch of `segmentId` inside one of its awaits until the test releases it.
  const park = (window: Window, segmentId: string) => {
    const gate = deferred();
    const entered = deferred();
    holds.set(`${window}:${segmentId}`, gate);
    holds.set(`entered:${window}:${segmentId}`, entered);
    return { release: gate.release, entered: entered.promise };
  };
  const pass = async (window: Window, segmentId: string) => {
    holds.get(`entered:${window}:${segmentId}`)?.release();
    await holds.get(`${window}:${segmentId}`)?.promise;
  };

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
        if (action === "fail_prepared_child") return result("paused_failure");
        if (action === "record_terminal") {
          terminals += 1;
          return result(terminals === segments.length ? "succeeded" : "active");
        }
        if (action === "prepare_sequence_child") {
          const segmentId = payload.segment_id as string;
          launching = segmentId;
          await pass("prepare", segmentId);
          const next = result("active", {
            contextWorkspaceHandle: `ws_${"c".repeat(40)}`,
          });
          return Object.freeze({
            ...next,
            execution: Object.freeze({
              parentSequenceId,
              parentAuthorizationFingerprint: fp("1"),
              segmentId,
              slotRevision: next.revision,
              attemptEpoch: 1,
              materializationReceiptFingerprint: fp("3"),
              predecessorTerminalFingerprint:
                payload.predecessor_terminal_fingerprint as string | null,
              requestId: `prepare.${segmentId}`,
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

  const runner = createManagedSerialSequenceRunner({
    parentClient,
    coordinatorClient,
    reattachStore: createManagedSequenceReattachStore(
      memoryStorage(),
      () => 1_000,
    ),
    // `null` asks about the tab Generate was pressed on, before any child is bound; this harness
    // has no such capture, so it is current.
    isWorkflowCurrent: (bound) =>
      bound === null || bound === host.activeWorkflow,
    resolveReuse: async (segmentId) => {
      await pass("reuse", segmentId);
      return null;
    },
    resolveChild: async () => {
      await pass("resolve", launching);
      return {
        inputs: {
          task_mode: "t2va",
          user_intent: "synthetic",
          duration_milliseconds: 8_000,
          frame_count: 192,
        },
        workflowAuthority,
        activeWorkflowFingerprint: fp("8"),
        generationAcceleration: {
          image_to_video: { mode: "lightning" as const, steps: 6 },
        },
        previousOwnedProjectionFingerprint: fp("7"),
      };
    },
    startChild: async (_inputs, options = {}) => {
      const segmentId = launching;
      await pass("compile", segmentId);
      const queueAuthority = await options.prepareManaged!(preflight);
      queueAuthority.bindCanvasIdentity?.({
        workflowAuthority,
        ownedReference: {
          nodeIds: ["1"],
          linkIds: [],
          anchorNodeId: "1",
          authoredWidgetNodeIds: [],
        },
      });
      queued.push(segmentId);
      queueAuthority.onQueueSubmitted();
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
      await queueAuthority.onQueueAccepted(started);
      return started;
    },
  });

  const finish = (segmentId: string) =>
    runner.recordTerminal({
      promptId: `prompt.${segmentId}`,
      kind: "success",
    });
  const prepares = () =>
    actions.filter((action) => action === "prepare_sequence_child").length;

  return { runner, host, actions, queued, park, finish, prepares };
}

describe("leaving while the next child is launching", () => {
  it("sends no prepare when the leave comes before it, so the slot stays eligible", async () => {
    const run = harness();
    await run.runner.start(intent);
    const window = run.park("reuse", "segment.2");
    const terminal = run.finish("segment.1");
    await window.entered;

    const leaving = run.runner.detach();
    window.release();
    await Promise.all([terminal, leaving]);

    expect(run.prepares()).toBe(1);
    expect(run.queued).toEqual(["segment.1"]);
    expect(run.actions).not.toContain("fail_prepared_child");
  });

  it.each(["prepare", "resolve", "compile"] as const)(
    "queues the child whose %s is in flight once, and no successor",
    async (phase) => {
      const run = harness();
      await run.runner.start(intent);
      const window = run.park(phase, "segment.2");
      const terminal = run.finish("segment.1");
      await window.entered;

      const leaving = run.runner.detach();
      window.release();
      await Promise.all([terminal, leaving]);
      await run.finish("segment.2");

      expect(run.queued).toEqual(["segment.1", "segment.2"]);
      expect(run.prepares()).toBe(2);
      expect(run.actions).not.toContain("fail_prepared_child");
      expect(run.runner.snapshot()).toMatchObject({ attached: false });
    },
  );

  it.each([
    ["cancel", "prepare"],
    ["cancel", "resolve"],
    ["cancel", "compile"],
    ["dispose", "prepare"],
    ["dispose", "resolve"],
    ["dispose", "compile"],
  ] as const)("queues nothing on %s during %s", async (stop, phase) => {
    const run = harness();
    await run.runner.start(intent);
    const window = run.park(phase, "segment.2");
    const terminal = expect(run.finish("segment.1")).rejects.toThrow();
    await window.entered;

    let stopping: Promise<void>;
    if (stop === "cancel") stopping = run.runner.cancel();
    else {
      run.runner.revoke();
      stopping = run.runner.detach();
    }
    window.release();
    await Promise.all([terminal, stopping]);

    expect(run.queued).toEqual(["segment.1"]);
  });
});

describe("another workflow is open when a segment finishes", () => {
  it("holds locally, stays held on a foreign Resume, and runs every segment once after it", async () => {
    const run = harness();
    await run.runner.start(intent);
    const bound = run.host.activeWorkflow;
    run.host.activeWorkflow = {};
    const before = run.actions.length;
    await run.finish("segment.1");

    expect(run.runner.snapshot()).toMatchObject({
      attached: true,
      parentState: "active",
      holdReason: "workflow_not_current",
    });
    // The finished child's own settlement, and nothing about the next one.
    expect(run.actions.slice(before)).toEqual([
      "record_artifact",
      "record_terminal",
    ]);
    await run.runner.releaseHold();
    expect(run.prepares()).toBe(1);
    expect(run.queued).toEqual(["segment.1"]);

    run.host.activeWorkflow = bound;
    await run.runner.releaseHold();
    expect(run.runner.snapshot()).toMatchObject({ holdReason: null });
    await run.finish("segment.2");
    await run.finish("segment.3");

    expect(run.queued).toEqual(segments);
    expect(run.actions).not.toContain("detach_client");
    expect(run.actions).not.toContain("resume_sequence");
    expect(run.actions).not.toContain("retry_slot");
    expect(run.runner.snapshot()).toMatchObject({ parentState: "succeeded" });
  });

  it("does nothing on Resume when there is no hold", async () => {
    const run = harness();
    await run.runner.start(intent);
    const before = run.actions.length;
    await run.runner.releaseHold();
    expect(run.actions).toHaveLength(before);
    expect(run.queued).toEqual(["segment.1"]);
  });

  it("drops the hold when the view is left, so a later Resume launches nothing", async () => {
    const run = harness();
    await run.runner.start(intent);
    run.host.activeWorkflow = {};
    await run.finish("segment.1");

    await run.runner.detach();
    await run.runner.releaseHold();

    expect(run.runner.snapshot()).toMatchObject({
      attached: false,
      holdReason: null,
    });
    expect(run.prepares()).toBe(1);
  });
});
