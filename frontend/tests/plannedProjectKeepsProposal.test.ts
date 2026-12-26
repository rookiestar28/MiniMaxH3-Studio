// What "Create planned project" does to a plan that the import refused because the Production
// project already holds segments: the plan is made again, in the new empty project, from the same
// inputs, so the user lands on a ready proposal and approves it once.
//
// The harness below (`Snapshot`, `subject`) is the one of nleWorkspaceSequence.test.ts, so that this
// file runs alone.
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_SEGMENT_JOINS } from "../src/contracts/productionPlanningCodec";
import type { GenerationCanvas } from "../src/host/generationCanvas";
import { createNleWorkspaceSession } from "../src/lifecycle/nleWorkspaceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import type { StoryboardShotDraft } from "../src/state/nleWorkspaceState";
import {
  fp,
  CONTEXT_HANDLE,
  HANDLE,
  productionProjection,
  planningProjection,
  proposedProjection,
  plan,
  readyReadiness,
} from "./support/nleSequenceFixture";
import stillMembers from "../../tests/fixtures/reference_still_members_v1.json";

type Snapshot = {
  attached: boolean;
  parentSequenceId: string | null;
  parentState: string | null;
  parentRevision: number;
  activeSegmentId: string | null;
  activeQueuePromptId: string | null;
  failure: string | null;
  holdReason?: "workflow_not_current" | null;
};

function subject() {
  const session = createShellSession();
  session.container = document.createElement("div");
  session.productionState = {
    status: "ready",
    projection: productionProjection(),
  };
  session.workspaceState = {
    status: "ready",
    projection: {
      workspace_id: CONTEXT_HANDLE,
      report_revision: 0,
      report_fingerprint: fp("a"),
      // A text request, the plain case: the reference route is decided from this mode.
      task_mode: "t2va",
    },
  } as unknown as typeof session.workspaceState;
  const snapshot: Snapshot = {
    attached: false,
    parentSequenceId: null,
    parentState: null,
    parentRevision: 0,
    activeSegmentId: null,
    activeQueuePromptId: null,
    failure: null,
  };
  let pointer:
    { parentSequenceId: string; readAuthorityFingerprint: string } | undefined;
  const planningSend = vi.fn(async () => planningProjection());
  const readinessSend = vi.fn(async () => readyReadiness());
  const sequenceRead = vi.fn(async () => ({
    status: 304 as const,
    etag: '"e1"',
    projection: null,
  }));
  const runProductionIntent = vi.fn(
    async (_intent: { action: string }) => undefined,
  );
  // What Start learns from the host for one task mode, by default a mode that can run fast.
  const fastGenerationFamily = vi.fn(
    async (
      _mode: string,
    ): Promise<{
      turbo: "present" | "absent" | "relocated" | undefined;
      hasSwitch: boolean;
    }> => ({ turbo: "present", hasSwitch: true }),
  );
  // What Start reads from the canvas, by default nothing the user set.
  const generationCanvas = vi.fn(
    async (
      _visible: unknown,
      _request: { taskMode: string; continuousJoins: boolean },
    ): Promise<GenerationCanvas> => ({ status: "ready", values: {} }),
  );
  const actions = {
    renderCurrent: vi.fn(),
    selectPage: vi.fn(),
    mediaRuntimeLeaveContext: vi.fn(),
    runProductionIntent,
    startNewProductionProject: vi.fn(),
    managedSerialSequenceSnapshot: vi.fn(() => ({ ...snapshot })),
    startManagedSerialSequence: vi.fn(async () => {
      Object.assign(snapshot, {
        attached: true,
        parentSequenceId: "parent.1",
        parentState: "running",
        activeSegmentId: "segment.one",
        activeQueuePromptId: "prompt.1",
      });
      pointer = {
        parentSequenceId: "parent.1",
        readAuthorityFingerprint: fp("f"),
      };
    }),
    detachManagedSerialSequence: vi.fn(async () => {
      Object.assign(snapshot, {
        attached: false,
        parentState: "paused_client_absent",
      });
    }),
    reattachManagedSerialSequence: vi.fn(async () => ({
      disposition: "resumable",
      parentState: "paused_client_absent",
    })),
    resumeManagedSerialSequence: vi.fn(async () => {
      Object.assign(snapshot, { attached: true, parentState: "running" });
    }),
    cancelManagedSerialSequence: vi.fn(async () => {
      Object.assign(snapshot, { attached: false, parentState: "cancelled" });
    }),
    retryManagedSerialSequence: vi.fn(async () => undefined),
    managedSerialCanvasLabel: vi.fn(
      (): {
        workflowAuthority: object;
        activeWorkflowFingerprint: string;
      } | null => null,
    ),
  };
  // The retained member attempts of a project; by default none.
  const readAccumulated = vi.fn(
    async (
      _requestId: string,
      _target: { workspaceHandle: string; workspaceId: string },
      _signal?: AbortSignal,
    ): Promise<unknown> => ({ attempts: [] }),
  );
  const runtime = {
    session,
    deps: {
      app: { graph: null },
      api: { fetchApi: vi.fn() },
      productionPlanningClient: { send: planningSend },
      managedQualificationClient: { send: readinessSend },
      managedSequenceReattachStore: { read: vi.fn(() => pointer) },
      managedSequenceClient: { read: sequenceRead },
      authoringOutputCapabilityClient: { read: vi.fn() },
      appModeController: { fastGenerationFamily, generationCanvas },
      productionActions: { readAccumulated },
    },
    actions,
  } as unknown as ShellRuntime;
  const nle = createNleWorkspaceSession(runtime);
  const expand = () => {
    session.nleWorkspace = Object.freeze({
      ...session.nleWorkspace,
      surface: Object.freeze({
        ...session.nleWorkspace.surface,
        status: "expanded" as const,
        generation: 1,
      }),
    });
  };
  return {
    nle,
    session,
    deps: runtime.deps as unknown as Record<string, unknown>,
    actions,
    planningSend,
    readinessSend,
    sequenceRead,
    runProductionIntent,
    readAccumulated,
    fastGenerationFamily,
    generationCanvas,
    snapshot,
    expand,
    setPointer: (value: typeof pointer) => {
      pointer = value;
    },
  };
}

