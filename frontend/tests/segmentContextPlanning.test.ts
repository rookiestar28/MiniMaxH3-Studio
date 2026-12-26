// Each segment of a longer video runs its own workflow, and its Context replaces the visible one.
// The Contexts here arrive the way they do on the page, through the product's extension registration,
// around runs the real serial session starts with only the host at its edge faked. The planning
// actions of the editor session then use what is visible.
import { describe, expect, it, vi } from "vitest";

import type {
  AppModeStartResult,
  ManagedAppModePreflight,
} from "../src/host/appMode";
import type {
  ManagedSequenceMutationResult,
  ManagedSerialAppModeStart,
  ManagedSerialSequenceStartIntent,
} from "../src/host/managedSequence";
import { createLocaleStore } from "../src/i18n/localeStore";
import { createExtensionRegistration } from "../src/lifecycle/extensionRegistration";
import { createManagedSerialSession } from "../src/lifecycle/managedSerialSession";
import { keepStartCanvas } from "../src/lifecycle/nleUserCanvas";
import { createNleWorkspaceSession } from "../src/lifecycle/nleWorkspaceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import {
  frameTemplate,
  setWidget,
  SUBGRAPH_ID,
} from "./support/canvasTemplateFixture";
import {
  fp,
  CONTEXT_HANDLE,
  planningProjection,
  productionProjection,
} from "./support/nleSequenceFixture";

type Json = Record<string, unknown>;

const SEGMENT_PROMPT = "prompt.segment.1";

/** The graph a segment is queued from: the official frame template, saving where segments save. */
function segmentGraph(): Json {
  const graph = frameTemplate();
  setWidget(
    graph,
    "SaveVideo",
    0,
    `video/h3-context/managed.${"a".repeat(32)}/segment`,
  );
  // Another value the host rewrites at a queue, beside the seed.
  (graph.nodes as Json[]).push({
    id: 200,
    type: "PrimitiveInt",
    mode: 0,
    widgets_values: [5, "randomize"],
    inputs: [],
    outputs: [],
  });
  return graph;
}

/** The segment graph after a change, made by the host's queue or by the user. */
function changed(type: string, index: number, value: unknown): Json {
  const graph = segmentGraph();
  setWidget(graph, type, index, value);
  return graph;
}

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

const EMPTY_PROJECT = () => ({
  ...productionProjection(),
  workspaceHandle: `pw_${"n".repeat(32)}`,
  workspaceId: "workspace.new",
  workspaceFingerprint: fp("e"),
  segments: [],
});

