// A sequence writes only into the workflow where Generate was pressed. The first segment used to
// take whichever tab was active when its child resolved, so a tab switched right after Generate
// received the segment's template in place of its own graph. These cases drive the real session
// (the capture handed over at the press, the hold, the refusal after resolve) with fake clients
// and a movable active tab.

import { describe, expect, it, vi } from "vitest";

import type {
  AppModeStartResult,
  ManagedAppModePreflight,
} from "../src/host/appMode";
import {
  ManagedSequenceClientError,
  type ManagedSequenceMutationResult,
  type ManagedSerialAppModeStart,
  type ManagedSerialSequenceStartIntent,
} from "../src/host/managedSequence";
import type { SequenceCoordinatorResult } from "../src/host/sequenceCoordinator";
import {
  createManagedSerialSession,
  type ManagedSerialSequenceBindings,
} from "../src/lifecycle/managedSerialSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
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
  segmentIds: ["segment.1"],
};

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

type Host = { active: object | undefined };

type Hooks = Partial<{
  /** Runs while the Start round trip is in flight. */
  duringStart: () => void;
  /** Runs while the prepare round trip is in flight. */
  duringPrepare: () => void;
  /** The first authorize request is refused instead of answering a parent. */
  refuseFirstAuthorize: boolean;
}>;