const EMPTY_PROJECT = () => ({
  ...productionProjection(),
  workspaceHandle: `pw_${"n".repeat(32)}`,
  workspaceId: "workspace.new",
  workspaceFingerprint: fp("e"),
  segments: [],
});

type Call = {
  action: string;
  payload: Record<string, unknown>;
  /** What the planning state said when the request went out. */
  status: string;
  proposalShown: boolean;
};

const refusal = (status: number) => Object.assign(new Error("x"), { status });

/**
 * A planning client that answers from its inputs, the way the real one does: the content of a
 * proposal follows the admitted rows and the switched boundaries, while the ids of the prepared
 * context, the admission and the proposal are new on every prepare.
 */
function planningClient(
  ctx: ReturnType<typeof subject>,
  { refusedImports = 1 }: { refusedImports?: number } = {},
) {
  const calls: Call[] = [];
  let prepares = 0;
  let proposes = 0;
  let imports = 0;
  let admittedText = "canonical";
  let prepared: Record<string, unknown> = {};
  let failing: { action: string; error: unknown } | undefined;
  let hold: Promise<void> | undefined;
  ctx.planningSend.mockImplementation((async (
    _id: string,
    action: string,
    payload: Record<string, unknown>,
  ) => {
    const planning = ctx.session.nleWorkspace.planning;
    calls.push({
      action,
      payload,
      status: planning.status,
      proposalShown: planning.projection?.proposal != null,
    });
    if (failing?.action === action) throw failing.error;
    if (action === "prepare_context" && hold !== undefined) await hold;
    // The service binds each answer to the identity the request named.
    const bound = {
      workspace_handle: payload.workspace_handle,
      workspace_revision: payload.expected_workspace_revision,
      workspace_fingerprint: payload.expected_workspace_fingerprint,
      target_seconds: payload.target_seconds,
      policy: payload.policy,
    };
    switch (action) {
      case "prepare_context":
        prepares += 1;
        prepared = {
          ...bound,
          segment_joins: payload.segment_joins ?? DEFAULT_SEGMENT_JOINS,
          planning_context_id: `planning_${prepares}`,
        };
        return planningProjection(prepared);
      case "admit_storyboard":
        admittedText = (payload.typed_rows as { text: string }[])
          .map((row) => row.text)
          .join("|");
        if (admittedText === "") admittedText = "canonical";
        return planningProjection({
          ...prepared,
          admission_id: `admission_${prepares}`,
        });
      case "propose": {
        proposes += 1;
        const cuts = (payload.cut_boundaries_milliseconds ?? []) as number[];
        return planningProjection({
          ...prepared,
          admission_id: `admission_${prepares}`,
          proposal: {
            ...(proposedProjection().proposal as unknown as object),
            proposal_id: `proposal_${proposes}`,
            segments: [1, 2].map((ordinal) => ({
              segment_id: `segment_${proposes}_${ordinal}`,
              ordinal,
              task_mode: "t2va",
              duration_seconds: 10,
              join_policy:
                ordinal === 2 && !cuts.includes(10_000)
                  ? "continuation_v1"
                  : "cut",
              local_prompt: `${admittedText} ${ordinal}`,
            })),
          },
        });
      }
      case "import_plan":
        imports += 1;
        // The populated project refuses the first import, as the backend does with a 409.
        if (imports <= refusedImports) throw refusal(409);
        return plan();
      default:
        throw new Error(`unexpected planning action ${action}`);
    }
  }) as never);
  return {
    calls,
    failNext: (action: string, error: unknown) => {
      failing = { action, error };
    },
    holdPrepare: () => {
      let release = () => undefined as void;
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

/** Prepare, admit, propose and approve in a project that holds a generation: the server refuses. */
async function refusedByAPopulatedProject(
  ctx: ReturnType<typeof subject>,
  options: {
    rows?: readonly StoryboardShotDraft[];
    switchBoundary?: number;
  } = {},
) {
  await ctx.nle.nlePrepareContext();
  if (options.rows === undefined)
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
  else {
    ctx.nle.nleSetStoryboardRows(options.rows);
    await ctx.nle.nleAdmitStoryboard("user_reviewed_typed_rows");
  }
  await ctx.nle.nlePropose();
  if (options.switchBoundary !== undefined)
    await ctx.nle.nleSwitchJoinBoundary(options.switchBoundary);
  await ctx.nle.nleApproveAndImportPlan();
  expect(ctx.session.nleWorkspace.planning.error).toBe(
    "planning_requires_empty_project",
  );
}

/** The click on Create planned project, with the new empty project the host would answer with. */
async function createPlannedProject(ctx: ReturnType<typeof subject>) {
  ctx.runProductionIntent.mockImplementationOnce(async () => {
    ctx.session.productionState = {
      status: "ready",
      projection: EMPTY_PROJECT(),
    };
  });
  await ctx.nle.nleCreatePlannedProject();
}

const segmentContent = (
  projection: { proposal: { segments: readonly object[] } | null } | null,
) =>
  (projection?.proposal?.segments ?? []).map((segment) => {
    const { segment_id: _id, ...content } = segment as Record<string, unknown>;
    return content;
  });

describe("Create planned project where this project cannot go on", () => {
  it("offers it when Prepare names the imported plan, and sends no second Prepare", async () => {
    const ctx = subject();
    const client = planningClient(ctx);
    await ctx.nle.nlePrepareContext();
    client.failNext(
      "prepare_context",
      Object.assign(refusal(409), { code: "planning_source_mismatch" }),
    );
    const asked = client.calls.length;

    await ctx.nle.nlePrepareContext();

    expect(client.calls.slice(asked)).toHaveLength(1);
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_requires_empty_project",
    );
  });

  it("after a reload, offers it on Prepare and makes the project without a replay", async () => {
    const ctx = subject();
    const client = planningClient(ctx);
    // A reloaded page holds no plan; the project still holds the imported one.
    ctx.planningSend.mockImplementationOnce((async () => {
      throw Object.assign(refusal(409), { code: "planning_source_mismatch" });
    }) as never);
    await ctx.nle.nlePrepareContext();
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      status: "error",
      error: "planning_requires_empty_project",
      plan: null,
    });

    await createPlannedProject(ctx);

    expect(client.calls).toHaveLength(0);
    expect(ctx.session.nleWorkspace.planning.error).toBeNull();
    await ctx.nle.nlePrepareContext();
    expect(ctx.session.nleWorkspace.planning.status).toBe("prepared");
    expect(client.calls.at(-1)?.payload.workspace_handle).toBe(
      EMPTY_PROJECT().workspaceHandle,
    );
  });

  it("offers nothing beside a finished film, and makes no project from it", async () => {
    const ctx = subject();
    const client = planningClient(ctx, { refusedImports: 0 });
    await ctx.nle.nlePrepareContext();
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await ctx.nle.nlePropose();
    await ctx.nle.nleApproveAndImportPlan();
    ctx.session.productionState = {
      status: "ready",
      projection: { ...productionProjection(), runState: "succeeded" },
    };
    expect(ctx.nle.nlePlanAlreadyGenerated()).toBe(true);
    expect(ctx.nle.nleSequenceStartable()).toBe(false);
    const asked = client.calls.length;

    await ctx.nle.nleCreatePlannedProject();

    expect(ctx.actions.startNewProductionProject).not.toHaveBeenCalled();
    expect(client.calls).toHaveLength(asked);
  });
});