function page() {
  const session = createShellSession();
  session.container = document.createElement("div");
  session.productionState = {
    status: "ready",
    projection: productionProjection(),
  };
  const tab = {};
  // The user's own workflow, until a film writes over it.
  let canvas: Json = frameTemplate();
  // What a reload keeps of a run: nothing until a row puts it there.
  let pointer: Json | undefined;
  const planningSend = vi.fn(
    async (
      _requestId: string,
      _action: string,
      _payload: Record<string, unknown>,
    ) => planningProjection(),
  );
  const startNewProductionProject = vi.fn();
  const runProductionIntent = vi.fn(async (request: { action: string }) => {
    if (request.action === "create_workspace_from_context")
      session.productionState = {
        status: "ready",
        projection: EMPTY_PROJECT(),
      };
  });

  let revision = -1;
  const result = (
    state: ManagedSequenceMutationResult["state"],
    extra: Partial<ManagedSequenceMutationResult> = {},
  ): ManagedSequenceMutationResult =>
    Object.freeze({
      schema: "h3.context.managed_sequence_result.v1",
      parentSequenceId: "managed.sequence.1",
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
  const managedSequenceClient = {
    // The parent a reloaded page reads: its one segment is still running.
    read: vi.fn(async () => ({
      status: 200,
      projection: {
        parentSequenceId: "managed.sequence.1",
        authorizationFingerprint: fp("1"),
        state: "active",
        revision: 4,
        activeSegmentId: "segment.1",
        slots: [
          {
            segmentId: "segment.1",
            state: "active",
            terminalFingerprint: null,
            queuePromptId: SEGMENT_PROMPT,
            childRunHandle: `mc_${"1".repeat(40)}`,
            childStateFingerprint: fp("4"),
            attemptEpoch: 1,
            artifactReceiptFingerprint: null,
          },
        ],
      },
    })),
    send: vi.fn(
      async (
        _requestId: string,
        action: string,
        payload: Record<string, unknown>,
      ) => {
        if (action === "authorize_sequence") return result("authorized");
        if (action === "cancel_sequence") return result("cancelled");
        if (action === "record_terminal") return result("succeeded");
        if (action === "prepare_sequence_child") {
          const next = result("active", {
            contextWorkspaceHandle: `ws_${"c".repeat(40)}`,
          });
          return Object.freeze({
            ...next,
            execution: Object.freeze({
              parentSequenceId: "managed.sequence.1",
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
  const sequenceCoordinator = {
    send: vi.fn(
      async (
        _requestId: string,
        action: string,
        payload: Record<string, unknown>,
      ) => ({
        schema: "h3.context.generation_coordinator.response.v1",
        runHandle: payload.run_handle as string,
        disposition: action === "release_sequence" ? "released" : "submitted",
        artifactAuthority: null,
        terminalFingerprint: action === "record_terminal" ? fp("b") : null,
        sequence: { state_fingerprint: fp("c") },
        production: {},
      }),
    ),
  };

  const quiet = Object.fromEntries(
    [
      "clearDeferredAppModeProjections",
      "clearDeferredAppModeTerminals",
      "clearDeferredManagedArtifacts",
      "consumeManagedProjection",
      "currentGraphProjectionIdentity",
      "detachManagedSerialSequence",
      "ensureBuildProvenance",
      "ensureProductionWorkspace",
      "ensureProviderProjection",
      "isCurrentAppModeRun",
      "isModelFreeProjectionGraph",
      "mediaRuntimeLeaveContext",
      "nleSyncOwnerRenewal",
      "projectRecoveryLeave",
      "recordProjectionTrace",
      "releaseProviderSession",
      "rememberAcceptedProjectionPromptId",
      "renderCurrent",
      "resumeProductionSession",
      "selectPage",
      "sendAppModeLifecycle",
    ].map((name) => [name, vi.fn()]),
  );
  let onProjection: ((...values: unknown[]) => void) | undefined;
  const actions = {
    ...quiet,
    currentProductionProjection: () =>
      session.productionState.status === "ready"
        ? session.productionState.projection
        : undefined,
    runProductionIntent,
    startNewProductionProject,
  };
  const runtime = {
    session,
    deps: {
      app: {
        graph: { serialize: () => canvas },
        extensionManager: { workflow: { activeWorkflow: tab } },
      },
      appModeLifecycle: { synchronizeRunSequence: vi.fn() },
      entrySetup: {
        setup(install: () => void) {
          install();
          return true;
        },
      },
      host: {
        register: (registration: {
          onProjection: (...values: unknown[]) => void;
        }) => {
          onProjection = registration.onProjection;
        },
      },
      localeStore: createLocaleStore(),
      pageRegistry: { subscribe: () => vi.fn(), register: vi.fn() },
      productionPlanningClient: { send: planningSend },
      productionProposalDispatcher: {
        clearCurrentSource: vi.fn(),
        observe: vi.fn(),
      },
      managedSequenceClient,
      sequenceCoordinator,
      managedSequenceReattachStore: {
        read: vi.fn(() => pointer),
        replace: vi.fn(() => true),
        clear: vi.fn(),
      },
      comfyPromptHistoryClient: {
        read: vi.fn(async () => ({
          promptId: SEGMENT_PROMPT,
          disposition: "not_yet_observed",
        })),
      },
      productionActions: { readAccumulated: vi.fn() },
    },
    actions,
  } as unknown as ShellRuntime;

  const startChild: ManagedSerialAppModeStart = async (
    _inputs,
    options = {},
  ) => {
    // The App Mode write: the segment's graph replaces the tab.
    canvas = segmentGraph();
    const authority = await options.prepareManaged!(preflight);
    authority.bindCanvasIdentity?.({
      workflowAuthority: tab,
      ownedReference: {
        nodeIds: ["1"],
        linkIds: [],
        anchorNodeId: "1",
        authoredWidgetNodeIds: [],
      },
    });
    options.onQueueSeamObserved?.({
      registrationCount: 1,
    } as unknown as Parameters<
      NonNullable<typeof options.onQueueSeamObserved>
    >[0]);
    authority.onQueueSubmitted();
    const started: AppModeStartResult = {
      queueResult: {
        prompt_id: SEGMENT_PROMPT,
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
      queuePromptId: SEGMENT_PROMPT,
      route: "existing",
    };
    await authority.onQueueAccepted(started);
    return started;
  };
  const serial = createManagedSerialSession(runtime, startChild);
  Object.assign(actions, {
    managedSerialSequenceSnapshot: serial.managedSerialSequenceSnapshot,
    observeManagedSerialRunning: serial.observeManagedSerialRunning,
  });
  createExtensionRegistration(runtime).setup();
  const nle = createNleWorkspaceSession(runtime);

  /** One longer video started from the user's workflow, as the editor starts it. */
  const film = async () => {
    const onChildQueued = await keepStartCanvas(runtime, tab, false);
    await serial.startManagedSerialSequence(intent, {
      resolveChild: async () => ({
        inputs: {
          task_mode: "t2va",
          user_intent: "synthetic",
          duration_milliseconds: 8_000,
          frame_count: 192,
        },
        workflowAuthority: tab,
        activeWorkflowFingerprint: fp("8"),
        generationAcceleration: {
          image_to_video: { mode: "lightning" as const, steps: 6 },
        },
        previousOwnedProjectionFingerprint: fp("7"),
      }),
      generatedOn: tab,
      onChildQueued,
    });
  };
  const end = async (ending: "finished" | "cancelled") => {
    if (ending === "cancelled") return serial.cancelManagedSerialSequence();
    serial.observeManagedSerialTerminal({
      promptId: SEGMENT_PROMPT,
      kind: "success",
    });
    await serial.settleManagedSerialSequence();
  };
  const reconnect = async () => {
    pointer = {
      parentSequenceId: "managed.sequence.1",
      readAuthorityFingerprint: fp("2"),
      expiresAtEpochMs: 87_400_000,
    };
    await serial.reattachManagedSerialSequence({ resolveChild: vi.fn() });
  };
  /** A Context arrives from an executed workflow: the user's own, or one holding a segment. */
  const arrive = (who: "own" | "segment", promptId: string, shown?: Json) => {
    if (shown !== undefined) canvas = shown;
    const correlation = { prompt_id: promptId, execution_node_id: "1" };
    onProjection!(
      { correlation, prompt_fingerprint: fp("a") },
      {
        workspace_id: who === "own" ? CONTEXT_HANDLE : `ws_${"s".repeat(32)}`,
        report_revision: 0,
        report_fingerprint: who === "own" ? fp("a") : fp("5"),
        task_mode: "t2va",
        correlation,
      },
      { source: "graph", inspection: { status: "ready" } },
    );
  };
  return {
    arrive,
    end,
    film,
    nle,
    planningSend,
    reconnect,
    runProductionIntent,
    serial,
    session,
    startNewProductionProject,
  };
}

const prepared = (ctx: ReturnType<typeof page>) =>
  ctx.planningSend.mock.calls.filter((call) => call[1] === "prepare_context");

const refusedByTheImportedPlan = () =>
  Object.assign(new Error("x"), {
    status: 409,
    code: "planning_source_mismatch",
  });

/** Prepare is pressed: nothing is sent, and the page says why. */
async function expectRefused(ctx: ReturnType<typeof page>) {
  await ctx.nle.nlePrepareContext();
  expect(ctx.planningSend).not.toHaveBeenCalled();
  expect(ctx.session.nleWorkspace.planning).toMatchObject({
    status: "error",
    error: "planning_context_from_run",
  });
}

describe("planning after a longer video has run", () => {
  it.each(["finished", "cancelled"] as const)(
    "plans nothing from a %s run's own segment",
    async (ending) => {
      const ctx = page();
      await ctx.film();
      await ctx.end(ending);
      expect(ctx.serial.managedSerialSequenceSnapshot().parentState).toBe(
        ending === "finished" ? "succeeded" : "cancelled",
      );
      // The canvas has changed since, so only the start's own record names this prompt.
      ctx.arrive(
        "segment",
        SEGMENT_PROMPT,
        changed("MiniMaxH3ImageToVideo", 0, "my own words"),
      );

      await expectRefused(ctx);
    },
  );

  it.each([
    ["after Reconnect", false],
    ["before Reconnect", true],
  ])(
    "plans nothing from the segment running at a reload, its Context %s",
    async (_name, early) => {
      const ctx = page();
      // A reloaded page: it started no film and keeps no canvas.
      if (early) ctx.arrive("segment", SEGMENT_PROMPT, segmentGraph());
      await ctx.reconnect();
      if (!early) ctx.arrive("segment", SEGMENT_PROMPT, segmentGraph());

      await expectRefused(ctx);
    },
  );

  it.each([
    ["unchanged", segmentGraph],
    ["with a randomized seed", () => changed(SUBGRAPH_ID, 3, 991)],
    ["with the next seed", () => changed(SUBGRAPH_ID, 3, 2)],
    ["with another rewritten value", () => changed("PrimitiveInt", 0, 6)],
  ])(
    "plans nothing from a run of the canvas the film left, %s",
    async (_name, shown) => {
      const ctx = page();
      await ctx.film();
      await ctx.end("finished");
      ctx.arrive("segment", "prompt.rerun", shown());

      await expectRefused(ctx);
    },
  );

  it.each([
    [
      "its prompt changed",
      () => changed("MiniMaxH3ImageToVideo", 0, "my own words"),
    ],
    ["its length changed", () => changed("MiniMaxH3ImageToVideo", 3, 248)],
    ["the user's own workflow in its place", frameTemplate],
  ])("takes a Context run with %s", async (_name, shown) => {
    const ctx = page();
    await ctx.film();
    await ctx.end("finished");
    ctx.arrive("own", "prompt.again", shown());

    await ctx.nle.nlePrepareContext();

    expect(prepared(ctx)).toHaveLength(1);
  });

  it("makes no project from a segment's Context, and works from the user's own", async () => {
    const ctx = page();
    ctx.arrive("own", "prompt.own");
    ctx.planningSend.mockImplementationOnce(async () => {
      throw refusedByTheImportedPlan();
    });
    await ctx.nle.nlePrepareContext();
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_requires_empty_project",
    );
    // A film runs; its last segment's Context is the visible one.
    await ctx.film();
    ctx.arrive("segment", SEGMENT_PROMPT);
    await ctx.end("finished");

    await ctx.nle.nleCreatePlannedProject();

    expect(ctx.startNewProductionProject).not.toHaveBeenCalled();
    expect(ctx.runProductionIntent).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_context_from_run",
    );

    // The user opens their own workflow again and runs its Context.
    ctx.arrive("own", "prompt.own.again", frameTemplate());
    ctx.planningSend.mockImplementationOnce(async () => {
      throw refusedByTheImportedPlan();
    });
    await ctx.nle.nlePrepareContext();
    await ctx.nle.nleCreatePlannedProject();
    expect(ctx.startNewProductionProject).toHaveBeenCalledOnce();
    await ctx.nle.nlePrepareContext();

    expect(prepared(ctx).at(-1)?.[2]).toMatchObject({
      workspace_handle: EMPTY_PROJECT().workspaceHandle,
      context_workspace_handle: CONTEXT_HANDLE,
      expected_report_fingerprint: fp("a"),
    });
  });

  it("refuses a segment's Context in a fresh project as well", async () => {
    const ctx = page();
    await ctx.film();
    ctx.arrive("segment", SEGMENT_PROMPT);
    ctx.session.productionState = {
      status: "ready",
      projection: EMPTY_PROJECT(),
    };

    await expectRefused(ctx);
  });
});