function harness(host: Host, hooks: Hooks = {}) {
  const actions: string[] = [];
  // The tab shown when each child's App Mode write started.
  const written: Array<object | undefined> = [];
  let revision = -1;
  let refuse = hooks.refuseFirstAuthorize === true;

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
        if (action === "authorize_sequence") {
          if (refuse) {
            refuse = false;
            throw new ManagedSequenceClientError(
              "managed_sequence_rejected",
              409,
            );
          }
          return result("authorized");
        }
        if (action === "start_sequence") {
          hooks.duringStart?.();
          return result("active");
        }
        if (action === "fail_prepared_child") return result("paused_failure");
        if (action === "prepare_sequence_child") {
          hooks.duringPrepare?.();
          const next = result("active", {
            contextWorkspaceHandle: `ws_${"c".repeat(40)}`,
          });
          return Object.freeze({
            ...next,
            execution: Object.freeze({
              parentSequenceId,
              parentAuthorizationFingerprint: fp("1"),
              segmentId: payload.segment_id as string,
              slotRevision: next.revision,
              attemptEpoch: 1,
              materializationReceiptFingerprint: fp("3"),
              predecessorTerminalFingerprint:
                payload.predecessor_terminal_fingerprint as string | null,
              requestId: "prepare.segment.1",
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
          artifactAuthority: null,
          terminalFingerprint: null,
          sequence: { state_fingerprint: fp("c") },
          production: {},
        }) as unknown as SequenceCoordinatorResult,
    ),
  };

  const startChild: ManagedSerialAppModeStart = async (
    _inputs,
    options = {},
  ) => {
    written.push(host.active);
    const queueAuthority = await options.prepareManaged!(preflight);
    queueAuthority.bindCanvasIdentity?.({
      workflowAuthority: host.active!,
      ownedReference: {
        nodeIds: ["1"],
        linkIds: [],
        anchorNodeId: "1",
        authoredWidgetNodeIds: [],
      },
    });
    // The real controller observes its queue callable just before the host gets the prompt.
    options.onQueueSeamObserved?.({
      registrationCount: 1,
    } as unknown as Parameters<
      NonNullable<typeof options.onQueueSeamObserved>
    >[0]);
    queueAuthority.onQueueSubmitted();
    const started: AppModeStartResult = {
      queueResult: {
        prompt_id: "prompt.segment.1",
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
      queuePromptId: "prompt.segment.1",
      route: "existing",
    };
    await queueAuthority.onQueueAccepted(started);
    return started;
  };

  const runtime = {
    session: createShellSession(),
    deps: {
      app: {
        extensionManager: {
          workflow: {
            get activeWorkflow() {
              return host.active;
            },
          },
        },
      },
      managedSequenceClient: parentClient,
      sequenceCoordinator: coordinatorClient,
      managedSequenceReattachStore: {
        read: vi.fn(() => undefined),
        replace: vi.fn(() => true),
        clear: vi.fn(),
      },
      comfyPromptHistoryClient: { read: vi.fn() },
    },
    actions: {},
  } as unknown as ShellRuntime;
  const serial = createManagedSerialSession(runtime, startChild);

  // What the NLE session hands over: the child resolver, and the tab shown at the press. The fake
  // resolver reads the active tab when it runs, as the real one does.
  const bindingsFor = (pressedOn?: object): ManagedSerialSequenceBindings => ({
    resolveChild: async () => ({
      inputs: {
        task_mode: "t2va",
        user_intent: "synthetic",
        duration_milliseconds: 8_000,
        frame_count: 192,
      },
      workflowAuthority: host.active!,
      activeWorkflowFingerprint: fp("8"),
      generationAcceleration: {
        image_to_video: { mode: "lightning" as const, steps: 6 },
      },
      previousOwnedProjectionFingerprint: fp("7"),
    }),
    ...(pressedOn === undefined ? {} : { generatedOn: pressedOn }),
  });
  const prepares = () =>
    actions.filter((action) => action === "prepare_sequence_child").length;

  return { serial, bindingsFor, actions, written, prepares };
}

describe("a sequence's first segment stays on the workflow where Generate was pressed", () => {
  it("holds the first child when the tab changes after Start, and prepares and binds it on the original tab after Resume", async () => {
    const tabA = {};
    const tabB = {};
    const host: Host = { active: tabA };
    const run = harness(host, {
      // The user switches while the Start round trip is in flight.
      duringStart: () => {
        host.active = tabB;
      },
    });

    await run.serial.startManagedSerialSequence(intent, run.bindingsFor(tabA));

    // No prepare is sent and nothing is written; the pane can say it waits for its workflow.
    expect(run.prepares()).toBe(0);
    expect(run.written).toEqual([]);
    expect(run.serial.managedSerialSequenceSnapshot()).toMatchObject({
      parentState: "active",
      attached: true,
      holdReason: "workflow_not_current",
    });
    // The label stays a bound child's: the backend has recorded no fingerprint for it yet.
    expect(run.serial.managedSerialCanvasLabel()).toBeNull();

    host.active = tabA;
    await run.serial.resumeManagedSerialSequence();

    expect(run.prepares()).toBe(1);
    expect(run.written).toEqual([tabA]);
    expect(run.actions).toContain("bind_prepared_child");
    expect(run.serial.managedSerialSequenceSnapshot().holdReason).toBeNull();
    expect(run.serial.managedSerialCanvasLabel()).toEqual({
      workflowAuthority: tabA,
      activeWorkflowFingerprint: fp("8"),
    });
  });

  it("stays held while another tab is shown, and does not prepare on a Resume given there", async () => {
    const tabA = {};
    const tabB = {};
    const host: Host = { active: tabA };
    const run = harness(host, {
      duringStart: () => {
        host.active = tabB;
      },
    });
    await run.serial.startManagedSerialSequence(intent, run.bindingsFor(tabA));

    await run.serial.resumeManagedSerialSequence();

    expect(run.prepares()).toBe(0);
    expect(run.serial.managedSerialSequenceSnapshot().holdReason).toBe(
      "workflow_not_current",
    );
  });

  it("refuses a child whose tab changed during the prepare round trips, before any graph is written", async () => {
    const tabA = {};
    const tabB = {};
    const host: Host = { active: tabA };
    const run = harness(host, {
      // The gate has already passed on tab A; the resolver then reads tab B.
      duringPrepare: () => {
        host.active = tabB;
      },
    });

    await expect(
      run.serial.startManagedSerialSequence(intent, run.bindingsFor(tabA)),
    ).rejects.toMatchObject({ code: "workflow_identity_changed" });

    expect(run.written).toEqual([]);
    expect(run.actions).not.toContain("bind_prepared_child");
    expect(run.actions).toContain("fail_prepared_child");
    expect(run.serial.managedSerialCanvasLabel()).toBeNull();
    expect(run.serial.managedSerialSequenceSnapshot().failure).toBe(
      "workflow_identity_changed",
    );
  });

  it("runs as before when the same tab is shown throughout", async () => {
    const tabA = {};
    const host: Host = { active: tabA };
    const run = harness(host);

    await run.serial.startManagedSerialSequence(intent, run.bindingsFor(tabA));

    expect(run.prepares()).toBe(1);
    expect(run.written).toEqual([tabA]);
    expect(run.serial.managedSerialSequenceSnapshot().holdReason).toBeNull();
    expect(run.serial.managedSerialCanvasLabel()).toEqual({
      workflowAuthority: tabA,
      activeWorkflowFingerprint: fp("8"),
    });
    // Resume and retry stay fenced by the bound child's label: no identity, no resume.
    await expect(
      run.serial.resumeManagedSerialSequence(),
    ).rejects.toMatchObject({ code: "sequence_unavailable" });
  });

  it("captures nothing when no tab was open at the press", async () => {
    const tabB = {};
    const host: Host = { active: undefined };
    const run = harness(host, {
      duringStart: () => {
        host.active = tabB;
      },
    });

    await run.serial.startManagedSerialSequence(intent, run.bindingsFor());

    expect(run.prepares()).toBe(1);
    expect(run.written).toEqual([tabB]);
    expect(run.serial.managedSerialSequenceSnapshot().holdReason).toBeNull();
  });

  it("takes each press's own tab: a later Start on another tab is not held by the earlier capture", async () => {
    const tabA = {};
    const tabB = {};
    const host: Host = { active: tabA };
    const run = harness(host, { refuseFirstAuthorize: true });
    await expect(
      run.serial.startManagedSerialSequence(intent, run.bindingsFor(tabA)),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });

    // The user moves on and presses Generate on tab B; the refused Start left no parent.
    host.active = tabB;
    await run.serial.startManagedSerialSequence(intent, run.bindingsFor(tabB));

    expect(run.prepares()).toBe(1);
    expect(run.written).toEqual([tabB]);
    expect(run.serial.managedSerialSequenceSnapshot().holdReason).toBeNull();
  });

  // what a Start needs to know to put the user's workflow back the next time.
  it("tells the Start as a child's prompt is about to be queued", async () => {
    const tabA = {};
    const run = harness({ active: tabA });
    const onChildQueued = vi.fn();

    await run.serial.startManagedSerialSequence(intent, {
      ...run.bindingsFor(tabA),
      onChildQueued,
    });

    expect(run.written).toEqual([tabA]);
    expect(onChildQueued).toHaveBeenCalledOnce();
  });
});