describe("Create planned project after the empty-project refusal", () => {
  it("plans the same inputs again in the new project, so one click imports it", async () => {
    const ctx = subject();
    const client = planningClient(ctx);
    await refusedByAPopulatedProject(ctx);
    const asked = client.calls.length;
    await createPlannedProject(ctx);
    const planning = ctx.session.nleWorkspace.planning;
    expect(planning.status).toBe("proposed");
    expect(planning.error).toBeNull();
    expect(planning.projection?.proposal).not.toBeNull();
    expect(planning.boundWorkspaceFingerprint).toBe(
      EMPTY_PROJECT().workspaceFingerprint,
    );
    expect(client.calls.slice(asked).map((call) => call.action)).toEqual([
      "prepare_context",
      "admit_storyboard",
      "propose",
    ]);
    await ctx.nle.nleApproveAndImportPlan();
    expect(ctx.session.nleWorkspace.planning.status).toBe("imported");
    const sent = client.calls.slice(asked);
    expect(sent.map((call) => call.action)).toEqual([
      "prepare_context",
      "admit_storyboard",
      "propose",
      "import_plan",
    ]);
    // The import carries the new project's identity, never the project that holds the generation.
    expect(sent.at(-1)?.payload.workspace_handle).toBe(
      EMPTY_PROJECT().workspaceHandle,
    );
  });

  it("sends what the first plan was made from, and shows no proposal until the replay settles", async () => {
    const ctx = subject();
    const client = planningClient(ctx);
    await refusedByAPopulatedProject(ctx, { switchBoundary: 10_000 });
    const first = client.calls.filter((call) => call.action !== "import_plan");
    expect(ctx.session.nleWorkspace.planning.cutBoundaries).toEqual([10_000]);
    const asked = client.calls.length;
    await createPlannedProject(ctx);
    const replay = client.calls.slice(asked);
    const identity = [
      "workspace_handle",
      "expected_workspace_revision",
      "expected_workspace_fingerprint",
    ];
    const without = (payload: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(payload).filter(([key]) => !identity.includes(key)),
      );
    // Prepare equals the first prepare except for the project it binds.
    expect(without(replay[0]!.payload)).toEqual(without(first[0]!.payload));
    expect(replay[0]!.payload.workspace_handle).toBe(
      EMPTY_PROJECT().workspaceHandle,
    );
    // Admit carries the admitted source kind (the generated storyboard here).
    expect(replay[1]!.payload).toMatchObject({
      source_kind: "canonical_optimized_prompt",
      typed_rows: [],
      user_reviewed: false,
    });
    // Propose carries the same switched boundaries.
    expect(replay[2]!.payload.cut_boundaries_milliseconds).toEqual([10_000]);
    expect(ctx.session.nleWorkspace.planning.cutBoundaries).toEqual([10_000]);
    // No proposal was on screen while the replay ran: it appears only when propose settled.
    expect(replay.map((call) => call.proposalShown)).toEqual([
      false,
      false,
      false,
    ]);
    expect(replay.map((call) => call.status)).toEqual([
      "preparing",
      "admitting",
      "proposing",
    ]);
  });

  it("replays the rows the server admitted, never rows edited since", async () => {
    const ctx = subject();
    const client = planningClient(ctx);
    const admitted: StoryboardShotDraft[] = [
      {
        shotId: "reviewed_1",
        ordinal: 1,
        startMilliseconds: 0,
        endMilliseconds: 10_000,
        text: "A blue sphere turns slowly.",
        hardBoundary: false,
      },
      {
        shotId: "reviewed_2",
        ordinal: 2,
        startMilliseconds: 10_000,
        endMilliseconds: 20_000,
        text: "The same sphere stops.",
        hardBoundary: false,
      },
    ];
    await refusedByAPopulatedProject(ctx, { rows: admitted });
    // The user edits the rows after the refusal; the proposal on screen was made from the others.
    ctx.nle.nleSetStoryboardRows([
      { ...admitted[0]!, text: "An edited first shot." },
      admitted[1]!,
    ]);
    const asked = client.calls.length;
    await createPlannedProject(ctx);
    const replayedAdmit = client.calls.slice(asked)[1]!;
    expect(replayedAdmit.action).toBe("admit_storyboard");
    expect(replayedAdmit.payload).toMatchObject({
      source_kind: "user_reviewed_typed_rows",
      user_reviewed: true,
    });
    expect(
      (replayedAdmit.payload.typed_rows as { text: string }[]).map(
        (row) => row.text,
      ),
    ).toEqual(["A blue sphere turns slowly.", "The same sphere stops."]);
    // The editor keeps the user's edit.
    expect(ctx.session.nleWorkspace.planning.storyboardRows[0]?.text).toBe(
      "An edited first shot.",
    );
  });

  it("gives the same segments, durations, joins and boundaries, with new ids", async () => {
    const ctx = subject();
    planningClient(ctx);
    await refusedByAPopulatedProject(ctx, { switchBoundary: 10_000 });
    const before = ctx.session.nleWorkspace.planning;
    await createPlannedProject(ctx);
    const after = ctx.session.nleWorkspace.planning;
    expect(segmentContent(after.projection)).toEqual(
      segmentContent(before.projection),
    );
    expect(segmentContent(after.projection)).toHaveLength(2);
    expect(after.cutBoundaries).toEqual(before.cutBoundaries);
    expect(after.projection?.proposal?.proposal_id).not.toBe(
      before.projection?.proposal?.proposal_id,
    );
    expect(after.projection?.planning_context_id).not.toBe(
      before.projection?.planning_context_id,
    );
    expect(
      after.projection?.proposal?.segments.map((segment) => segment.segment_id),
    ).not.toEqual(
      before.projection?.proposal?.segments.map(
        (segment) => segment.segment_id,
      ),
    );
    expect({
      targetSeconds: after.targetSeconds,
      policy: after.policy,
      script: after.script,
      storyboardRows: after.storyboardRows,
    }).toEqual({
      targetSeconds: before.targetSeconds,
      policy: before.policy,
      script: before.script,
      storyboardRows: before.storyboardRows,
    });
  });

  describe("when a step of the replay does not succeed", () => {
    it.each([
      [
        "prepare",
        "prepare_context",
        422,
        "planning_source_unsupported",
        ["prepare_context"],
      ],
      [
        "admit",
        "admit_storyboard",
        422,
        "planning_storyboard_unavailable",
        ["prepare_context", "admit_storyboard"],
      ],
      [
        "propose",
        "propose",
        500,
        "planning_refused_500",
        ["prepare_context", "admit_storyboard", "propose"],
      ],
    ])(
      "ends at the %s step's own error, keeps the inputs, and neither retries nor starts a second project",
      async (_name, action, status, code, expected) => {
        const ctx = subject();
        const client = planningClient(ctx);
        await refusedByAPopulatedProject(ctx);
        const inputs = ctx.session.nleWorkspace.planning;
        const asked = client.calls.length;
        client.failNext(action, refusal(status));
        await createPlannedProject(ctx);
        const planning = ctx.session.nleWorkspace.planning;
        expect(planning.status).toBe("error");
        expect(planning.error).toBe(code);
        expect(client.calls.slice(asked).map((call) => call.action)).toEqual(
          expected,
        );
        expect(planning.targetSeconds).toBe(inputs.targetSeconds);
        expect(planning.policy).toBe(inputs.policy);
        expect(planning.storyboardRows).toEqual(inputs.storyboardRows);
        expect(ctx.actions.startNewProductionProject).toHaveBeenCalledOnce();
        expect(
          ctx.runProductionIntent.mock.calls.filter(
            ([intent]) => intent.action === "create_workspace_from_context",
          ),
        ).toHaveLength(1);
      },
    );

    it("does not replay, and keeps the old notice, when no new project was made", async () => {
      const ctx = subject();
      const client = planningClient(ctx);
      await refusedByAPopulatedProject(ctx);
      const asked = client.calls.length;
      // The host answers with the same project: nothing was created.
      await ctx.nle.nleCreatePlannedProject();
      expect(client.calls.length).toBe(asked);
      expect(ctx.session.nleWorkspace.planning.error).toBe(
        "planning_requires_empty_project",
      );
      expect(
        ctx.session.nleWorkspace.planning.projection?.proposal,
      ).not.toBeNull();
    });

    it("stops at once when the view is destroyed between the click and the first answer", async () => {
      const ctx = subject();
      ctx.expand();
      const client = planningClient(ctx);
      await refusedByAPopulatedProject(ctx);
      const asked = client.calls.length;
      const release = client.holdPrepare();
      const created = createPlannedProject(ctx);
      // Wait until the replay's prepare is in flight, then destroy the view.
      await vi.waitFor(() => expect(client.calls.length).toBe(asked + 1));
      ctx.nle.nleDisposeOverlay();
      release();
      await created;
      expect(client.calls.slice(asked).map((call) => call.action)).toEqual([
        "prepare_context",
      ]);
    });
  });
});

const attempt = (overrides: Record<string, unknown> = {}) => ({
  candidateId: "candidate_1",
  attemptId: "attempt_1",
  memberSegmentId: "segment_1",
  status: "succeeded",
  recovery: null,
  committed: true,
  ...overrides,
});
const accumulated = (...attempts: object[]) => ({ attempts });
const unknownRead = (status: number, code: string) =>
  Object.assign(new Error("x"), { status, code });

describe("a plan whose reference picture is pending, in a project that holds a member", () => {
  const execution = (state: "pending" | "ready") => ({
    schema: "h3.context.sequence_execution_descriptor.v1",
    execution_mode: "ref2va",
    origin: "text_only",
    card: {
      state,
      recipe_key: fp("c"),
      receipt_fingerprint: state === "ready" ? fp("d") : null,
    },
  });
  const proposalOf = (state: "pending" | "ready", extra: object = {}) => ({
    ...(proposedProjection().proposal as unknown as object),
    execution: execution(state),
    ...extra,
  });
  const asked = {
    origin: "text_only" as const,
    asset_binding_fingerprint: fp("e"),
    steps: 6,
    fast_generation: true,
  };
  const assets = {
    unet: "u.safetensors",
    textEncoder: "t.safetensors",
    videoVae: "v.safetensors",
    lora: "l.safetensors",
  };

  /**
   * A text-only film that makes one reference picture before it imports. The server model: the
   * import of the first project is refused with a 409 when `populated`, and accepted otherwise;
   * the read of that project lists the attempts the test gives it.
   */
  function film(server: { populated: boolean; attempts?: object[] }) {
    const ctx = subject();
    ctx.expand();
    Object.assign(
      (ctx.session.workspaceState as { projection: object }).projection,
      { task_mode: "t2va" },
    );
    const calls: { action: string; payload: Record<string, unknown> }[] = [];
    let prepares = 0;
    ctx.planningSend.mockImplementation((async (
      _id: string,
      action: string,
      payload: Record<string, unknown>,
    ) => {
      calls.push({ action, payload });
      const answer = (revision: number, proposal: object | null) =>
        planningProjection({
          workspace_handle: payload.workspace_handle,
          workspace_revision: payload.expected_workspace_revision,
          workspace_fingerprint: payload.expected_workspace_fingerprint,
          planning_context_id: `planning_${prepares}`,
          planning_revision: revision,
          segment_joins: "continuous",
          admission_id:
            proposal === null && revision < 2 ? null : "admission_owned",
          proposal,
        });
      switch (action) {
        case "prepare_context":
          prepares += 1;
          return answer(1, null);
        case "admit_storyboard":
          return answer(2, null);
        case "propose":
          return answer(3, proposalOf("pending"));
        case "begin_reference_still":
          return answer(
            4,
            proposalOf("pending", { still_run: stillMembers.still_run }),
          );
        case "complete_reference_still":
          return answer(
            5,
            proposalOf("ready", { card_file: stillMembers.card_file }),
          );
        case "import_plan":
          if (server.populated && payload.workspace_handle === HANDLE)
            throw refusal(409);
          return plan();
        default:
          throw new Error(`unexpected planning action ${action}`);
      }
    }) as never);
    ctx.readAccumulated.mockImplementation(async (_id, target) => {
      if (target.workspaceHandle === HANDLE)
        return accumulated(...(server.attempts ?? [attempt()]));
      // A project that was never accumulated has no members, and its read says so with a 409.
      throw unknownRead(409, "accumulation_version_mismatch");
    });
    const queuePrompt = vi.fn(async () => ({
      prompt_id: "12345678-1234-4234-8234-123456789abc",
      number: 1,
      node_errors: {},
    }));
    Object.assign(ctx.deps.api as object, { queuePrompt });
    Object.assign(ctx.deps.appModeController as object, {
      referenceRoute: vi.fn(async () => ({
        route: "reference" as const,
        request: asked,
        assets,
      })),
    });
    ctx.deps.comfyPromptHistoryClient = {
      readSavedImage: vi.fn(async () => ({
        promptId: "12345678-1234-4234-8234-123456789abc",
        disposition: "succeeded",
        image: { filename: "still_00001_.png", subfolder: "x" },
      })),
    };
    return { ctx, calls, queuePrompt };
  }

  type Film = ReturnType<typeof film>;
  const actionsOf = (f: Film) => f.calls.map((call) => call.action);

  async function planAndApprove(f: Film) {
    await f.ctx.nle.nlePrepareContext();
    await f.ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await f.ctx.nle.nlePropose();
    await f.ctx.nle.nleApproveAndImportPlan();
  }

  it("makes no picture, asks no import, and offers the new project", async () => {
    const f = film({ populated: true });
    await planAndApprove(f);
    expect(f.queuePrompt).not.toHaveBeenCalled();
    expect(actionsOf(f)).toEqual([
      "prepare_context",
      "admit_storyboard",
      "propose",
    ]);
    expect(f.ctx.session.nleWorkspace.planning.status).toBe("error");
    expect(f.ctx.session.nleWorkspace.planning.error).toBe(
      "planning_requires_empty_project",
    );
    // The proposal stays on screen: it is what the new project replays.
    expect(
      f.ctx.session.nleWorkspace.planning.projection?.proposal,
    ).not.toBeNull();
    // The read named the project the plan would be imported into.
    expect(f.ctx.readAccumulated).toHaveBeenCalledOnce();
    expect(f.ctx.readAccumulated.mock.calls[0]?.[1]).toEqual({
      workspaceHandle: HANDLE,
      workspaceId: "workspace_actual",
    });
  });

  it("refuses again, with no picture, when it is approved again in the same project", async () => {
    const f = film({ populated: true });
    await planAndApprove(f);
    await f.ctx.nle.nleApproveAndImportPlan();
    expect(f.queuePrompt).not.toHaveBeenCalled();
    expect(f.ctx.readAccumulated).toHaveBeenCalledTimes(2);
    expect(f.ctx.session.nleWorkspace.planning.error).toBe(
      "planning_requires_empty_project",
    );
  });

  it("refuses when an open admission is listed ahead of a committed member", async () => {
    const f = film({
      populated: true,
      attempts: [
        attempt({
          attemptId: "attempt_2",
          candidateId: "candidate_2",
          status: "admitted",
          committed: false,
        }),
        attempt(),
      ],
    });
    await planAndApprove(f);
    expect(f.queuePrompt).not.toHaveBeenCalled();
    expect(f.ctx.session.nleWorkspace.planning.error).toBe(
      "planning_requires_empty_project",
    );
  });

  it("makes the one picture and plans into the new project, once, with the new project's identity", async () => {
    const f = film({ populated: true });
    await planAndApprove(f);
    expect(f.queuePrompt).not.toHaveBeenCalled();
    await createPlannedProject(f.ctx);
    expect(f.ctx.session.nleWorkspace.planning.status).toBe("proposed");
    await f.ctx.nle.nleApproveAndImportPlan();
    // One picture for the whole flow: the refusal made none and the new project made its own.
    expect(f.queuePrompt).toHaveBeenCalledTimes(1);
    expect(f.ctx.session.nleWorkspace.planning.status).toBe("imported");
    const newHandle = EMPTY_PROJECT().workspaceHandle;
    const imports = f.calls.filter((call) => call.action === "import_plan");
    expect(imports).toHaveLength(1);
    expect(imports[0]?.payload.workspace_handle).toBe(newHandle);
    // Every planning call after the new project carries its identity, never the old one.
    const afterCreate = f.calls.slice(3);
    expect(afterCreate.length).toBeGreaterThan(0);
    for (const call of afterCreate)
      expect(call.payload.workspace_handle).toBe(newHandle);
    expect(
      f.calls.some(
        (call) =>
          call.action === "import_plan" &&
          call.payload.workspace_handle === HANDLE,
      ),
    ).toBe(false);
  });

  describe("when the project holds no member, or the read does not say", () => {
    it.each([
      ["lists no attempt", async () => accumulated()],
      [
        "answers 409 for a project that was never accumulated",
        async () => {
          throw unknownRead(409, "accumulation_version_mismatch");
        },
      ],
      [
        "answers 404",
        async () => {
          throw unknownRead(404, "destination_not_found");
        },
      ],
      [
        "fails with a network error",
        async () => {
          throw new TypeError("network");
        },
      ],
      ["answers nothing readable", async () => null],
    ])(
      "a read that %s leaves the flow as it was: the server decides",
      async (_name, read) => {
        const f = film({ populated: true });
        f.ctx.readAccumulated.mockImplementation(read as never);
        await planAndApprove(f);
        // The server's refusal, after the one picture that it cost before.
        expect(f.queuePrompt).toHaveBeenCalledTimes(1);
        expect(f.ctx.session.nleWorkspace.planning.error).toBe(
          "planning_requires_empty_project",
        );
      },
    );

    it("plans again, without refusal, into a project that holds only an imported plan", async () => {
      // The server accepts a second plan there (it holds segments and no members).
      const f = film({ populated: false });
      f.ctx.readAccumulated.mockImplementation(async () => {
        throw unknownRead(409, "accumulation_version_mismatch");
      });
      await planAndApprove(f);
      expect(f.queuePrompt).toHaveBeenCalledTimes(1);
      expect(f.ctx.session.nleWorkspace.planning.status).toBe("imported");
      expect(f.ctx.session.nleWorkspace.planning.error).toBeNull();
      expect(
        actionsOf(f).filter((action) => action === "import_plan"),
      ).toHaveLength(1);
    });

    it("does not see a member hidden behind a newer failed attempt: a known limit, one picture", async () => {
      // The read lists the latest attempts, and a failed append is the newest one, so the older
      // committed member is not listed. The server still refuses, as it did before, after one picture.
      const f = film({
        populated: true,
        attempts: [attempt({ status: "failed", committed: false })],
      });
      await planAndApprove(f);
      expect(f.queuePrompt).toHaveBeenCalledTimes(1);
      expect(actionsOf(f).at(-1)).toBe("import_plan");
      expect(f.ctx.session.nleWorkspace.planning.error).toBe(
        "planning_requires_empty_project",
      );
      // The way out is the same: a new project, a replayed plan, one more picture, imported.
      await createPlannedProject(f.ctx);
      expect(f.ctx.session.nleWorkspace.planning.status).toBe("proposed");
      await f.ctx.nle.nleApproveAndImportPlan();
      expect(f.ctx.session.nleWorkspace.planning.status).toBe("imported");
      expect(f.queuePrompt).toHaveBeenCalledTimes(2);
    });
  });

  it("stops at once when the view is destroyed during the read", async () => {
    const f = film({ populated: true });
    await f.ctx.nle.nlePrepareContext();
    await f.ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await f.ctx.nle.nlePropose();
    let release = () => undefined as void;
    f.ctx.readAccumulated.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          release = () => reject(new DOMException("aborted", "AbortError"));
        }),
    );
    const approving = f.ctx.nle.nleApproveAndImportPlan();
    await vi.waitFor(() =>
      expect(f.ctx.readAccumulated).toHaveBeenCalledOnce(),
    );
    f.ctx.nle.nleDisposeOverlay();
    release();
    await approving;
    expect(f.queuePrompt).not.toHaveBeenCalled();
    expect(actionsOf(f)).not.toContain("begin_reference_still");
    expect(actionsOf(f)).not.toContain("import_plan");
  });
});
