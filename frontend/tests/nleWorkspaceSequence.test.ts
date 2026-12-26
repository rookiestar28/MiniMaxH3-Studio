//  planning → readiness → managed serial sequence inside the workspace session: every
// step is an explicit action bound to exact identities, a material edit invalidates admission
// and approval, readiness is requested explicitly, the start is refused without exact-plan
// qualification, B1 detach/reattach/resume map runner dispositions to typed UI states, and the
// bounded ETag poll stops with the overlay.

import { render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { observeOwnedGraph } from "../src/host/ownedGraphIdentity";
import { createProductionManagedChildResolver } from "../src/host/productionManagedChildResolver";
import type { GenerationCanvas } from "../src/host/generationCanvas";
import { existingManagedHostGraphFixture } from "./support/managedHostGraphFixture";
import { bindingFixture, spyActions } from "./support/nleWorkspaceBinding";
import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { initialNleReadinessState } from "../src/state/nleWorkspaceState";
import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import { H3_NODE_TYPES } from "../src/host/graphAdapter";
import {
  managedSequenceSlotStates,
  type ManagedSequenceState,
} from "../src/host/managedSequenceClient";
import { NLE_ENDED_SEQUENCE_READ_BOUND_MS } from "../src/lifecycle/nleSequenceFinalRows";
import {
  NLE_SEQUENCE_POLL_INTERVAL_MS,
  createNleWorkspaceSession,
} from "../src/lifecycle/nleWorkspaceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

import {
  fp,
  HANDLE,
  CONTEXT_HANDLE,
  productionProjection,
  planningProjection,
  proposedProjection,
  plan,
  readyReadiness,
} from "./support/nleSequenceFixture";
import stillMembers from "../../tests/fixtures/reference_still_members_v1.json";
import {
  imageReceipt,
  videoReceipt,
  visualParentGraphs,
  type ParentKind,
} from "./support/visualParentGraphFixture";
import { wholeShotTooLong } from "../src/state/storyboardScript";
import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import { reattachUi } from "../src/lifecycle/nleSequenceUi";
import {
  NLE_IN_FLIGHT_SLOT_STATES,
  projectionRowsAreFinal,
  sequenceRowsAreCurrent,
} from "../src/state/nleWorkspaceState";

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
  // what Start learns from the host for one task mode, by default a mode that can run fast.
  const fastGenerationFamily = vi.fn(
    async (
      _mode: string,
    ): Promise<{
      turbo: "present" | "absent" | "relocated" | undefined;
      hasSwitch: boolean;
    }> => ({ turbo: "present", hasSwitch: true }),
  );
  // what Start reads from the canvas, by default nothing the user set.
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
    fastGenerationFamily,
    generationCanvas,
    snapshot,
    expand,
    setPointer: (value: typeof pointer) => {
      pointer = value;
    },
  };
}

async function planThroughImport(
  ctx: ReturnType<typeof subject>,
  options: { holds?: string[] } = {},
) {
  const holds = options.holds ?? ["managed_execution_qualification_pending"];
  ctx.planningSend
    .mockResolvedValueOnce(planningProjection())
    .mockResolvedValueOnce(
      planningProjection({ admission_id: "admission_owned" }),
    )
    .mockResolvedValueOnce(proposedProjection())
    .mockResolvedValueOnce(
      plan({
        start_hold_codes: holds,
        startable: holds.length === 0,
      }) as unknown as ReturnType<typeof planningProjection>,
    );
  await ctx.nle.nlePrepareContext();
  await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
  await ctx.nle.nlePropose();
  await ctx.nle.nleApproveAndImportPlan();
}

/** Generate over a filled tab asks first; this answers yes, as the user would. */
async function generate(ctx: ReturnType<typeof subject>) {
  const started = ctx.nle.nleStartSequence();
  expect(ctx.session.nleWorkspace.sequence.replaceQuestion).toBe(true);
  ctx.nle.nleAnswerReplaceQuestion(true);
  await started;
}

//  A1: the factory runs for real; the spy only reads what the session handed it. The
// factory's route is required, so a session that stops handing it over fails the type check, and
// this test file fails when it hands over the wrong one.
vi.mock(
  "../src/host/productionManagedChildResolver",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../src/host/productionManagedChildResolver")
      >();
    return {
      ...actual,
      createProductionManagedChildResolver: vi.fn(
        actual.createProductionManagedChildResolver,
      ),
    };
  },
);
const routeHandedOver = () =>
  vi
    .mocked(createProductionManagedChildResolver)
    .mock.calls.map(([dependencies]) => dependencies.referenceRoute);

beforeEach(() => {
  vi.useFakeTimers();
});

describe("sequence diagnostics projection", () => {
  it.each(["304", "failed read"])(
    "refreshes diagnostics through %s without changing authority or UI",
    async (mode) => {
      const ctx = subject();
      const diagnostics = {
        parentState: "active",
        activeChildOrdinal: null,
        gate: {
          childOrdinal: 2,
          artifactRecorded: true,
          terminalKindKnown: true,
          terminalFingerprintPresent: true,
          released: true,
          parentTerminalRecorded: true,
        },
        successor: { ordinal: 3, prepared: false },
      };
      Object.assign(ctx.snapshot, {
        parentSequenceId: "parent.1",
        parentState: "active",
        diagnostics,
      });
      ctx.setPointer({
        parentSequenceId: "parent.1",
        readAuthorityFingerprint: fp("f"),
      });
      const previous = ctx.session.nleWorkspace.sequence;
      if (mode === "304")
        ctx.sequenceRead.mockResolvedValueOnce({
          status: 304,
          etag: "ignored",
          projection: null,
        } as never);
      else
        ctx.sequenceRead.mockRejectedValueOnce(
          new Error("synthetic read failure"),
        );
      await ctx.nle.nleRefreshSequenceProjection();
      const current = ctx.session.nleWorkspace.sequence;
      expect(current.diagnostics).toEqual(diagnostics);
      expect(current.projection).toBe(previous.projection);
      expect(current.etag).toBe(previous.etag);
      expect(current.ui).toBe(previous.ui);
      expect(current.failure).toBe(previous.failure);
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    },
  );
});

describe("sequence projection failure precedence", () => {
  function activeSequence() {
    const ctx = subject();
    Object.assign(ctx.snapshot, {
      attached: true,
      parentSequenceId: "parent.1",
      parentState: "active",
      activeSegmentId: "segment.one",
      activeQueuePromptId: "prompt.1",
    });
    ctx.setPointer({
      parentSequenceId: "parent.1",
      readAuthorityFingerprint: fp("f"),
    });
    ctx.session.nleWorkspace = Object.freeze({
      ...ctx.session.nleWorkspace,
      sequence: Object.freeze({
        ...ctx.session.nleWorkspace.sequence,
        ui: "detach_ready" as const,
      }),
    });
    return ctx;
  }

  // Same projection transport fixture as the owning ETag poll case; client decoding is separate.
  function readResult(state: ManagedSequenceState, etag = '"accepted"') {
    return {
      status: 200,
      etag,
      projection: {
        parentSequenceId: "parent.1",
        state,
        activeSegmentId: state === "active" ? "segment.one" : null,
        revision: 3,
      },
    };
  }

  async function acceptActive(ctx: ReturnType<typeof activeSequence>) {
    ctx.sequenceRead.mockResolvedValueOnce(readResult("active") as never);
    await ctx.nle.nleRefreshSequenceProjection();
    return ctx.session.nleWorkspace.sequence;
  }

  it.each([
    ["succeeded", "finished"],
    ["cancelled", "cancelled"],
    ["paused_failure", "failed"],
  ] as const)(
    "keeps explicit %s parent authority over a local failure",
    async (parentState, ui) => {
      const ctx = activeSequence();
      await acceptActive(ctx);
      ctx.snapshot.failure = "managed_sequence_rejected";
      ctx.sequenceRead.mockResolvedValueOnce(
        readResult(parentState, '"terminal"') as never,
      );
      await ctx.nle.nleRefreshSequenceProjection();
      expect(ctx.session.nleWorkspace.sequence.ui).toBe(ui);
      expect(ctx.session.nleWorkspace.sequence.projection?.state).toBe(
        parentState,
      );
      expect(ctx.session.nleWorkspace.sequence.failure).toBe(
        parentState === "paused_failure" ? "managed_sequence_rejected" : null,
      );
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    },
  );

  it("keeps a known local failure when a 200 parent projection is active", async () => {
    const ctx = activeSequence();
    ctx.snapshot.failure = "managed_sequence_rejected";
    await acceptActive(ctx);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("failed");
    expect(ctx.session.nleWorkspace.sequence.failure).toBe(
      "managed_sequence_rejected",
    );
    expect(ctx.session.nleWorkspace.sequence.projection?.state).toBe("active");
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
  });

  it.each(["304", "failed read"] as const)(
    "shows a known local failure through %s and retains the accepted projection and ETag",
    async (read) => {
      const ctx = activeSequence();
      const accepted = await acceptActive(ctx);
      ctx.snapshot.failure = "managed_sequence_rejected";
      if (read === "failed read")
        ctx.sequenceRead.mockRejectedValueOnce(
          new Error("synthetic private read detail"),
        );
      await ctx.nle.nleRefreshSequenceProjection();
      const current = ctx.session.nleWorkspace.sequence;
      expect(current.ui).toBe("failed");
      expect(current.failure).toBe("managed_sequence_rejected");
      expect(current.projection).toBe(accepted.projection);
      expect(current.etag).toBe(accepted.etag);
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["late active reply", "succeeded", null, "finished"],
    ["late succeeded reply", "active", "managed_sequence_rejected", "failed"],
    ["late read rejection", "succeeded", null, "finished"],
  ] as const)(
    "ignores %s after a newer accepted state",
    async (late, newParent, failure, ui) => {
      const ctx = activeSequence();
      await acceptActive(ctx);
      let resolve!: (value: unknown) => void;
      let reject!: (reason: Error) => void;
      const deferred = new Promise<unknown>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      ctx.sequenceRead.mockImplementationOnce(() => deferred as never);
      const older = ctx.nle.nleRefreshSequenceProjection();
      ctx.snapshot.failure = failure;
      ctx.sequenceRead.mockResolvedValueOnce(
        readResult(newParent, '"newer"') as never,
      );
      await ctx.nle.nleRefreshSequenceProjection();
      const newer = ctx.session.nleWorkspace.sequence;
      expect(newer.ui).toBe(ui);
      const calls = ctx.sequenceRead.mock.calls as unknown as unknown[][];
      expect((calls[1]![3] as AbortSignal).aborted).toBe(true);
      if (late === "late read rejection")
        reject(new Error("synthetic stale private read detail"));
      else
        resolve(
          readResult(late === "late active reply" ? "active" : "succeeded"),
        );
      await older;
      expect(ctx.session.nleWorkspace.sequence).toBe(newer);
    },
  );

  it.each(["304", "failed read"] as const)(
    "keeps no-failure behavior unchanged through %s",
    async (read) => {
      const ctx = activeSequence();
      const accepted = await acceptActive(ctx);
      if (read === "failed read")
        ctx.sequenceRead.mockRejectedValueOnce(
          new Error("synthetic private read detail"),
        );
      await ctx.nle.nleRefreshSequenceProjection();
      expect(ctx.session.nleWorkspace.sequence).toBe(accepted);
      expect(accepted.ui).toBe("detach_ready");
      expect(accepted.failure).toBeNull();
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("M25-16 planning inside the workspace", () => {
  it("captures frame bindings only on explicit Generate and leaves a refused capture retryable", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    const fixture = existingManagedHostGraphFixture({
      task_mode: "i2va",
      first_frame_source: "9",
      user_intent: "synthetic",
      duration_milliseconds: 8_000,
      frame_count: 192,
    });
    const shellId = Object.entries(fixture.compiled.output).find(
      ([, value]) =>
        (value as { class_type?: string }).class_type ===
        H3_NODE_TYPES.productShell,
    )![0];
    const projection = (ctx.session.workspaceState as { projection: object })
      .projection;
    Object.assign(projection, {
      task_mode: "i2va",
      correlation: { execution_node_id: shellId },
      reference_candidates: [{ asset_id: "first_frame_1", kind: "image" }],
    });
    const graphToPrompt = vi.fn(async () => fixture.compiled);
    Object.assign(ctx.deps, {
      app: { graph: { serialize: () => fixture.workflow }, graphToPrompt },
    });
    const observe = vi
      .fn()
      .mockRejectedValueOnce(new Error("synthetic unavailable"))
      .mockResolvedValue({
        schema: "h3.context.input_geometry.receipt.v2",
        receipt_handle: "ig_" + "r".repeat(40),
        source_fingerprint: fp("5"),
      });
    ctx.deps.inputGeometryClient = { observe };
    expect(observe).not.toHaveBeenCalled();
    await generate(ctx);
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.sequence).toMatchObject({
      ui: "idle",
      failure: "sequence_media_unavailable",
      busy: false,
    });
    expect(ctx.nle.nleSequenceStartable()).toBe(true);
    expect(ctx.session.nleWorkspace.readiness.status).toBe("ready");
    await generate(ctx);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(
      ctx.actions.startManagedSerialSequence,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sequenceTaskMode: "i2va",
        mediaBindings: expect.objectContaining({
          schema: "h3.context.sequence_media_binding_set.v1",
        }),
      }),
      expect.anything(),
    );
  });

  // The capture proves the canvas it read is still the one on screen by the identity of the graph
  // object, not by its content. From frontend 1.61.6 a workflow switch swaps the graph object while
  // two open workflows can serialize to the same bytes, so the fingerprint alone would let a
  // capture taken on one workflow authorize a start on the other.
  it("refuses a capture whose canvas graph was swapped while the fingerprint stayed equal", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    const fixture = existingManagedHostGraphFixture({
      task_mode: "i2va",
      first_frame_source: "9",
      user_intent: "synthetic",
      duration_milliseconds: 8_000,
      frame_count: 192,
    });
    const shellId = Object.entries(fixture.compiled.output).find(
      ([, value]) =>
        (value as { class_type?: string }).class_type ===
        H3_NODE_TYPES.productShell,
    )![0];
    const projection = (ctx.session.workspaceState as { projection: object })
      .projection;
    Object.assign(projection, {
      task_mode: "i2va",
      correlation: { execution_node_id: shellId },
      reference_candidates: [{ asset_id: "first_frame_1", kind: "image" }],
    });
    const identical = (): { serialize: () => unknown } => ({
      serialize: () => fixture.workflow,
    });
    const before = identical();
    const after = identical();
    let swapped = false;
    Object.assign(ctx.deps, {
      app: {
        get graph() {
          return swapped ? after : before;
        },
        graphToPrompt: vi.fn(async () => fixture.compiled),
      },
    });
    ctx.deps.inputGeometryClient = {
      observe: vi.fn(async () => {
        swapped = true;
        return {
          schema: "h3.context.input_geometry.receipt.v2",
          receipt_handle: "ig_" + "r".repeat(40),
          source_fingerprint: fp("5"),
        };
      }),
    };

    await generate(ctx);

    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.sequence).toMatchObject({
      ui: "idle",
      failure: "sequence_media_changed",
      busy: false,
    });
  });

  describe("a visual Ref2VA parent", () => {
    async function ref2vaSubject(
      candidates: readonly { asset_id: string; kind: string }[],
      kinds: readonly ParentKind[] = ["image", "video"],
    ) {
      const ctx = subject();
      await planThroughImport(ctx);
      await ctx.nle.nleRequestReadiness();
      const g = visualParentGraphs(kinds);
      const projection = (ctx.session.workspaceState as { projection: object })
        .projection;
      Object.assign(projection, {
        task_mode: "ref2va",
        correlation: { execution_node_id: g.shell },
        reference_candidates: candidates,
      });
      const graphToPrompt = vi.fn(async () => g.compiled);
      Object.assign(ctx.deps, {
        app: { graph: { serialize: () => g.visible }, graphToPrompt },
      });
      const image = vi.fn(async () => imageReceipt());
      const video = vi.fn(async () => videoReceipt());
      ctx.deps.inputGeometryClient = { observe: image };
      ctx.deps.inputVideoIdentityClient = { observe: video };
      return { ctx, g, image, video };
    }
    const both = [
      { asset_id: "image_1", kind: "image" },
      { asset_id: "video_1", kind: "video" },
    ];

    it("captures the V2 set once on explicit Generate and starts in the ref2va mode", async () => {
      const { ctx, image, video } = await ref2vaSubject(both);
      expect(image).not.toHaveBeenCalled();
      expect(video).not.toHaveBeenCalled();
      await generate(ctx);
      expect(image).toHaveBeenCalledTimes(1);
      expect(video).toHaveBeenCalledTimes(1);
      expect(
        ctx.actions.startManagedSerialSequence,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sequenceTaskMode: "ref2va",
          mediaBindings: expect.objectContaining({
            schema: "h3.context.sequence_media_binding_set.v2",
            entries: [
              expect.objectContaining({ asset_id: "image_1", kind: "image" }),
              expect.objectContaining({ asset_id: "video_1", kind: "video" }),
            ],
          }),
        }),
        expect.anything(),
      );
    });

    it("starts an image-only parent without a video observer", async () => {
      const { ctx, image, video } = await ref2vaSubject(
        [{ asset_id: "image_1", kind: "image" }],
        ["image"],
      );
      delete ctx.deps.inputVideoIdentityClient;
      await generate(ctx);
      expect(image).toHaveBeenCalledTimes(1);
      expect(video).not.toHaveBeenCalled();
      expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledTimes(1);
    });

    it("forms a binding-free ref2va intent for a non-recipe parent that readiness holds in the product; the backend refuses it (test_a_binding_free_start_is_refused_for_a_ref2va_parent_outside_the_closed_recipes)", async () => {
      const { ctx, image, video } = await ref2vaSubject([
        { asset_id: "audio_1", kind: "audio" },
      ]);
      await generate(ctx);
      expect(image).not.toHaveBeenCalled();
      expect(video).not.toHaveBeenCalled();
      const [intent] = ctx.actions.startManagedSerialSequence.mock
        .calls[0] as unknown as [Record<string, unknown>];
      expect(intent.sequenceTaskMode).toBe("ref2va");
      expect(intent).not.toHaveProperty("mediaBindings");
    });

    it("refuses a video recipe without a video observer before any receipt is spent", async () => {
      const { ctx, image } = await ref2vaSubject(both);
      delete ctx.deps.inputVideoIdentityClient;
      await generate(ctx);
      expect(image).not.toHaveBeenCalled();
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.sequence).toMatchObject({
        ui: "idle",
        failure: "sequence_media_unavailable",
        busy: false,
      });
      expect(ctx.nle.nleSequenceStartable()).toBe(true);
    });

    it("refuses a canvas that moves while the receipts are observed", async () => {
      const { ctx, g, image } = await ref2vaSubject(both);
      image.mockImplementationOnce(async () => {
        g.seen("loader0").widgets_values = ["synthetic/changed.native"];
        return imageReceipt();
      });
      await generate(ctx);
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.sequence).toMatchObject({
        failure: "sequence_media_changed",
      });
    });

    it("leaves a refused capture retryable and captures fresh receipts on the next Generate", async () => {
      const { ctx, image, video } = await ref2vaSubject(both);
      video.mockRejectedValueOnce(new Error("synthetic unavailable"));
      await generate(ctx);
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.sequence).toMatchObject({
        failure: "sequence_media_unavailable",
      });
      await generate(ctx);
      expect(image).toHaveBeenCalledTimes(2);
      expect(video).toHaveBeenCalledTimes(2);
      expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledTimes(1);
    });
  });

  it("binds prepare_context to the exact Context and Production identities", async () => {
    const ctx = subject();
    ctx.nle.nleSetTargetSeconds(20);
    ctx.nle.nleSetSegmentationPolicy("fixed_10");
    await ctx.nle.nlePrepareContext();
    expect(ctx.planningSend).toHaveBeenCalledTimes(1);
    const [requestId, action, payload, signal] = ctx.planningSend.mock
      .calls[0] as unknown as [
      string,
      string,
      Record<string, unknown>,
      AbortSignal,
    ];
    expect(requestId).toMatch(/^plan\.prepare\.[0-9a-f]{16}\.\d+$/u);
    expect(action).toBe("prepare_context");
    expect(payload).toEqual({
      workspace_handle: HANDLE,
      expected_workspace_revision: 2,
      expected_workspace_fingerprint: fp("a"),
      context_workspace_handle: CONTEXT_HANDLE,
      expected_report_revision: 0,
      expected_report_fingerprint: fp("a"),
      expected_planning_revision: 0,
      target_seconds: 20,
      policy: "fixed_10",
    });
    expect(signal).toBeInstanceOf(AbortSignal);
    const planning = ctx.session.nleWorkspace.planning;
    expect(planning.status).toBe("prepared");
    expect(planning.projection?.planning_revision).toBe(1);
    expect(planning.boundWorkspaceFingerprint).toBe(fp("a"));
  });

  it("clamps the target and treats a material edit as invalidating admission and approval", async () => {
    const ctx = subject();
    ctx.nle.nleSetTargetSeconds(999);
    expect(ctx.session.nleWorkspace.planning.targetSeconds).toBe(60);
    ctx.nle.nleSetTargetSeconds(1);
    expect(ctx.session.nleWorkspace.planning.targetSeconds).toBe(4);
    await planThroughImport(ctx);
    expect(ctx.session.nleWorkspace.planning.status).toBe("imported");
    expect(ctx.session.nleWorkspace.planning.plan?.plan_fingerprint).toBe(
      fp("b"),
    );
    ctx.nle.nleSetTargetSeconds(30);
    const planning = ctx.session.nleWorkspace.planning;
    expect(planning.status).toBe("idle");
    expect(planning.projection).toBeNull();
    expect(planning.plan).toBeNull();
    expect(planning.targetSeconds).toBe(30);
    expect(ctx.session.nleWorkspace.readiness.status).toBe("idle");
  });

  it("admits, proposes and imports with the projection selectors and causes no queue call", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    const actions = ctx.planningSend.mock.calls.map(
      (call) => (call as unknown[])[1],
    );
    expect(actions).toEqual([
      "prepare_context",
      "admit_storyboard",
      "propose",
      "import_plan",
    ]);
    const admit = (ctx.planningSend.mock.calls[1] as unknown[])[2] as Record<
      string,
      unknown
    >;
    expect(admit).toMatchObject({
      workspace_handle: HANDLE,
      source_kind: "canonical_optimized_prompt",
      typed_rows: [],
      user_reviewed: false,
    });
    const propose = (ctx.planningSend.mock.calls[2] as unknown[])[2] as Record<
      string,
      unknown
    >;
    expect(propose.admission_id).toBe("admission_owned");
    const importPlan = (
      ctx.planningSend.mock.calls[3] as unknown[]
    )[2] as Record<string, unknown>;
    expect(importPlan.proposal_id).toBe("proposal_owned");
    expect(ctx.runProductionIntent).toHaveBeenCalledWith({
      action: "read_projection",
    });
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.planning.status).toBe("imported");
  });

  it("refuses the reviewed-rows admission without rows and sends typed rows when present", async () => {
    const ctx = subject();
    await ctx.nle.nlePrepareContext();
    await ctx.nle.nleAdmitStoryboard("user_reviewed_typed_rows");
    expect(ctx.planningSend).toHaveBeenCalledTimes(1);
    ctx.nle.nleSetStoryboardRows([
      {
        shotId: "shot_1",
        ordinal: 1,
        startMilliseconds: 0,
        endMilliseconds: 10_000,
        text: "A blue sphere turns.",
        hardBoundary: false,
      },
    ]);
    ctx.planningSend.mockResolvedValueOnce(
      planningProjection({ admission_id: "admission_owned" }),
    );
    await ctx.nle.nleAdmitStoryboard("user_reviewed_typed_rows");
    const admit = (ctx.planningSend.mock.calls[1] as unknown[])[2] as Record<
      string,
      unknown
    >;
    expect(admit.user_reviewed).toBe(true);
    expect(admit.typed_rows).toHaveLength(1);
    expect((admit.typed_rows as Record<string, unknown>[])[0]).toMatchObject({
      schema: "h3.context.storyboard_shot.v1",
      shot_id: "shot_1",
      exact_dialogue: [],
      visible_text: [],
    });
  });

  it("does not admit or propose against a moved Production workspace", async () => {
    const ctx = subject();
    await ctx.nle.nlePrepareContext();
    ctx.session.productionState = {
      status: "ready",
      projection: productionProjection(fp("9")),
    };
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await ctx.nle.nlePropose();
    await ctx.nle.nleApproveAndImportPlan();
    expect(ctx.planningSend).toHaveBeenCalledTimes(1);
  });

  it("maps a refusal to a typed planning error without adopting", async () => {
    const ctx = subject();
    ctx.planningSend.mockRejectedValueOnce(
      Object.assign(new Error("x"), { status: 409 }),
    );
    await ctx.nle.nlePrepareContext();
    expect(ctx.session.nleWorkspace.planning.status).toBe("error");
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_refused_409",
    );
    expect(ctx.session.nleWorkspace.planning.projection).toBeNull();
  });

  it("names a Context that cannot be planned instead of pointing at storyboard rows", async () => {
    const ctx = subject();
    ctx.planningSend.mockRejectedValueOnce(
      Object.assign(new Error("x"), { status: 422 }),
    );
    await ctx.nle.nlePrepareContext();
    const planning = ctx.session.nleWorkspace.planning;
    expect(planning.status).toBe("error");
    expect(planning.error).toBe("planning_source_unsupported");
    expect(planning.projection).toBeNull();
    expect(planning.storyboardReviewOpen).toBe(false);
  });

  it("leads a refused generated storyboard to the storyboard script", async () => {
    const ctx = subject();
    await ctx.nle.nlePrepareContext();
    ctx.planningSend.mockRejectedValueOnce(
      Object.assign(new Error("x"), { status: 422 }),
    );
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    let planning = ctx.session.nleWorkspace.planning;
    expect(planning.status).toBe("error");
    expect(planning.error).toBe("planning_storyboard_unavailable");
    // The review region holds the script box, so it opens with the guidance.
    expect(planning.storyboardReviewOpen).toBe(true);
    expect(planning.projection?.admission_id ?? null).toBeNull();

    // Rows written from the script are the answer; the guidance does not outlive them.
    ctx.nle.nleSetStoryboardRows([
      {
        shotId: "shot-1",
        ordinal: 1,
        startMilliseconds: 0,
        endMilliseconds: 60_000,
        text: "The whole video.",
        hardBoundary: false,
      },
    ]);
    planning = ctx.session.nleWorkspace.planning;
    expect(planning.error).toBeNull();
    expect(planning.status).toBe("prepared");
    expect(planning.storyboardReviewOpen).toBe(true);
  });

  it("keeps the ordinary refusal for reviewed rows and for other statuses", async () => {
    const ctx = subject();
    await ctx.nle.nlePrepareContext();
    ctx.nle.nleSetStoryboardRows([
      {
        shotId: "shot-1",
        ordinal: 1,
        startMilliseconds: 0,
        endMilliseconds: 10_000,
        text: "Too short for the target.",
        hardBoundary: false,
      },
    ]);
    ctx.nle.nleOpenStoryboardReview(true);
    ctx.planningSend.mockRejectedValueOnce(
      Object.assign(new Error("x"), { status: 422 }),
    );
    await ctx.nle.nleAdmitStoryboard("user_reviewed_typed_rows");
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_refused_422",
    );
    // An ordinary refusal survives a row edit: only the script guidance is spent by rows.
    ctx.nle.nleSetStoryboardRows([]);
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_refused_422",
    );

    ctx.planningSend.mockRejectedValueOnce(
      Object.assign(new Error("x"), { status: 409 }),
    );
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_refused_409",
    );
  });

  describe("a reviewed shot that must stay whole but is longer than one segment", () => {
    const LINE = "<d>[English] Exact line.</d>";
    const row = (text: string, seconds: number, hardBoundary = false) => ({
      shotId: "shot_1",
      ordinal: 1,
      startMilliseconds: 0,
      endMilliseconds: seconds * 1_000,
      text,
      hardBoundary,
    });

    // Admit the reviewed rows, then have the server refuse the proposal with its bare 422.
    async function refusedProposal(
      rows: ReturnType<typeof row>[],
      options: { generatedAfter?: boolean } = {},
    ) {
      const ctx = subject();
      await ctx.nle.nlePrepareContext();
      ctx.nle.nleSetStoryboardRows(rows);
      ctx.planningSend.mockResolvedValueOnce(
        planningProjection({ admission_id: "admission_owned" }),
      );
      await ctx.nle.nleAdmitStoryboard("user_reviewed_typed_rows");
      if (options.generatedAfter) {
        ctx.planningSend.mockResolvedValueOnce(
          planningProjection({ admission_id: "admission_generated" }),
        );
        await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
      }
      ctx.planningSend.mockRejectedValueOnce(
        Object.assign(new Error("x"), { status: 422 }),
      );
      await ctx.nle.nlePropose();
      return ctx.session.nleWorkspace.planning;
    }

    it("names the whole-shot reason for an exact-dialogue shot and for a Hard boundary shot", async () => {
      for (const rows of [
        [row(`She speaks. ${LINE}`, 60)],
        [row("A long held shot.", 20, true)],
      ]) {
        const planning = await refusedProposal(rows);
        expect(planning.status).toBe("error");
        expect(planning.error).toBe("planning_whole_shot_too_long");
      }
    });

    it("keeps the ordinary refusal when the shot is not what was refused", async () => {
      for (const rows of [
        [row(`She speaks. ${LINE}`, 10)],
        [row("A long shot without a line.", 60)],
        [row("An unclosed <d> block.", 60)],
      ]) {
        const planning = await refusedProposal(rows);
        expect(planning.error).toBe("planning_refused_422");
      }
    });

    it("reads the refusal against the rows the server admitted, not the generated storyboard", async () => {
      const planning = await refusedProposal([row(`She speaks. ${LINE}`, 60)], {
        generatedAfter: true,
      });
      expect(planning.error).toBe("planning_refused_422");
    });

    it("limits a fixed policy to its own segment length", () => {
      const rows = [row(`She speaks. ${LINE}`, 12)];
      expect(wholeShotTooLong(rows, "auto_storyboard")).toBe(false);
      expect(wholeShotTooLong(rows, "fixed_15")).toBe(false);
      expect(wholeShotTooLong(rows, "fixed_12")).toBe(false);
      expect(wholeShotTooLong(rows, "fixed_10")).toBe(true);
      expect(wholeShotTooLong(rows, "fixed_5")).toBe(true);
    });

    it.each(["en", "zh-TW", "zh-CN"] as const)(
      "explains it in plain words and names both ways out in %s",
      (locale) => {
        const code = "planning_whole_shot_too_long";
        expect(
          Object.hasOwn(PLAIN_REASON_TABLES[locale].planning.codes, code),
        ).toBe(true);
        const text = plainReason(locale, "planning", code);
        expect(text).not.toContain(code);
        expect(text).not.toBe(PLAIN_REASON_TABLES[locale].planning.fallback);
        expect(text).not.toMatch(
          /[a-z]+_[a-z_]+|422|admission|fingerprint|exact_dialogue/u,
        );
        expect(text).toMatch(
          locale === "en"
            ? /Shorten.*shot of its own/u
            : /縮短.*獨立|缩短.*独立/u,
        );
      },
    );
  });

  it("creates a new destination for a plan refused by a populated project", async () => {
    const ctx = subject();
    ctx.planningSend
      .mockResolvedValueOnce(planningProjection())
      .mockResolvedValueOnce(
        planningProjection({ admission_id: "admission_owned" }),
      )
      .mockResolvedValueOnce(proposedProjection())
      .mockRejectedValueOnce(Object.assign(new Error("x"), { status: 409 }));
    await ctx.nle.nlePrepareContext();
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await ctx.nle.nlePropose();
    await ctx.nle.nleApproveAndImportPlan();
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_requires_empty_project",
    );

    ctx.runProductionIntent.mockImplementationOnce(async (intent) => {
      expect(intent).toEqual({ action: "create_workspace_from_context" });
      ctx.session.productionState = {
        status: "ready",
        projection: {
          ...productionProjection(),
          workspaceHandle: `pw_${"n".repeat(32)}`,
          workspaceId: "workspace.new",
          segments: [],
        },
      };
    });
    // The new project plans the same inputs again: prepare, admit, propose.
    ctx.planningSend
      .mockResolvedValueOnce(planningProjection())
      .mockResolvedValueOnce(
        planningProjection({ admission_id: "admission_owned" }),
      )
      .mockResolvedValueOnce(proposedProjection());
    await ctx.nle.nleCreatePlannedProject();
    expect(ctx.actions.startNewProductionProject).toHaveBeenCalledOnce();
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      status: "proposed",
      error: null,
    });
  });

  it("keeps the reference-picture choice through the new destination for a refused plan", async () => {
    //  gate U3: "Create planned project" resets planning after a new Production workspace
    // (`resetPlanning(planning, {})`); a reset that dropped the choice would turn the still run
    // back on for the user's next film without a word. The carry is pinned through the real
    // action, with the workspace identity changing, not through a direct state write.
    const ctx = subject();
    ctx.nle.nleSetReferencePicture(false);
    ctx.planningSend
      .mockResolvedValueOnce(planningProjection())
      .mockResolvedValueOnce(
        planningProjection({ admission_id: "admission_owned" }),
      )
      .mockResolvedValueOnce(proposedProjection())
      .mockRejectedValueOnce(Object.assign(new Error("x"), { status: 409 }));
    await ctx.nle.nlePrepareContext();
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await ctx.nle.nlePropose();
    await ctx.nle.nleApproveAndImportPlan();
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      error: "planning_requires_empty_project",
      referencePicture: false,
    });
    const handleOf = () => {
      const production = ctx.session.productionState;
      return "projection" in production
        ? production.projection?.workspaceHandle
        : undefined;
    };
    const handleBefore = handleOf();

    ctx.runProductionIntent.mockImplementationOnce(async () => {
      ctx.session.productionState = {
        status: "ready",
        projection: {
          ...productionProjection(),
          workspaceHandle: `pw_${"n".repeat(32)}`,
          workspaceId: "workspace.new",
          segments: [],
        },
      };
    });
    await ctx.nle.nleCreatePlannedProject();
    expect(handleOf()).not.toBe(handleBefore);
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      error: null,
      referencePicture: false,
    });
  });

  it("prepares again after the server has dropped an expired planning binding", async () => {
    // B-M1605-PLAN-01: the server forgets a planning binding after its TTL and then accepts
    // only a first prepare (revision 0), while the browser kept sending its last revision, so
    // every Prepare answered 409 until the target or policy was edited.
    const ctx = subject();
    await ctx.nle.nlePrepareContext();
    expect(
      ctx.session.nleWorkspace.planning.projection?.planning_revision,
    ).toBe(1);
    ctx.planningSend.mockImplementation((async (
      _requestId: string,
      _action: string,
      payload: Record<string, unknown>,
    ) => {
      if (payload.expected_planning_revision !== 0)
        throw Object.assign(new Error("x"), { status: 409 });
      return planningProjection();
    }) as never);
    await ctx.nle.nlePrepareContext();
    expect(ctx.session.nleWorkspace.planning.status).toBe("prepared");
    expect(ctx.session.nleWorkspace.planning.error).toBeNull();
    const revisions = ctx.planningSend.mock.calls.map(
      (call) =>
        ((call as unknown[])[2] as Record<string, unknown>)
          .expected_planning_revision,
    );
    expect(revisions).toEqual([0, 1, 0]);
  });

  it("does not repeat a refused prepare that already sent the first revision", async () => {
    const ctx = subject();
    ctx.planningSend.mockRejectedValue(
      Object.assign(new Error("x"), { status: 409 }),
    );
    await ctx.nle.nlePrepareContext();
    expect(ctx.planningSend).toHaveBeenCalledTimes(1);
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "planning_refused_409",
    );
  });
});

describe("M25-16 readiness and managed sequence inside the workspace", () => {
  it("requests readiness explicitly for the exact imported plan and gates the start on it", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    expect(ctx.nle.nleSequenceStartable()).toBe(false);
    expect(ctx.readinessSend).not.toHaveBeenCalled();
    await ctx.nle.nleRequestReadiness();
    expect(ctx.readinessSend).toHaveBeenCalledTimes(1);
    const [, action, selection] = ctx.readinessSend.mock
      .calls[0] as unknown as [string, string, Record<string, unknown>];
    expect(action).toBe("prepare_managed_readiness");
    expect(selection).toEqual({
      workspace_handle: HANDLE,
      expected_workspace_revision: 2,
      expected_workspace_fingerprint: fp("a"),
      expected_plan_fingerprint: fp("b"),
    });
    expect(ctx.session.nleWorkspace.readiness.status).toBe("ready");
    expect(ctx.session.nleWorkspace.readiness.boundPlanFingerprint).toBe(
      fp("b"),
    );
    expect(ctx.nle.nleSequenceStartable()).toBe(true);
  });

  it("starts nothing more from a plan whose film is generated", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    expect(ctx.nle.nleSequenceStartable()).toBe(true);
    const production = (overrides: Record<string, unknown>) => {
      ctx.session.productionState = {
        status: "ready",
        projection: productionProjection(fp("a"), overrides),
      };
    };

    // The run ends: every segment succeeded and its results are published.
    production({ run: { state: "succeeded", completed: 1, total: 1 } });
    expect(ctx.nle.nlePlanAlreadyGenerated()).toBe(true);
    expect(ctx.nle.nleSequenceStartable()).toBe(false);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    expect(ctx.readinessSend).toHaveBeenCalledTimes(1);
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();

    // A run that failed or was cancelled publishes nothing.
    for (const state of ["failed", "cancelled"]) {
      production({
        run: { state, completed: 0, total: 1 },
        generation_sequence: null,
      });
      expect(ctx.nle.nlePlanAlreadyGenerated(), state).toBe(false);
      expect(ctx.nle.nleSequenceStartable(), state).toBe(true);
    }

    // What a new import leaves: no results.
    production({ generation_sequence: null });
    expect(ctx.nle.nlePlanAlreadyGenerated()).toBe(false);
    await ctx.nle.nleRequestReadiness();
    expect(ctx.readinessSend).toHaveBeenCalledTimes(2);
  });

  it("carries the readiness continuation fact into the next plan's join setting", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    const unavailable = readyReadiness() as {
      qualification: Record<string, unknown>;
    };
    ctx.readinessSend.mockResolvedValueOnce({
      ...unavailable,
      qualification: {
        ...unavailable.qualification,
        continuation: {
          schema: "h3.context.continuation_readiness.v1",
          available: false,
          reason: "guide_node",
        },
      },
    } as unknown as ReturnType<typeof readyReadiness>);
    await ctx.nle.nleRequestReadiness();
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      continuationUnavailable: "guide_node",
      segmentJoins: "cuts",
    });
    // The imported plan stays shown; only the next prepare asks for cuts.
    expect(ctx.session.nleWorkspace.planning.plan).not.toBeNull();
    await ctx.nle.nleRequestReadiness();
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      continuationUnavailable: null,
      segmentJoins: "cuts",
    });
  });

  it("starts the real pending-qualification plan once its exact readiness is ready", async () => {
    // B-M2522-START-01: every real plan carries managed_execution_qualification_pending and
    // startable=false; the exact-plan readiness is the authority that resolves that one hold.
    const ctx = subject();
    await planThroughImport(ctx);
    expect(ctx.session.nleWorkspace.planning.plan?.startable).toBe(false);
    expect(ctx.nle.nleSequenceStartable()).toBe(false);
    await ctx.nle.nleRequestReadiness();
    expect(ctx.nle.nleSequenceStartable()).toBe(true);
  });

  it("keeps any other start hold blocking even with ready readiness", async () => {
    for (const holds of [
      ["managed_execution_unsupported"],
      [
        "managed_execution_qualification_pending",
        "local_reference_unavailable",
      ],
    ]) {
      const ctx = subject();
      await planThroughImport(ctx, { holds });
      await ctx.nle.nleRequestReadiness();
      expect(ctx.session.nleWorkspace.readiness.status).toBe("ready");
      expect(ctx.nle.nleSequenceStartable(), holds.join(",")).toBe(false);
    }
  });

  it("reports a held or failed readiness as not startable", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    ctx.readinessSend.mockResolvedValueOnce({
      ...readyReadiness(),
      status: "held",
      reason: "host_capability_mismatch",
      qualification_fingerprint: null,
      qualification: null,
    });
    await ctx.nle.nleRequestReadiness();
    expect(ctx.session.nleWorkspace.readiness.status).toBe("held");
    expect(ctx.nle.nleSequenceStartable()).toBe(false);
    ctx.readinessSend.mockRejectedValueOnce(new Error("offline"));
    await ctx.nle.nleRequestReadiness();
    expect(ctx.session.nleWorkspace.readiness.status).toBe("error");
    expect(ctx.session.nleWorkspace.readiness.error).toBe(
      "managed_readiness_unavailable",
    );
  });

  it("authorizes the settings read from the canvas", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    ctx.generationCanvas.mockResolvedValueOnce({
      status: "ready",
      values: { sampler_name: "euler", noise_seed: 7 },
    });
    await ctx.nle.nleStartSequence();
    expect(ctx.generationCanvas).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { taskMode: "t2va", continuousJoins: false },
    );
    expect(
      ctx.actions.startManagedSerialSequence,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        authorization: expect.objectContaining({
          canvas_parameters: {
            schema: "h3.context.canvas_parameters.v1",
            sampler_name: "euler",
            noise_seed: 7,
          },
        }),
      }),
      expect.anything(),
    );
  });

  it("starts nothing where the canvas is refused, and names the node", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    ctx.generationCanvas.mockResolvedValueOnce({
      status: "refused",
      failure: "canvas_size_unreadable",
      failureNode: "CustomResolution",
    });
    await ctx.nle.nleStartSequence();
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.sequence).toMatchObject({
      ui: "idle",
      failure: "canvas_size_unreadable",
      failureNode: "CustomResolution",
      busy: false,
    });
    expect(ctx.nle.nleSequenceStartable()).toBe(true);
  });

  it("starts nothing where the plan moved while the canvas was read", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    ctx.generationCanvas.mockImplementationOnce(async () => {
      const workspace = ctx.session.nleWorkspace;
      ctx.session.nleWorkspace = Object.freeze({
        ...workspace,
        planning: Object.freeze({
          ...workspace.planning,
          plan: { ...workspace.planning.plan! },
        }),
      });
      return { status: "ready", values: {} };
    });
    await ctx.nle.nleStartSequence();
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.sequence.failure).toBe("canvas_changed");
  });

  it("starts exactly the qualified plan through the accepted runner and polls while expanded", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledTimes(1);
    const [intent, bindings] = (
      ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>
    ).mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(intent).toMatchObject({
      authorization: {
        workspace_handle: HANDLE,
        expected_plan_fingerprint: fp("b"),
        generation_plan_fingerprint: fp("6"),
        compiler_fingerprint: fp("e"),
        host_capability_fingerprint: fp("d"),
        generation_acceleration: {
          image_to_video: { mode: "lightning" as const, steps: 8 },
        },
        explicit_intent: "generate_approved_sequence",
      },
      qualificationFingerprint: fp("c"),
      segmentIds: ["segment.one", "segment.two"],
    });
    expect(typeof bindings.resolveChild).toBe("function");
    const sequence = ctx.session.nleWorkspace.sequence;
    expect(sequence.ui).toBe("detach_ready");
    expect(sequence.parentSequenceId).toBe("parent.1");
    expect(sequence.busy).toBe(false);
    expect(sequence.polling).toBe(true);
    // A second start while attached is refused.
    await ctx.nle.nleStartSequence();
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledTimes(1);
    // The bounded poll reads the projection with its ETag and nothing else.
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(1);
    expect(ctx.sequenceRead.mock.calls[0]!.slice(0, 3)).toEqual([
      "parent.1",
      fp("f"),
      undefined,
    ]);
    ctx.sequenceRead.mockResolvedValueOnce({
      status: 200,
      etag: '"e2"',
      projection: {
        parentSequenceId: "parent.1",
        state: "running",
        activeSegmentId: "segment.two",
        revision: 3,
      },
    } as never);
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    expect(ctx.session.nleWorkspace.sequence.etag).toBe('"e2"');
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    expect((ctx.sequenceRead.mock.calls as unknown as unknown[][])[2]![2]).toBe(
      '"e2"',
    );
    // Closing the overlay stops the poll.
    ctx.nle.nleCloseOverlay("explicit_close");
    expect(ctx.session.nleWorkspace.sequence.polling).toBe(false);
    const reads = ctx.sequenceRead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads);
  });

  // A sequence writes only into the workflow where Generate was pressed. The replace question and
  // the reads after it wait on the user, who may switch tabs meanwhile; the Start must still carry
  // the tab that was shown at the press, never the one shown when the question is answered.
  it("hands the Start the workflow shown at the press, not the one shown when the replace question is answered", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    const tabA = {};
    const tabB = {};
    let active: object = tabA;
    ctx.deps.app = {
      extensionManager: {
        workflow: {
          get activeWorkflow() {
            return active;
          },
        },
      },
      graph: { serialize: () => ({ nodes: [{ id: 1 }], links: [] }) },
    };

    const started = ctx.nle.nleStartSequence();
    expect(ctx.session.nleWorkspace.sequence.replaceQuestion).toBe(true);
    // The user switches to another tab while the question is open, then answers yes.
    active = tabB;
    ctx.nle.nleAnswerReplaceQuestion(true);
    await started;

    const [, bindings] = (
      ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>
    ).mock.calls[0] as [unknown, { generatedOn?: object }];
    expect(bindings.generatedOn).toBe(tabA);
  });

  it("hands the Start no workflow when no tab was open at the press", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();

    await ctx.nle.nleStartSequence();

    const [, bindings] = (
      ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>
    ).mock.calls[0] as [unknown, { generatedOn?: object }];
    expect(bindings.generatedOn).toBeUndefined();
  });

  it("gives the child resolver the host fetchApi bound to its api object", async () => {
    // The host's api.fetchApi reads `this` (its user header), so a detached reference throws a
    // TypeError before any request is sent, and the first child fails as managed_sequence_failed.
    class HostApi {
      readonly receivers: unknown[] = [];
      async fetchApi(
        this: HostApi,
        _path: string,
        _init: RequestInit,
      ): Promise<Response> {
        this.receivers.push(this);
        return new Response(null, { status: 409 });
      }
    }
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    const api = new HostApi();
    const workflow = {};
    ctx.deps.api = api;
    ctx.deps.app = {
      extensionManager: {
        workflow: { activeWorkflow: workflow, openWorkflows: [workflow] },
      },
      graph: { serialize: () => ({ nodes: [], links: [] }) },
    };
    await ctx.nle.nleStartSequence();
    const [, bindings] = (
      ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>
    ).mock.calls[0] as [
      unknown,
      {
        resolveChild: (
          execution: unknown,
          context: string,
          index: number,
        ) => Promise<unknown>;
      },
    ];
    const execution = Object.freeze({
      parentSequenceId: "parent.1",
      parentAuthorizationFingerprint: fp("a"),
      segmentId: "segment.one",
      slotRevision: 2,
      attemptEpoch: 1,
      materializationReceiptFingerprint: fp("9"),
      predecessorTerminalFingerprint: null,
      requestId: "request.1",
      jobCount: 1,
      fingerprint: fp("8"),
    });
    await expect(
      bindings.resolveChild(execution, CONTEXT_HANDLE, 0),
    ).rejects.toMatchObject({
      name: "ManagedSequenceClientError",
      code: "prepared_context_rejected",
    });
    expect(api.receivers).toEqual([api]);
  });

  it("refuses a start whose readiness does not qualify the exact plan", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    // Start reads the readiness again, so every answer names another plan, not only the first.
    // Each read gets its own object, as the real client decodes one per response: Start tells a
    // read that ran from one that did not by the object it finds.
    ctx.readinessSend.mockImplementation(async () => ({
      ...readyReadiness(),
      qualification: {
        ...(readyReadiness().qualification as Record<string, unknown>),
        production_plan_fingerprint: fp("9"),
      },
    }));
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.readiness.status).toBe("error");
    expect(ctx.session.nleWorkspace.readiness.error).toBe(
      "managed_start_unqualified",
    );
  });

  // A qualification lives 60 seconds and the server refuses a Start that carries an expired one.
  // Start therefore never uses the readiness held in the session: it reads it again after the last
  // user decision, and goes on only with that answer.
  describe("the readiness read again when Start begins", () => {
    const freshReadiness = () => ({
      ...readyReadiness(),
      qualification_fingerprint: fp("9"),
    });
    const intentOf = (ctx: ReturnType<typeof subject>) =>
      (ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>).mock
        .calls[0]![0] as { qualificationFingerprint: string };
    const requests = (ctx: ReturnType<typeof subject>) =>
      ctx.readinessSend.mock.calls as unknown as [
        string,
        string,
        Record<string, unknown>,
      ][];
    async function held() {
      const ctx = subject();
      ctx.expand();
      await planThroughImport(ctx);
      await ctx.nle.nleRequestReadiness();
      return ctx;
    }

    it("authorizes with the fresh fingerprint when the held readiness is older than its lifetime", async () => {
      const ctx = await held();
      expect(ctx.readinessSend).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(61_000);
      ctx.readinessSend.mockResolvedValueOnce(freshReadiness());
      await ctx.nle.nleStartSequence();
      expect(ctx.readinessSend).toHaveBeenCalledTimes(2);
      // The same route and the same exact selection as the button.
      expect(requests(ctx)[1]![1]).toBe("prepare_managed_readiness");
      expect(requests(ctx)[1]![2]).toEqual(requests(ctx)[0]![2]);
      expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledOnce();
      expect(intentOf(ctx).qualificationFingerprint).toBe(fp("9"));
      expect(ctx.session.nleWorkspace.readiness).toMatchObject({
        status: "ready",
        readiness: { qualification_fingerprint: fp("9") },
      });
    });

    it("starts nothing when the answer holds the plan, and shows the reason", async () => {
      const ctx = await held();
      ctx.readinessSend.mockResolvedValueOnce({
        ...readyReadiness(),
        status: "held",
        reason: "host_capability_mismatch",
        qualification_fingerprint: null,
        qualification: null,
      });
      await ctx.nle.nleStartSequence();
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.readiness).toMatchObject({
        status: "held",
        readiness: { reason: "host_capability_mismatch" },
      });
      expect(ctx.session.nleWorkspace.sequence).toMatchObject({
        ui: "idle",
        busy: false,
      });
    });

    it("starts nothing when the read fails, and shows the readiness failure", async () => {
      const ctx = await held();
      ctx.readinessSend.mockRejectedValueOnce(new Error("offline"));
      await ctx.nle.nleStartSequence();
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.readiness).toMatchObject({
        status: "error",
        error: "managed_readiness_unavailable",
      });
    });

    it("starts nothing when the answer qualifies another plan", async () => {
      const ctx = await held();
      ctx.readinessSend.mockResolvedValueOnce({
        ...readyReadiness(),
        qualification: {
          ...(readyReadiness().qualification as Record<string, unknown>),
          production_plan_fingerprint: fp("9"),
        },
      });
      await ctx.nle.nleStartSequence();
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.readiness).toMatchObject({
        status: "error",
        error: "managed_start_unqualified",
      });
    });

    it("does not start a plan that a material edit dropped while the readiness was being read", async () => {
      const ctx = await held();
      let release: (value: Record<string, unknown>) => void = () => undefined;
      ctx.readinessSend.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const pending = ctx.nle.nleStartSequence();
      await vi.waitFor(() =>
        expect(ctx.readinessSend).toHaveBeenCalledTimes(2),
      );
      ctx.nle.nleSetTargetSeconds(30);
      release(freshReadiness());
      await pending;
      expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.sequence).toMatchObject({
        ui: "idle",
        busy: false,
      });
    });

    it("lets a second click start nothing while the read is open", async () => {
      const ctx = await held();
      let release: (value: Record<string, unknown>) => void = () => undefined;
      ctx.readinessSend.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const first = ctx.nle.nleStartSequence();
      await vi.waitFor(() =>
        expect(ctx.readinessSend).toHaveBeenCalledTimes(2),
      );
      await ctx.nle.nleStartSequence();
      expect(ctx.readinessSend).toHaveBeenCalledTimes(2);
      release(freshReadiness());
      await first;
      expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledOnce();
    });
  });

  it("maps B1 detach, reattach, resume and cancel onto typed UI states", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("detach_ready");
    await ctx.nle.nleDetachSequence();
    expect(ctx.actions.detachManagedSerialSequence).toHaveBeenCalledTimes(1);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("safe_to_leave");
    // Detach is idempotent from the UI: a second call does nothing.
    await ctx.nle.nleDetachSequence();
    expect(ctx.actions.detachManagedSerialSequence).toHaveBeenCalledTimes(1);
    expect(ctx.nle.nleRecoveryPointerPresent()).toBe(true);
    await ctx.nle.nleReattachSequence();
    expect(ctx.actions.reattachManagedSerialSequence).toHaveBeenCalledTimes(1);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("resume_ready");
    expect(ctx.session.nleWorkspace.sequence.reattach?.disposition).toBe(
      "resumable",
    );
    // Resume needs the runner's bound workflow label and a readable canvas; without them it is
    // recorded as unavailable rather than guessed.
    await ctx.nle.nleResumeSequence();
    expect(ctx.actions.resumeManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe(
      "recovery_unavailable_or_expired",
    );
    expect(ctx.session.nleWorkspace.sequence.failure).toBe(
      "canvas_revalidation_unavailable",
    );
  });

  describe("canvas identity presented on resume and retry", () => {
    // After a child is written the canvas is its owned projection plus whatever the host
    // rewrote, so its whole-graph hash no longer equals the label the parent was bound with.
    const ownedReference = {
      nodeIds: ["7"],
      linkIds: [],
      anchorNodeId: "7",
      authoredWidgetNodeIds: ["7"],
    };
    const visible = {
      nodes: [{ id: 7, type: "H3Anchor", widgets_values: ["written"] }],
      links: [],
      extra: { ds: { scale: 1.7 } },
    };

    async function resumeReady(options: { switchedTab?: boolean } = {}) {
      const ctx = subject();
      ctx.expand();
      await planThroughImport(ctx);
      await ctx.nle.nleRequestReadiness();
      await ctx.nle.nleStartSequence();
      await ctx.nle.nleDetachSequence();
      await ctx.nle.nleReattachSequence();
      expect(ctx.session.nleWorkspace.sequence.ui).toBe("resume_ready");
      const bound = { path: "bound.json" };
      const other = { path: "other.json" };
      ctx.deps.app = {
        graph: { serialize: () => structuredClone(visible) },
        extensionManager: {
          workflow: {
            activeWorkflow: options.switchedTab ? other : bound,
            openWorkflows: [bound, other],
          },
        },
      };
      ctx.session.acceptedManagedIdentity = {
        ownedReference,
      } as unknown as typeof ctx.session.acceptedManagedIdentity;
      ctx.actions.managedSerialCanvasLabel.mockReturnValue({
        workflowAuthority: bound,
        activeWorkflowFingerprint: fp("1"),
      });
      return ctx;
    }

    it("resumes with the runner's bound workflow label and the owned projection observed now", async () => {
      const ctx = await resumeReady();
      await ctx.nle.nleResumeSequence();
      expect(ctx.actions.resumeManagedSerialSequence).toHaveBeenCalledWith({
        activeWorkflowFingerprint: fp("1"),
        ownedProjectionFingerprint: observeOwnedGraph(visible, ownedReference)
          .fingerprint,
      });
    });

    it("retries with the same bound label", async () => {
      const ctx = await resumeReady();
      await ctx.nle.nleRetrySegment("segment.one");
      expect(ctx.actions.retryManagedSerialSequence).toHaveBeenCalledWith({
        segmentId: "segment.one",
        activeWorkflowFingerprint: fp("1"),
        ownedProjectionFingerprint: observeOwnedGraph(visible, ownedReference)
          .fingerprint,
      });
    });

    it("clears a previous sequence error once an explicit retry or resume succeeds", async () => {
      // B-M1605-SEQ-01: the pane kept the last failure (`snapshot.failure ?? previous`) after the
      // runner cleared it, so a recovered sequence still showed its old error.
      for (const act of ["retry", "resume"] as const) {
        const ctx = await resumeReady();
        ctx.actions.resumeManagedSerialSequence.mockImplementationOnce(
          async () => {
            ctx.snapshot.failure = "queue_callback_incomplete";
            throw new Error("refused");
          },
        );
        await ctx.nle.nleResumeSequence();
        expect(ctx.session.nleWorkspace.sequence.failure, act).toBe(
          "queue_callback_incomplete",
        );
        Object.assign(ctx.snapshot, { failure: null });
        ctx.session.nleWorkspace = Object.freeze({
          ...ctx.session.nleWorkspace,
          sequence: Object.freeze({
            ...ctx.session.nleWorkspace.sequence,
            ui: "resume_ready" as const,
          }),
        });
        if (act === "retry") await ctx.nle.nleRetrySegment("segment.one");
        else await ctx.nle.nleResumeSequence();
        expect(ctx.session.nleWorkspace.sequence.failure, act).toBeNull();
      }
    });

    it("refuses without an accepted owned reference instead of sending an unmatched projection", async () => {
      const ctx = await resumeReady();
      ctx.session.acceptedManagedIdentity = undefined;
      await ctx.nle.nleResumeSequence();
      expect(ctx.actions.resumeManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.sequence.failure).toBe(
        "canvas_revalidation_unavailable",
      );
    });

    it("refuses to present the label once another workflow tab is active", async () => {
      const ctx = await resumeReady({ switchedTab: true });
      await ctx.nle.nleResumeSequence();
      expect(ctx.actions.resumeManagedSerialSequence).not.toHaveBeenCalled();
      expect(ctx.session.nleWorkspace.sequence.failure).toBe(
        "canvas_revalidation_unavailable",
      );
    });
  });

  it.each([
    ["succeeded", "finished"],
    ["cancelled", "cancelled"],
    ["paused_failure", "failed"],
    ["paused_unknown_ownership", "paused_unknown_ownership"],
  ] as const)(
    "retains %s when the parent settles during detach",
    async (parentState, ui) => {
      const ctx = subject();
      ctx.expand();
      await planThroughImport(ctx);
      await ctx.nle.nleRequestReadiness();
      await ctx.nle.nleStartSequence();
      ctx.actions.detachManagedSerialSequence.mockImplementationOnce(
        async () => {
          Object.assign(ctx.snapshot, { attached: false, parentState });
        },
      );
      await ctx.nle.nleDetachSequence();
      expect(ctx.session.nleWorkspace.sequence.ui).toBe(ui);
      expect(ctx.session.nleWorkspace.sequence.busy).toBe(false);
    },
  );

  it("adopts a completed runner after its exact recovery pointer is cleared", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    Object.assign(ctx.snapshot, { parentState: "succeeded", attached: false });
    ctx.setPointer(undefined);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("finished");
    // The pointer is gone, so the final rows are asked for once, with the read authority the run
    // held. This read replaces the earlier rule that no read follows a cleared pointer.
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(1);
    expect(ctx.sequenceRead.mock.calls[0]!.slice(0, 3)).toEqual([
      "parent.1",
      fp("f"),
      undefined,
    ]);
  });

  it("reads the Production projection once when the sequence finishes, so assembly reflects it", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    const readsBefore = ctx.runProductionIntent.mock.calls.length;
    Object.assign(ctx.snapshot, { parentState: "succeeded", attached: false });
    ctx.setPointer(undefined);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("finished");
    expect(ctx.runProductionIntent.mock.calls.slice(readsBefore)).toEqual([
      [{ action: "read_projection" }],
    ]);
    // Staying finished is not another transition.
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.runProductionIntent.mock.calls.length).toBe(readsBefore + 1);
  });

  it.each([
    ["waiting_for_current_child", "current_segment_still_owned"],
    ["artifact_authority_unavailable", "paused_unknown_ownership"],
    ["terminal_reconciled", "current_segment_completed"],
    ["expired", "recovery_unavailable_or_expired"],
  ] as const)("maps reattach disposition %s to %s", async (disposition, ui) => {
    const ctx = subject();
    ctx.setPointer({
      parentSequenceId: "parent.9",
      readAuthorityFingerprint: fp("f"),
    });
    (
      ctx.actions.reattachManagedSerialSequence as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      disposition,
      parentState: "paused_client_absent",
    });
    await ctx.nle.nleReattachSequence();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe(ui);
    expect(ctx.session.nleWorkspace.sequence.busy).toBe(false);
  });

  it("does not offer a new start while a failed sequence is still paused", async () => {
    // B-M1605-SEQ-02: a paused failed parent keeps its runner, so Start could only answer
    // already_started. Retry the failed segment or cancel the sequence first.
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    Object.assign(ctx.snapshot, {
      attached: false,
      parentState: "paused_failure",
    });
    await ctx.nle.nleRefreshSequenceProjection();
    ctx.setPointer(undefined);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("failed");
    expect(ctx.nle.nleSequenceStartable()).toBe(false);
    await ctx.nle.nleCancelSequence();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("cancelled");
    expect(ctx.nle.nleSequenceStartable()).toBe(true);
  });

  it("cancels through the runner and never while busy or idle", async () => {
    const ctx = subject();
    await ctx.nle.nleCancelSequence();
    expect(ctx.actions.cancelManagedSerialSequence).not.toHaveBeenCalled();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    await ctx.nle.nleCancelSequence();
    expect(ctx.actions.cancelManagedSerialSequence).toHaveBeenCalledTimes(1);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("cancelled");
  });

  it("M26-82: a cancelled sequence is terminal: one projection read, no polling, no second cancel", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    const readsBefore = ctx.runProductionIntent.mock.calls.length;
    await ctx.nle.nleCancelSequence();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("cancelled");
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    expect(ctx.session.nleWorkspace.sequence.polling).toBe(false);
    const sequenceReads = ctx.sequenceRead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(sequenceReads);
    // The read that brings selection and Assemble back after a run.
    expect(ctx.runProductionIntent.mock.calls.slice(readsBefore)).toEqual([
      [{ action: "read_projection" }],
    ]);
    await ctx.nle.nleCancelSequence();
    expect(ctx.actions.cancelManagedSerialSequence).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["cancelled", "cancelled"],
    ["succeeded", "finished"],
  ] as const)(
    "M26-82: a reattach to a %s parent reads %s",
    async (parentState, ui) => {
      expect(reattachUi({ disposition: "current", parentState })).toBe(ui);
      const ctx = subject();
      ctx.expand();
      ctx.setPointer({
        parentSequenceId: "parent.9",
        readAuthorityFingerprint: fp("f"),
      });
      (
        ctx.actions.reattachManagedSerialSequence as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({ disposition: "current", parentState });
      await ctx.nle.nleReattachSequence();
      expect(ctx.session.nleWorkspace.sequence.ui).toBe(ui);
    },
  );

  it("offers assembly actions only when Production allows them", async () => {
    const ctx = subject();
    await ctx.nle.nleAssembly("assemble_sequence");
    expect(ctx.runProductionIntent).not.toHaveBeenCalled();
  });

  it("forwards the chosen output profile with assembly only", async () => {
    const ctx = subject();
    ctx.session.productionState = {
      status: "ready",
      projection: {
        ...productionProjection(),
        allowedActions: [
          ...productionProjection().allowedActions,
          "assemble_sequence",
          "retry_assembly",
        ],
      },
    };
    await ctx.nle.nleAssembly(
      "assemble_sequence",
      "legacy_av_30fps_48khz_stereo",
    );
    expect(ctx.runProductionIntent).toHaveBeenLastCalledWith({
      action: "assemble_sequence",
      outputProfileId: "legacy_av_30fps_48khz_stereo",
    });
    await ctx.nle.nleAssembly("assemble_sequence");
    expect(ctx.runProductionIntent).toHaveBeenLastCalledWith({
      action: "assemble_sequence",
    });
    // A retry keeps the failed job's profile on the server; the client never sends one.
    await ctx.nle.nleAssembly("retry_assembly", "h3_native_av_v1");
    expect(ctx.runProductionIntent).toHaveBeenLastCalledWith({
      action: "retry_assembly",
    });
  });
});

// . Start decides the generation acceleration ONCE for the whole managed sequence, from the
// stored setting and what the host says about each family the approved plan uses. The decision
// goes into the authorization; children never read the live setting. A fallback never blocks.
describe("M26-23 generation acceleration decided at Start", () => {
  type Steps = Readonly<{
    fastGeneration: boolean;
    normalSteps: number;
    lightningSteps: Readonly<{
      image_to_video: number;
      reference_to_video: number;
    }>;
  }>;
  const stepsOf = (over: Partial<Steps> = {}): Steps => ({
    fastGeneration: true,
    normalSteps: 20,
    lightningSteps: { image_to_video: 8, reference_to_video: 8 },
    ...over,
  });
  const adapterOf = (settings: Steps) => {
    const value = {
      enabled: settings.fastGeneration,
      steps: settings.lightningSteps.image_to_video,
    };
    const read = vi.fn(() => value);
    const readSteps = vi.fn(() => settings);
    const adapter = {
      read,
      readSteps,
      getSnapshot: () => ({ status: "ready", pending: false, ...value }),
      subscribe: () => () => undefined,
      write: async () => true,
      dispose: () => undefined,
    };
    return { adapter, read, readSteps };
  };
  function proposedWithModes(
    modes: string[],
    execution?: Record<string, unknown>,
  ) {
    const base = proposedProjection();
    const proposal = base.proposal as unknown as {
      segments: Record<string, unknown>[];
    };
    return planningProjection({
      admission_id: "admission_owned",
      proposal: {
        ...proposal,
        ...(execution === undefined ? {} : { execution }),
        segments: modes.map((task_mode, index) => ({
          ...proposal.segments[0]!,
          segment_id: `segment_${index + 1}`,
          ordinal: index + 1,
          task_mode,
        })),
      },
    });
  }
  async function readyToStart(
    ctx: ReturnType<typeof subject>,
    modes: string[] = ["t2va", "t2va"],
    execution?: Record<string, unknown>,
  ) {
    ctx.expand();
    ctx.planningSend
      .mockResolvedValueOnce(planningProjection())
      .mockResolvedValueOnce(
        planningProjection({ admission_id: "admission_owned" }),
      )
      .mockResolvedValueOnce(proposedWithModes(modes, execution))
      .mockResolvedValueOnce(
        plan() as unknown as ReturnType<typeof planningProjection>,
      );
    await ctx.nle.nlePrepareContext();
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await ctx.nle.nlePropose();
    await ctx.nle.nleApproveAndImportPlan();
    await ctx.nle.nleRequestReadiness();
  }
  const startedIntent = (ctx: ReturnType<typeof subject>) =>
    (ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as {
      authorization: { generation_acceleration: unknown };
    };
  const started = (ctx: ReturnType<typeof subject>) =>
    startedIntent(ctx).authorization.generation_acceleration;
  const decision = (ctx: ReturnType<typeof subject>) =>
    (
      ctx.session.nleWorkspace.sequence as {
        fastGeneration?: unknown;
      }
    ).fastGeneration;
  const asked = (ctx: ReturnType<typeof subject>) =>
    ctx.fastGenerationFamily.mock.calls.map((call) => call[0]).sort();
  const image = (mode: "lightning" | "standard", steps: number) => ({
    image_to_video: { mode, steps },
  });

  it("defaults to lightning at eight steps, asks the host once per mode, and reads the settings once", async () => {
    const ctx = subject();
    await readyToStart(ctx, ["t2va", "i2va", "t2va"]);
    await ctx.nle.nleStartSequence();
    expect(asked(ctx)).toEqual(["i2va", "t2va"]);
    expect(started(ctx)).toEqual(image("lightning", 8));
    expect(decision(ctx)).toEqual({
      acceleration: image("lightning", 8),
      notices: {},
    });
  });

  it("carries the group's stored count and reads the live settings exactly once", async () => {
    const ctx = subject();
    const { adapter, read, readSteps } = adapterOf(
      stepsOf({
        lightningSteps: { image_to_video: 4, reference_to_video: 12 },
      }),
    );
    ctx.session.fastGenerationSettingsAdapter = adapter as never;
    await readyToStart(ctx);
    // The proposal reads the settings once, for the reference route's own request, and nothing
    // else in planning may read them. Then Start decides from one read of its own.
    expect(readSteps).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    readSteps.mockClear();
    await ctx.nle.nleStartSequence();
    expect(started(ctx)).toEqual(image("lightning", 4));
    expect(readSteps).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it("runs the normal-mode count, with no notice and no host question, when the setting is off", async () => {
    const ctx = subject();
    ctx.session.fastGenerationSettingsAdapter = adapterOf(
      stepsOf({ fastGeneration: false, normalSteps: 30 }),
    ).adapter as never;
    await readyToStart(ctx);
    await ctx.nle.nleStartSequence();
    expect(ctx.fastGenerationFamily).not.toHaveBeenCalled();
    expect(started(ctx)).toEqual(image("standard", 30));
    expect(decision(ctx)).toEqual({
      acceleration: image("standard", 30),
      notices: {},
    });
  });

  it("gives each group of a mixed plan its own count", async () => {
    const ctx = subject();
    ctx.session.fastGenerationSettingsAdapter = adapterOf(
      stepsOf({
        lightningSteps: { image_to_video: 4, reference_to_video: 12 },
      }),
    ).adapter as never;
    await readyToStart(ctx, ["i2va", "ref2va"]);
    await ctx.nle.nleStartSequence();
    expect(started(ctx)).toEqual({
      image_to_video: { mode: "lightning", steps: 4 },
      reference_to_video: { mode: "lightning", steps: 12 },
    });
  });

  it("leaves the other group on Lightning when one group's LoRA is missing", async () => {
    const ctx = subject();
    ctx.fastGenerationFamily.mockImplementation(async (mode) => ({
      turbo: mode === "ref2va" ? "absent" : "present",
      hasSwitch: true,
    }));
    await readyToStart(ctx, ["i2va", "ref2va"]);
    await ctx.nle.nleStartSequence();
    expect(decision(ctx)).toEqual({
      acceleration: {
        image_to_video: { mode: "lightning", steps: 8 },
        reference_to_video: { mode: "standard", steps: 20 },
      },
      notices: { reference_to_video: "fast_generation_lora_missing" },
    });
  });

  it("asks about and authorizes the reference group only for a film on its reference card", async () => {
    // The proposal keeps its text segments; every one of them runs as Ref2VA.
    const ctx = subject();
    await readyToStart(ctx, ["t2va", "t2va"], { card: { state: "ready" } });
    await ctx.nle.nleStartSequence();
    expect(asked(ctx)).toEqual(["ref2va"]);
    expect(started(ctx)).toEqual({
      reference_to_video: { mode: "lightning", steps: 8 },
    });
  });

  it.each([
    [
      "the turbo LoRA is missing",
      { turbo: "absent", hasSwitch: true },
      "fast_generation_lora_missing",
    ],
    [
      "the template has no switch",
      { turbo: "present", hasSwitch: false },
      "fast_generation_unavailable",
    ],
  ] as const)(
    "falls back to standard and still starts when %s",
    async (_title, family, notice) => {
      const ctx = subject();
      ctx.fastGenerationFamily.mockResolvedValue(family);
      await readyToStart(ctx);
      await ctx.nle.nleStartSequence();
      expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledTimes(1);
      expect(started(ctx)).toEqual(image("standard", 20));
      expect(decision(ctx)).toEqual({
        acceleration: image("standard", 20),
        notices: { image_to_video: notice },
      });
    },
  );

  it("reads a profile that has not been read yet as no verdict and starts lightning", async () => {
    const ctx = subject();
    ctx.fastGenerationFamily.mockResolvedValue({
      turbo: undefined,
      hasSwitch: true,
    });
    await readyToStart(ctx);
    await ctx.nle.nleStartSequence();
    expect(started(ctx)).toEqual(image("lightning", 8));
  });

  it("falls back to standard for the whole group when any one of its modes cannot run fast", async () => {
    const ctx = subject();
    ctx.fastGenerationFamily.mockImplementation(async (mode) => ({
      turbo: "present",
      hasSwitch: mode !== "i2va",
    }));
    await readyToStart(ctx, ["t2va", "i2va"]);
    await ctx.nle.nleStartSequence();
    expect(decision(ctx)).toEqual({
      acceleration: image("standard", 20),
      notices: { image_to_video: "fast_generation_unavailable" },
    });
  });

  it("treats a host question that fails as unavailable and still starts", async () => {
    const ctx = subject();
    ctx.fastGenerationFamily.mockRejectedValue(new Error("host down"));
    await readyToStart(ctx);
    await ctx.nle.nleStartSequence();
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledTimes(1);
    expect(decision(ctx)).toEqual({
      acceleration: image("standard", 20),
      notices: { image_to_video: "fast_generation_unavailable" },
    });
  });

  it("starts a second Start click only once while the host is still being asked", async () => {
    const ctx = subject();
    let release: (value: { turbo: "present"; hasSwitch: true }) => void = () =>
      undefined;
    ctx.fastGenerationFamily.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await readyToStart(ctx);
    const first = ctx.nle.nleStartSequence();
    const second = ctx.nle.nleStartSequence();
    release({ turbo: "present", hasSwitch: true });
    await Promise.all([first, second]);
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledTimes(1);
  });

  it("does not start a plan that a material edit dropped while the host was being asked", async () => {
    const ctx = subject();
    let release: (value: { turbo: "present"; hasSwitch: true }) => void = () =>
      undefined;
    ctx.fastGenerationFamily.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await readyToStart(ctx);
    const pending = ctx.nle.nleStartSequence();
    ctx.nle.nleSetTargetSeconds(30);
    release({ turbo: "present", hasSwitch: true });
    await pending;
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("idle");
    expect(ctx.session.nleWorkspace.sequence.busy).toBe(false);
  });

  it("clears the previous decision when a new Start begins", async () => {
    const ctx = subject();
    await readyToStart(ctx);
    await ctx.nle.nleStartSequence();
    expect(decision(ctx)).not.toBeNull();
    ctx.session.nleWorkspace = Object.freeze({
      ...ctx.session.nleWorkspace,
      sequence: Object.freeze({
        ...ctx.session.nleWorkspace.sequence,
        ui: "finished" as const,
      }),
    });
    ctx.session.fastGenerationSettingsAdapter = adapterOf(
      stepsOf({ fastGeneration: false }),
    ).adapter as never;
    await ctx.nle.nleStartSequence();
    expect(decision(ctx)).toEqual({
      acceleration: image("standard", 20),
      notices: {},
    });
  });
});

//  (F2): the Production projection decides whether selection and the manual edits are
// offered, and the runner never touches it. So the pane reads it once on each transition into a
// state where that changes: a run entering (`detach_ready`), each prompt ending in a live run
// (`attached_current_child`), and a run ending in `idle`, `finished` or `failed`.
describe("Production re-reads around a managed run", () => {
  const reads = (ctx: ReturnType<typeof subject>) =>
    ctx.runProductionIntent.mock.calls.filter(
      ([intent]) => intent.action === "read_projection",
    ).length;
  const offerSelectionOnRead = (ctx: ReturnType<typeof subject>) =>
    ctx.runProductionIntent.mockImplementation(async (intent) => {
      if (intent.action === "read_projection")
        ctx.session.productionState = {
          status: "ready",
          projection: productionProjection(),
        };
    });
  const withholdSelectionOnRead = (ctx: ReturnType<typeof subject>) =>
    ctx.runProductionIntent.mockImplementation(async (intent) => {
      if (intent.action === "read_projection")
        ctx.session.productionState = {
          status: "ready",
          projection: productionProjection(fp("a"), {
            allowed_actions: ["read_projection", "release_workspace"],
          }),
        };
    });
  const offered = (ctx: ReturnType<typeof subject>) =>
    "projection" in ctx.session.productionState &&
    ctx.session.productionState.projection?.allowedActions.includes(
      "set_selection",
    ) === true;

  it("reads once when a run enters, once when a prompt ends and once when it fails, never on a repeated patch", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    const before = reads(ctx);
    withholdSelectionOnRead(ctx);
    await ctx.nle.nleStartSequence();
    // The start queues child 1's prompt, so the run enters as detach_ready, and that read already
    // withholds selection, with no reload (G11, revision 4).
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("detach_ready");
    expect(reads(ctx)).toBe(before + 1);
    expect(offered(ctx)).toBe(false);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(reads(ctx)).toBe(before + 1);
    // Child 1's prompt ends: attached_current_child reads once more.
    Object.assign(ctx.snapshot, { activeQueuePromptId: null });
    // The fixture's read answers 304 by default, which keeps the last state; this read is new.
    ctx.sequenceRead.mockResolvedValueOnce({
      status: 200,
      etag: '"accepted"',
      projection: {
        parentSequenceId: "parent.1",
        state: "active",
        activeSegmentId: "segment.one",
        revision: 3,
      },
    } as never);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("attached_current_child");
    expect(reads(ctx)).toBe(before + 2);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(reads(ctx)).toBe(before + 2);
    offerSelectionOnRead(ctx);
    Object.assign(ctx.snapshot, {
      attached: false,
      parentState: "paused_failure",
    });
    await ctx.nle.nleRefreshSequenceProjection();
    ctx.setPointer(undefined);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("failed");
    expect(reads(ctx)).toBe(before + 3);
    expect(offered(ctx)).toBe(true);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(reads(ctx)).toBe(before + 3);
  });

  it("offers selection again after a cancel, with no reload", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    const before = reads(ctx);
    offerSelectionOnRead(ctx);
    await ctx.nle.nleCancelSequence();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("cancelled");
    expect(reads(ctx)).toBe(before + 1);
    expect(offered(ctx)).toBe(true);
  });

  it("re-reads when a start ends in idle, so selection is offered with no reload", async () => {
    const ctx = subject();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    const fixture = existingManagedHostGraphFixture({
      task_mode: "i2va",
      first_frame_source: "9",
      user_intent: "synthetic",
      duration_milliseconds: 8_000,
      frame_count: 192,
    });
    const shellId = Object.entries(fixture.compiled.output).find(
      ([, value]) =>
        (value as { class_type?: string }).class_type ===
        H3_NODE_TYPES.productShell,
    )![0];
    const projection = (ctx.session.workspaceState as { projection: object })
      .projection;
    Object.assign(projection, {
      task_mode: "i2va",
      correlation: { execution_node_id: shellId },
      reference_candidates: [{ asset_id: "first_frame_1", kind: "image" }],
    });
    const graphToPrompt = vi.fn(async () => fixture.compiled);
    Object.assign(ctx.deps, {
      app: { graph: { serialize: () => fixture.workflow }, graphToPrompt },
    });
    ctx.deps.inputGeometryClient = {
      observe: vi.fn().mockRejectedValue(new Error("synthetic unavailable")),
    };
    const before = reads(ctx);
    offerSelectionOnRead(ctx);
    await generate(ctx);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("idle");
    expect(reads(ctx)).toBe(before + 1);
    expect(offered(ctx)).toBe(true);
  });
});

describe("a text-only film that runs on its reference card", () => {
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
  const proposalOf = (state: "pending" | "ready", extra: object = {}) => {
    const base = proposedProjection().proposal as unknown as object;
    return { ...base, execution: execution(state), ...extra };
  };
  const projectionOf = (revision: number, proposal: object) =>
    planningProjection({
      admission_id: "admission_owned",
      planning_revision: revision,
      proposal,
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

  function film(
    options: {
      // The host refuses every still, or only the first one.
      rejected?: boolean | "once";
      joins?: "continuous" | "cuts";
      // The task mode of the Context the plan is made from.
      mode?: string;
      // The first import is refused, as a dropped connection or a busy host would refuse it.
      importFailsOnce?: boolean;
    } = {},
  ) {
    const ctx = subject();
    ctx.expand();
    Object.assign(
      (ctx.session.workspaceState as { projection: object }).projection,
      { task_mode: options.mode ?? "t2va" },
    );
    let imports = 0;
    let queued = 0;
    const actions: [string, Record<string, unknown>][] = [];
    ctx.planningSend.mockImplementation((async (
      _id: string,
      action: string,
      payload: Record<string, unknown>,
    ) => {
      actions.push([action, payload]);
      switch (action) {
        case "propose":
          return projectionOf(2, proposalOf("pending"));
        case "begin_reference_still":
          return projectionOf(
            3,
            proposalOf("pending", { still_run: stillMembers.still_run }),
          );
        case "complete_reference_still":
          return projectionOf(
            4,
            proposalOf("ready", { card_file: stillMembers.card_file }),
          );
        case "cancel_reference_still":
          return projectionOf(4, proposalOf("pending"));
        case "import_plan":
          imports += 1;
          if (options.importFailsOnce && imports === 1)
            throw Object.assign(new Error("busy"), { status: 503 });
          return plan();
        case "admit_storyboard":
          return planningProjection({
            admission_id: "admission_owned",
            segment_joins: options.joins ?? "continuous",
          });
        default:
          return planningProjection({
            segment_joins: options.joins ?? "continuous",
          });
      }
    }) as never);
    const queuePrompt = vi.fn(async () => {
      queued += 1;
      return options.rejected === true ||
        (options.rejected === "once" && queued === 1)
        ? Promise.reject(
            Object.assign(new Error("bad"), {
              status: 400,
              response: {
                error: { type: "prompt_outputs_failed_validation" },
                node_errors: {},
              },
            }),
          )
        : {
            prompt_id: "12345678-1234-4234-8234-123456789abc",
            number: 1,
            node_errors: {},
          };
    });
    Object.assign(ctx.deps.api as object, { queuePrompt });
    const referenceRoute = vi.fn(async () => ({
      route: "reference" as const,
      request: asked,
      assets,
    }));
    Object.assign(ctx.deps.appModeController as object, { referenceRoute });
    ctx.deps.comfyPromptHistoryClient = {
      readSavedImage: vi.fn(async () => ({
        promptId: "12345678-1234-4234-8234-123456789abc",
        disposition: "succeeded",
        image: { filename: "still_00001_.png", subfolder: "x" },
      })),
    };
    const observe = vi.fn(async () => imageReceipt());
    ctx.deps.inputGeometryClient = { observe };
    return { ctx, actions, queuePrompt, referenceRoute, observe };
  }
  const names = (actions: [string, unknown][]) => actions.map(([name]) => name);

  async function planned(ctx: ReturnType<typeof subject>) {
    await ctx.nle.nlePrepareContext();
    await ctx.nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await ctx.nle.nlePropose();
  }

  it("asks for the route at the proposal and keeps the plan as it was told", async () => {
    const { ctx, actions, referenceRoute } = film();
    await planned(ctx);
    expect(referenceRoute).toHaveBeenCalledTimes(1);
    const propose = actions.find(([name]) => name === "propose")!;
    expect(propose[1].reference_route).toEqual(asked);
  });

  // The user's own line about the subject of the picture (the plan's Part B). The wire and the
  // field have their own tests; these read it through the session, as a user reaches it.
  describe("the subject line of the reference picture", () => {
    const proposeOf = (actions: [string, Record<string, unknown>][]) =>
      actions.filter(([name]) => name === "propose").map(([, body]) => body);

    it("sends the trimmed text inside the route, and the picture still adopts", async () => {
      const { ctx, actions } = film();
      ctx.nle.nleSetReferenceSubject("  A tall woman with grey hair  ");
      await planned(ctx);
      expect(proposeOf(actions)[0]!.reference_route).toEqual({
        ...asked,
        subject_text: "A tall woman with grey hair",
      });
      // The picture is made against the host's own files; the text is no file of the host.
      await ctx.nle.nleApproveAndImportPlan();
      expect(names(actions).slice(-3)).toEqual([
        "begin_reference_still",
        "complete_reference_still",
        "import_plan",
      ]);
    });

    it.each([undefined, "", "   ", "\n"])(
      "sends today's request, byte for byte, for an empty field %j",
      async (typed) => {
        const { ctx, actions } = film();
        if (typed !== undefined) ctx.nle.nleSetReferenceSubject(typed);
        await planned(ctx);
        const route = proposeOf(actions)[0]!.reference_route;
        expect(route).toStrictEqual(asked);
        expect(JSON.stringify(route)).toBe(JSON.stringify(asked));
      },
    );

    it("is never sent with a plan of cuts", async () => {
      const { ctx, actions } = film({ joins: "cuts" });
      ctx.nle.nleSetReferenceSubject("A tall woman");
      await planned(ctx);
      expect(proposeOf(actions)[0]).not.toHaveProperty("reference_route");
    });

    it("is never sent with a Ref2VA plan, which runs on the user's own references", async () => {
      const { ctx, actions } = film({ mode: "ref2va" });
      ctx.nle.nleSetReferenceSubject("A tall woman");
      await planned(ctx);
      expect(proposeOf(actions)[0]!.reference_route).toEqual({
        origin: "user_references",
      });
    });

    it("is hidden while the reference-picture choice is off, kept in the session, and sent again once the choice is on", async () => {
      // Gate A1-1 of the picture-choice plan, amendment 1: with the choice off no picture is made and
      // the line is never sent, so a visible field would tell the user something false.
      const { ctx, actions } = film();
      const FIELD = '[data-h3-nle-control="planning.reference_subject"]';
      const sectionOf = () =>
        createElement(NlePlanningSection, {
          locale: "en",
          planning: ctx.session.nleWorkspace.planning,
          readiness: initialNleReadinessState,
          workspaceFingerprint: fp("a"),
          enabled: true,
          actions: {
            ...spyActions(),
            setSegmentJoins: vi.fn(),
            setReferencePicture: vi.fn(),
            setReferenceSubject: vi.fn(),
          } as never,
          contextTaskMode: "t2va",
        });
      const view = render(sectionOf());
      const field = () => view.container.querySelector<HTMLInputElement>(FIELD);

      // 1. The choice off: the field is absent.
      ctx.nle.nleSetReferencePicture(false);
      view.rerender(sectionOf());
      expect(field()).toBeNull();

      // 2. Typed with the choice on, then off: absent again, and the proposal carries no subject.
      ctx.nle.nleSetReferencePicture(true);
      ctx.nle.nleSetReferenceSubject("A tall woman");
      view.rerender(sectionOf());
      expect(field()!.value).toBe("A tall woman");
      ctx.nle.nleSetReferencePicture(false);
      view.rerender(sectionOf());
      expect(field()).toBeNull();
      expect(ctx.session.nleWorkspace.planning.referenceSubject).toBe(
        "A tall woman",
      );
      await planned(ctx);
      const off = actions.filter(([name]) => name === "propose")[0]![1];
      expect(off).not.toHaveProperty("reference_route");
      expect(JSON.stringify(off)).not.toContain("subject_text");

      // 3. On again: the field shows the kept text and the next proposal sends it.
      ctx.nle.nleSetReferencePicture(true);
      view.rerender(sectionOf());
      expect(field()!.value).toBe("A tall woman");
      await planned(ctx);
      const on = actions.filter(([name]) => name === "propose")[1]![1];
      expect(on.reference_route).toEqual({
        ...asked,
        subject_text: "A tall woman",
      });
      view.unmount();
    });

    it("keeps what was typed when the join setting changes", () => {
      const { ctx } = film();
      ctx.nle.nleSetReferenceSubject("A tall woman");
      ctx.nle.nleSetSegmentJoins("cuts");
      expect(ctx.session.nleWorkspace.planning.referenceSubject).toBe(
        "A tall woman",
      );
    });

    it("cleans the typed text and keeps an edge space for the next word", () => {
      const { ctx } = film();
      ctx.nle.nleSetReferenceSubject("A tall\nwoman ");
      expect(ctx.session.nleWorkspace.planning.referenceSubject).toBe(
        "A tall woman ",
      );
    });

    it("returns a proposed plan to the proposal step when the text changes, and proposes again with the new text", async () => {
      const { ctx, actions } = film();
      ctx.nle.nleSetReferenceSubject("A tall woman");
      await planned(ctx);
      expect(ctx.session.nleWorkspace.planning.status).toBe("proposed");
      ctx.nle.nleSetReferenceSubject("A short man");
      const after = ctx.session.nleWorkspace.planning;
      // The same invalidation a reviewed row edit makes: the proposal is spent, the admission stays.
      expect(after.status).toBe("prepared");
      expect(after.plan).toBeNull();
      expect(after.cutBoundaries).toEqual([]);
      expect(after.projection?.admission_id).toBe("admission_owned");
      await ctx.nle.nlePropose();
      expect(
        (proposeOf(actions)[1]!.reference_route as { subject_text: string })
          .subject_text,
      ).toBe("A short man");
    });

    it("also returns the plan to the proposal step when the text is cleared", async () => {
      const { ctx, actions } = film();
      ctx.nle.nleSetReferenceSubject("A tall woman");
      await planned(ctx);
      ctx.nle.nleSetReferenceSubject("");
      expect(ctx.session.nleWorkspace.planning.status).toBe("prepared");
      await ctx.nle.nlePropose();
      expect(proposeOf(actions)[1]!.reference_route).toStrictEqual(asked);
    });

    it("leaves the proposal alone when only an edge space changes", async () => {
      const { ctx } = film();
      ctx.nle.nleSetReferenceSubject("A tall woman");
      await planned(ctx);
      const before = ctx.session.nleWorkspace.planning;
      ctx.nle.nleSetReferenceSubject("A tall woman ");
      const after = ctx.session.nleWorkspace.planning;
      expect(after.status).toBe("proposed");
      expect(after.plan).toBe(before.plan);
      expect(after.referenceSubject).toBe("A tall woman ");
      // The same text again changes nothing at all.
      ctx.nle.nleSetReferenceSubject("A tall woman ");
      expect(ctx.session.nleWorkspace.planning).toBe(after);
    });

    it("keeps an imported plan's Production segments when the text changes afterwards", async () => {
      const { ctx } = film();
      ctx.nle.nleSetReferenceSubject("A tall woman");
      await planned(ctx);
      await ctx.nle.nleApproveAndImportPlan();
      const imported = ctx.session.productionState;
      ctx.nle.nleSetReferenceSubject("A short man");
      expect(ctx.session.nleWorkspace.planning.status).toBe("prepared");
      expect(ctx.session.productionState).toBe(imported);
    });
  });

  it("makes the still before the import and imports the revision that adopted it", async () => {
    const { ctx, actions, queuePrompt } = film();
    await planned(ctx);
    await ctx.nle.nleApproveAndImportPlan();
    expect(names(actions).slice(-3)).toEqual([
      "begin_reference_still",
      "complete_reference_still",
      "import_plan",
    ]);
    expect(queuePrompt).toHaveBeenCalledTimes(1);
    // The import is made from the revision that adopted the card, not the one that proposed it.
    expect(actions.at(-1)![1].expected_planning_revision).toBe(4);
    expect(
      ctx.session.nleWorkspace.planning.projection?.proposal?.card_file,
    ).toEqual(stillMembers.card_file);
    expect(ctx.session.nleWorkspace.planning.status).toBe("imported");
  });

  it("starts with the card's file bound as the one reference image", async () => {
    const { ctx, observe } = film();
    await planned(ctx);
    await ctx.nle.nleApproveAndImportPlan();
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ locator: stillMembers.card_file.locator }),
    );
    expect(
      ctx.actions.startManagedSerialSequence,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sequenceTaskMode: "ref2va",
        mediaBindings: expect.objectContaining({
          schema: "h3.context.sequence_media_binding_set.v2",
          entries: [
            expect.objectContaining({
              asset_id: "image_1",
              role: "reference",
              locator: stillMembers.card_file.locator,
            }),
          ],
        }),
      }),
      expect.anything(),
    );
  });

  describe("the route the session hands to the child resolver (M26-42 A1)", () => {
    beforeEach(() => {
      vi.mocked(createProductionManagedChildResolver).mockClear();
    });

    it("hands over the reference route when the plan carries an execution descriptor", async () => {
      const { ctx } = film();
      await planned(ctx);
      await ctx.nle.nleApproveAndImportPlan();
      await ctx.nle.nleRequestReadiness();
      await ctx.nle.nleStartSequence();
      expect(routeHandedOver()).toEqual(["reference"]);
    });

    it("hands over the other route when the plan carries none", async () => {
      const ctx = subject();
      ctx.expand();
      await planThroughImport(ctx);
      await ctx.nle.nleRequestReadiness();
      await ctx.nle.nleStartSequence();
      expect(routeHandedOver()).toEqual(["other"]);
    });

    it("hands over an unknown route to a recovered sequence, whatever plan the session holds now", async () => {
      // The recovered film's route is not the route of the plan proposed since the reload:
      // reading it from the proposal would give a recovered reference film the template seed.
      const { ctx } = film();
      await planned(ctx);
      await ctx.nle.nleApproveAndImportPlan();
      await ctx.nle.nleRequestReadiness();
      await ctx.nle.nleStartSequence();
      await ctx.nle.nleDetachSequence();
      vi.mocked(createProductionManagedChildResolver).mockClear();
      expect(
        ctx.session.nleWorkspace.planning.projection?.proposal?.execution,
      ).toBeDefined();
      await ctx.nle.nleReattachSequence();
      expect(routeHandedOver()).toEqual(["unknown"]);
    });
  });

  it("leaves the card pending and imports nothing when the host refuses the still", async () => {
    const { ctx, actions } = film({ rejected: true });
    await planned(ctx);
    await ctx.nle.nleApproveAndImportPlan();
    expect(names(actions).slice(-2)).toEqual([
      "begin_reference_still",
      "cancel_reference_still",
    ]);
    expect(names(actions)).not.toContain("import_plan");
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      status: "error",
      error: "reference_still_queue_rejected",
    });
    expect(
      ctx.session.nleWorkspace.planning.projection?.proposal?.execution?.card
        ?.state,
    ).toBe("pending");
  });

  it("asks nothing for a plan of cuts", async () => {
    const { ctx, actions, referenceRoute } = film({ joins: "cuts" });
    await planned(ctx);
    expect(referenceRoute).not.toHaveBeenCalled();
    expect(actions.find(([name]) => name === "propose")![1]).not.toHaveProperty(
      "reference_route",
    );
  });

  describe("when the user turns the reference picture off", () => {
    // The backend answers a proposal that names no route with a plain plan: no execution member.
    function plainWithoutRoute(
      ctx: ReturnType<typeof subject>,
      actions: [string, Record<string, unknown>][],
    ) {
      const send = ctx.planningSend.getMockImplementation()!;
      ctx.planningSend.mockImplementation((async (
        ...args: Parameters<typeof send>
      ) => {
        const [, action, payload] = args as unknown as [
          string,
          string,
          Record<string, unknown>,
        ];
        if (action === "propose" && !("reference_route" in payload)) {
          actions.push([action, payload]);
          return projectionOf(2, proposedProjection().proposal as never);
        }
        return send(...args);
      }) as never);
    }

    it("asks nothing of the host, sends no route and tells nothing, whatever the host would say", async () => {
      const { ctx, actions, referenceRoute } = film();
      plainWithoutRoute(ctx, actions);
      // A host that would refuse the route shows that the choice is read before the host is asked.
      referenceRoute.mockResolvedValue({
        route: "other",
        reason: "still_node_missing",
      } as never);
      ctx.nle.nleSetReferencePicture(false);
      await planned(ctx);
      expect(referenceRoute).not.toHaveBeenCalled();
      expect(
        actions.find(([name]) => name === "propose")![1],
      ).not.toHaveProperty("reference_route");
      expect(ctx.session.nleWorkspace.planning).toMatchObject({
        status: "proposed",
        referencePicture: false,
        referenceRouteNotice: null,
      });
      expect(
        ctx.session.nleWorkspace.planning.projection?.proposal,
      ).not.toHaveProperty("execution");
    });

    it("imports the plan without making a still", async () => {
      const { ctx, actions, queuePrompt } = film();
      plainWithoutRoute(ctx, actions);
      ctx.nle.nleSetReferencePicture(false);
      await planned(ctx);
      await ctx.nle.nleApproveAndImportPlan();
      expect(names(actions)).not.toContain("begin_reference_still");
      expect(names(actions).slice(-1)).toEqual(["import_plan"]);
      expect(queuePrompt).not.toHaveBeenCalled();
    });

    it("asks for the route again once it is turned back on", async () => {
      const { ctx, actions, referenceRoute } = film();
      ctx.nle.nleSetReferencePicture(false);
      ctx.nle.nleSetReferencePicture(true);
      await planned(ctx);
      expect(referenceRoute).toHaveBeenCalledTimes(1);
      expect(
        actions.find(([name]) => name === "propose")![1].reference_route,
      ).toEqual(asked);
    });

    it("sends a proposal made with the picture back to prepare, so its card plan cannot be imported", async () => {
      const { ctx } = film();
      await planned(ctx);
      expect(
        ctx.session.nleWorkspace.planning.projection?.proposal?.execution,
      ).toBeDefined();
      ctx.nle.nleSetReferencePicture(false);
      expect(ctx.session.nleWorkspace.planning).toMatchObject({
        status: "idle",
        projection: null,
        referencePicture: false,
      });
    });
  });

  // The backend holds the first request that names a route, as it does for a plan it cannot run
  // on one; a refusal carries no body, only its status.
  function holdTheRoute(
    ctx: ReturnType<typeof subject>,
    actions: [string, Record<string, unknown>][],
  ) {
    const send = ctx.planningSend.getMockImplementation()!;
    let held = true;
    ctx.planningSend.mockImplementation((async (
      ...args: Parameters<typeof send>
    ) => {
      const [, action, payload] = args as unknown as [
        string,
        string,
        Record<string, unknown>,
      ];
      if (action === "propose" && held && "reference_route" in payload) {
        held = false;
        actions.push([action, payload]);
        throw Object.assign(new Error("held"), { status: 422 });
      }
      return send(...args);
    }) as never);
  }

  it("proposes again without the route when the backend holds it, and tells why", async () => {
    const { ctx, actions } = film();
    holdTheRoute(ctx, actions);
    await planned(ctx);
    const proposes = actions.filter(([name]) => name === "propose");
    expect(proposes).toHaveLength(2);
    expect(proposes[1]![1]).not.toHaveProperty("reference_route");
    expect(ctx.session.nleWorkspace.planning.status).toBe("proposed");
    expect(ctx.session.nleWorkspace.planning.referenceRouteNotice).toBe(
      "reference_prompt_too_long",
    );
  });

  // The route fallback runs inside the whole-shot guard, so the guard reads only the final refusal.
  describe("a refusal that outlasts the plan without the route", () => {
    const LINE = "<d>[English] Exact line.</d>";
    const reviewed = (seconds: number) => [
      {
        shotId: "shot_1",
        ordinal: 1,
        startMilliseconds: 0,
        endMilliseconds: seconds * 1_000,
        text: `She speaks. ${LINE}`,
        hardBoundary: false,
      },
    ];

    // Admit the reviewed rows, then refuse every proposal with the bare 422 the server gives, so the
    // plan with the route and the plan without it are both refused.
    async function refusedTwice(seconds: number) {
      const { ctx, actions } = film();
      await ctx.nle.nlePrepareContext();
      ctx.nle.nleSetStoryboardRows(reviewed(seconds));
      await ctx.nle.nleAdmitStoryboard("user_reviewed_typed_rows");
      const send = ctx.planningSend.getMockImplementation()!;
      ctx.planningSend.mockImplementation((async (
        ...args: Parameters<typeof send>
      ) => {
        const [, action, payload] = args as unknown as [
          string,
          string,
          Record<string, unknown>,
        ];
        if (action !== "propose") return send(...args);
        actions.push([action, payload]);
        throw Object.assign(new Error("refused"), { status: 422 });
      }) as never);
      await ctx.nle.nlePropose();
      return { ctx, actions };
    }

    it("names the shot that is too long once the plan without the route is refused too", async () => {
      const { ctx, actions } = await refusedTwice(60);
      const proposes = actions.filter(([name]) => name === "propose");
      expect(proposes).toHaveLength(2);
      expect(proposes[0]![1]).toHaveProperty("reference_route");
      expect(proposes[1]![1]).not.toHaveProperty("reference_route");
      expect(ctx.session.nleWorkspace.planning).toMatchObject({
        status: "error",
        error: "planning_whole_shot_too_long",
      });
    });

    it("keeps the ordinary refusal when the reviewed shot fits one segment", async () => {
      const { ctx, actions } = await refusedTwice(10);
      expect(actions.filter(([name]) => name === "propose")).toHaveLength(2);
      expect(ctx.session.nleWorkspace.planning.error).toBe(
        "planning_refused_422",
      );
    });

    // Whatever the admitted rows hold, a plan the backend accepts without the route is a plan: the
    // route's own refusal is never reported as a shot that is too long.
    it("does not read the route's refusal as a long shot when the plan without it is accepted", async () => {
      const { ctx, actions } = film();
      await ctx.nle.nlePrepareContext();
      ctx.nle.nleSetStoryboardRows(reviewed(60));
      await ctx.nle.nleAdmitStoryboard("user_reviewed_typed_rows");
      holdTheRoute(ctx, actions);
      await ctx.nle.nlePropose();
      expect(ctx.session.nleWorkspace.planning.status).toBe("proposed");
      expect(ctx.session.nleWorkspace.planning.error).toBeNull();
    });
  });

  describe("the route follows the mode of the plan", () => {
    const notice = (ctx: ReturnType<typeof subject>) =>
      ctx.session.nleWorkspace.planning.referenceRouteNotice ?? null;

    it.each(["i2va", "fl2va", "l2va"])(
      "asks nothing and tells nothing for a continuous %s plan of two segments",
      async (mode) => {
        const { ctx, actions, referenceRoute } = film({ mode });
        // A host that would give a reason is no business of a plan the route never fits.
        referenceRoute.mockResolvedValue({
          route: "other",
          reason: "still_node_missing",
        } as never);
        await planned(ctx);
        expect(referenceRoute).not.toHaveBeenCalled();
        expect(
          actions.find(([name]) => name === "propose")![1],
        ).not.toHaveProperty("reference_route");
        expect(notice(ctx)).toBeNull();
      },
    );

    it("asks for the user-reference route for a continuous Ref2VA plan, and makes no still", async () => {
      const { ctx, actions, referenceRoute, queuePrompt } = film({
        mode: "ref2va",
      });
      await planned(ctx);
      expect(referenceRoute).not.toHaveBeenCalled();
      expect(
        actions.find(([name]) => name === "propose")![1].reference_route,
      ).toEqual({ origin: "user_references" });
      expect(notice(ctx)).toBeNull();
      expect(queuePrompt).not.toHaveBeenCalled();
    });

    it("asks nothing for a Ref2VA plan of cuts", async () => {
      const { ctx, actions } = film({ mode: "ref2va", joins: "cuts" });
      await planned(ctx);
      expect(
        actions.find(([name]) => name === "propose")![1],
      ).not.toHaveProperty("reference_route");
      expect(notice(ctx)).toBeNull();
    });

    it("keeps a Ref2VA plan as it was when the backend holds the route, and tells nothing of length", async () => {
      const { ctx, actions } = film({ mode: "ref2va" });
      holdTheRoute(ctx, actions);
      await planned(ctx);
      const proposes = actions.filter(([name]) => name === "propose");
      expect(proposes).toHaveLength(2);
      expect(proposes[1]![1]).not.toHaveProperty("reference_route");
      expect(ctx.session.nleWorkspace.planning.status).toBe("proposed");
      expect(notice(ctx)).toBeNull();
    });

    it("tells a text-only plan of one segment nothing, whatever the host would say", async () => {
      const { ctx, referenceRoute } = film();
      referenceRoute.mockResolvedValue({
        route: "other",
        reason: "still_node_missing",
      } as never);
      const send = ctx.planningSend.getMockImplementation()!;
      ctx.planningSend.mockImplementation((async (
        ...args: Parameters<typeof send>
      ) => {
        const answer = (await send(...args)) as unknown as {
          proposal?: { segments: object[] };
        };
        if ((args as unknown as [string, string])[1] === "propose")
          return {
            ...answer,
            proposal: {
              ...answer.proposal,
              segments: answer.proposal!.segments.slice(0, 1),
            },
          };
        return answer;
      }) as never);
      await planned(ctx);
      expect(notice(ctx)).toBeNull();
    });
  });

  it("holds the adopted revision when the import fails once, and retries on it with no second still", async () => {
    const { ctx, actions, queuePrompt } = film({ importFailsOnce: true });
    await planned(ctx);
    await ctx.nle.nleApproveAndImportPlan();
    expect(ctx.session.nleWorkspace.planning).toMatchObject({
      status: "error",
      error: "planning_refused_503",
    });
    // The picture was made and adopted as revision 4; the plan on screen is that one.
    const held = ctx.session.nleWorkspace.planning.projection;
    expect(held?.planning_revision).toBe(4);
    expect(held?.proposal?.execution?.card?.state).toBe("ready");
    await ctx.nle.nleApproveAndImportPlan();
    expect(ctx.session.nleWorkspace.planning.status).toBe("imported");
    expect(
      names(actions).filter((name) => name === "begin_reference_still"),
    ).toHaveLength(1);
    expect(queuePrompt).toHaveBeenCalledTimes(1);
    const imports = actions.filter(([name]) => name === "import_plan");
    expect(imports).toHaveLength(2);
    expect(imports[1]![1].expected_planning_revision).toBe(4);
  });

  it("holds the revision an abandoned run left, so that a retry begins on it", async () => {
    const { ctx, actions } = film({ rejected: "once" });
    await planned(ctx);
    await ctx.nle.nleApproveAndImportPlan();
    expect(ctx.session.nleWorkspace.planning.error).toBe(
      "reference_still_queue_rejected",
    );
    // begin and cancel each moved the revision; the plan on screen is the one after the cancel.
    expect(
      ctx.session.nleWorkspace.planning.projection?.planning_revision,
    ).toBe(4);
    await ctx.nle.nleApproveAndImportPlan();
    const begins = actions.filter(([name]) => name === "begin_reference_still");
    expect(begins).toHaveLength(2);
    expect(begins[1]![1].expected_planning_revision).toBe(4);
    expect(ctx.session.nleWorkspace.planning.status).toBe("imported");
  });
});

describe("a run that went on while the pane was gone", () => {
  // The pane is retained across a view destroy, and no poll runs until something starts one.
  const reopen = (ctx: ReturnType<typeof subject>) => {
    (
      ctx.deps.authoringOutputCapabilityClient as {
        read: ReturnType<typeof vi.fn>;
      }
    ).read.mockResolvedValue(undefined);
    ctx.session.nleWorkspace = Object.freeze({
      ...ctx.session.nleWorkspace,
      surface: Object.freeze({
        ...ctx.session.nleWorkspace.surface,
        status: "opening" as const,
        generation: 1,
      }),
    });
    ctx.nle.nleOverlayMounted(1);
  };

  it("shows the runner's state on reopen and polls again", async () => {
    const ctx = subject();
    Object.assign(ctx.snapshot, {
      attached: true,
      parentSequenceId: "parent.1",
      parentState: "active",
      activeSegmentId: "segment.two",
      activeQueuePromptId: "prompt.2",
    });
    reopen(ctx);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("detach_ready");
    ctx.setPointer({
      parentSequenceId: "parent.1",
      readAuthorityFingerprint: fp("f"),
    });
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS);
    expect(ctx.sequenceRead).toHaveBeenCalled();
    ctx.nle.nleDisposeOverlay();
  });

  it("shows a hold that no backend revision announces", async () => {
    const ctx = subject();
    Object.assign(ctx.snapshot, {
      attached: true,
      parentSequenceId: "parent.1",
      parentState: "active",
      activeSegmentId: "segment.two",
      activeQueuePromptId: "prompt.2",
    });
    ctx.setPointer({
      parentSequenceId: "parent.1",
      readAuthorityFingerprint: fp("f"),
    });
    reopen(ctx);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("detach_ready");

    // The runner holds the next segment; the parent read stays 304.
    Object.assign(ctx.snapshot, {
      activeSegmentId: null,
      activeQueuePromptId: null,
      holdReason: "workflow_not_current",
    });
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("workflow_not_current");
    ctx.nle.nleDisposeOverlay();
  });

  it("starts no poll on open when this page holds no sequence", async () => {
    const ctx = subject();
    reopen(ctx);
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("idle");
    expect(ctx.sequenceRead).not.toHaveBeenCalled();
    ctx.nle.nleDisposeOverlay();
  });

  it("offers Resume on a held run and presents no canvas identity", async () => {
    const ctx = subject();
    Object.assign(ctx.snapshot, {
      attached: true,
      parentSequenceId: "parent.1",
      parentState: "active",
      holdReason: "workflow_not_current",
    });
    reopen(ctx);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("workflow_not_current");
    await ctx.nle.nleResumeSequence();
    expect(
      ctx.actions.resumeManagedSerialSequence,
    ).toHaveBeenCalledExactlyOnceWith(undefined);
    ctx.nle.nleDisposeOverlay();
  });

  // The slot rows come only from a projection the server returned, in real slot states: `running`
  // and `pending` at the start of a 3-segment run, `succeeded` at its end. The chip comes from the
  // runner. These cases drive a run as a user does: read it once, collapse the sidebar, let it end.
  type Subject = ReturnType<typeof subject>;
  const FIRST_ROWS = ["running", "pending", "pending"];
  const FINAL_ROWS = ["succeeded", "succeeded", "succeeded"];
  const answer = (
    state: "active" | "succeeded" | "paused_failure" | "cancelled",
    slots: readonly string[],
    etag: string,
  ) =>
    ({
      status: 200,
      etag,
      projection: {
        schema: "h3.context.managed_sequence_projection.v1",
        parentSequenceId: "parent.1",
        state,
        revision: slots.length,
        etag,
        activeSegmentId: null,
        slots: slots.map((slotState, index) => ({
          segmentId: `segment.${index + 1}`,
          ordinal: index + 1,
          state: slotState,
        })),
      },
    }) as never;
  const rowStates = (ctx: Subject) =>
    ctx.session.nleWorkspace.sequence.projection?.slots.map(
      (slot) => slot.state,
    );
  const current = (ctx: Subject) =>
    sequenceRowsAreCurrent(
      ctx.session.nleWorkspace.sequence.ui,
      ctx.session.nleWorkspace.sequence.projection,
      ctx.session.nleWorkspace.sequence.lastReadFailed,
    );
  const runnerFinishes = (ctx: Subject) => {
    Object.assign(ctx.snapshot, {
      parentState: "succeeded",
      attached: false,
      activeSegmentId: null,
      activeQueuePromptId: null,
    });
    // A run that succeeds clears its recovery pointer.
    ctx.setPointer(undefined);
  };
  /** Starts the run with the view open and reads its rows once, at their first state. */
  const startAndReadOnce = async (ctx: Subject) => {
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    await ctx.nle.nleStartSequence();
    ctx.sequenceRead.mockResolvedValueOnce(
      answer("active", FIRST_ROWS, '"e1"'),
    );
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    expect(rowStates(ctx)).toEqual(FIRST_ROWS);
  };

  it("reads the rows a run ended with when the pane reopens after the run", async () => {
    const ctx = subject();
    await startAndReadOnce(ctx);
    ctx.nle.nleCloseOverlay("explicit_close");
    runnerFinishes(ctx);
    const reads = ctx.sequenceRead.mock.calls.length;
    ctx.sequenceRead.mockResolvedValueOnce(
      answer("succeeded", FINAL_ROWS, '"e9"'),
    );
    reopen(ctx);
    // The chip is the runner's and is right at once; the rows follow the one read.
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("finished");
    await vi.advanceTimersByTimeAsync(1);
    expect(rowStates(ctx)).toEqual(FINAL_ROWS);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("finished");
    expect(current(ctx)).toBe(true);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
    expect(ctx.sequenceRead.mock.calls[reads]!.slice(0, 3)).toEqual([
      "parent.1",
      fp("f"),
      undefined,
    ]);
    // It is the only read: the run is over, nothing polls, and the rows are final.
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
    expect(ctx.session.nleWorkspace.sequence.polling).toBe(false);
    ctx.nle.nleDisposeOverlay();
  });

  it.each([
    [
      "is refused",
      (read: Subject["sequenceRead"]) =>
        read.mockRejectedValueOnce(new Error("refused")),
    ],
    [
      "answers with a sequence that is not over",
      (read: Subject["sequenceRead"]) =>
        read.mockResolvedValueOnce(answer("active", FIRST_ROWS, '"e2"')),
    ],
    [
      "answers that nothing changed",
      (read: Subject["sequenceRead"]) =>
        read.mockResolvedValueOnce({
          status: 304,
          etag: '"e1"',
          projection: null,
        }),
    ],
  ] as const)(
    "keeps the rows as last read, never from the chip, and marks them not current when the read %s",
    async (_cause, arrange) => {
      const ctx = subject();
      await startAndReadOnce(ctx);
      ctx.nle.nleCloseOverlay("explicit_close");
      runnerFinishes(ctx);
      arrange(ctx.sequenceRead);
      reopen(ctx);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.session.nleWorkspace.sequence.ui).toBe("finished");
      expect(rowStates(ctx)).toEqual(FIRST_ROWS);
      expect(current(ctx)).toBe(false);
      // The authority is kept, so an explicit refresh asks once more and the rows can recover.
      ctx.sequenceRead.mockResolvedValueOnce(
        answer("succeeded", FINAL_ROWS, '"e9"'),
      );
      await ctx.nle.nleRefreshSequenceProjection();
      expect(rowStates(ctx)).toEqual(FINAL_ROWS);
      expect(current(ctx)).toBe(true);
      ctx.nle.nleDisposeOverlay();
    },
  );

  it("asks nothing and marks the rows when this page never held the run's read authority", async () => {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    // A start that left no pointer behind: nothing here can ask the server for the final rows.
    (
      ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>
    ).mockImplementationOnce(async () => {
      Object.assign(ctx.snapshot, {
        attached: true,
        parentSequenceId: "parent.1",
        parentState: "running",
        activeSegmentId: "segment.one",
        activeQueuePromptId: "prompt.1",
      });
    });
    await ctx.nle.nleStartSequence();
    ctx.session.nleWorkspace = Object.freeze({
      ...ctx.session.nleWorkspace,
      sequence: Object.freeze({
        ...ctx.session.nleWorkspace.sequence,
        projection: (
          answer("active", FIRST_ROWS, '"e1"') as unknown as {
            projection: never;
          }
        ).projection,
      }),
    });
    runnerFinishes(ctx);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.sequenceRead).not.toHaveBeenCalled();
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("finished");
    expect(rowStates(ctx)).toEqual(FIRST_ROWS);
    expect(current(ctx)).toBe(false);
  });

  it("reads the final rows once when the run ends under an open view, before the chip says finished", async () => {
    const ctx = subject();
    await startAndReadOnce(ctx);
    const reads = ctx.sequenceRead.mock.calls.length;
    // The run ends between two polls and clears its pointer.
    runnerFinishes(ctx);
    let uiAtRead: string | undefined;
    ctx.sequenceRead.mockImplementationOnce(async () => {
      uiAtRead = ctx.session.nleWorkspace.sequence.ui;
      return answer("succeeded", FINAL_ROWS, '"e9"');
    });
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    expect(rowStates(ctx)).toEqual(FINAL_ROWS);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("finished");
    expect(current(ctx)).toBe(true);
    // The rows are read before the chip changes, so no finished chip sits over running rows.
    expect(uiAtRead).not.toBe("finished");
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
    expect(ctx.session.nleWorkspace.sequence.polling).toBe(false);
    ctx.nle.nleDisposeOverlay();
  });

  it("draws the final rows on a panel that stays mounted and open when the run ends under it", async () => {
    const ctx = subject();
    await startAndReadOnce(ctx);
    const bind = () => bindingFixture({ state: ctx.session.nleWorkspace });
    const rendered = render(
      createElement(NleSequencePanel, { binding: bind() }),
    );
    const drawn = () =>
      Array.from(
        rendered.container.querySelectorAll("[data-h3-nle-segment]"),
        (row) => row.getAttribute("data-state"),
      );
    expect(drawn()).toEqual(FIRST_ROWS);
    // The run ends between two polls. The panel is never unmounted and the view never reopens.
    runnerFinishes(ctx);
    ctx.sequenceRead.mockResolvedValueOnce(
      answer("succeeded", FINAL_ROWS, '"e9"'),
    );
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    rendered.rerender(createElement(NleSequencePanel, { binding: bind() }));
    expect(drawn()).toEqual(FINAL_ROWS);
    expect(
      rendered.container
        .querySelector("[data-h3-nle-sequence-ui]")
        ?.getAttribute("data-h3-nle-sequence-ui"),
    ).toBe("finished");
    expect(
      rendered.container.querySelector(
        '[data-h3-nle-status="rows-not-current"]',
      ),
    ).toBeNull();
    rendered.unmount();
    ctx.nle.nleDisposeOverlay();
  });

  it("reads the rows a run paused on a failure with when the pane reopens after it", async () => {
    const ctx = subject();
    await startAndReadOnce(ctx);
    ctx.nle.nleCloseOverlay("explicit_close");
    // The runner stops on a failed segment. A failed run keeps its recovery pointer.
    Object.assign(ctx.snapshot, {
      attached: false,
      parentState: "paused_failure",
      activeSegmentId: null,
      activeQueuePromptId: null,
    });
    const reads = ctx.sequenceRead.mock.calls.length;
    const stopped = ["failed", "pending", "pending"];
    ctx.sequenceRead.mockResolvedValueOnce(
      answer("paused_failure", stopped, '"e5"'),
    );
    reopen(ctx);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("failed");
    await vi.advanceTimersByTimeAsync(1);
    expect(rowStates(ctx)).toEqual(stopped);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("failed");
    // The one read is the ordinary one, with the pointer's authority and the ETag last held.
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
    expect(ctx.sequenceRead.mock.calls[reads]!.slice(0, 3)).toEqual([
      "parent.1",
      fp("f"),
      '"e1"',
    ]);
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
    ctx.nle.nleDisposeOverlay();
  });

  it("marks the rows of a failed run when the read made on reopen fails, and not when the answer is unchanged", async () => {
    const stopped = ["failed", "pending", "pending"];
    const reopenFailed = async (arrange: (ctx: Subject) => void) => {
      const ctx = subject();
      await startAndReadOnce(ctx);
      ctx.nle.nleCloseOverlay("explicit_close");
      Object.assign(ctx.snapshot, {
        attached: false,
        parentState: "paused_failure",
        activeSegmentId: null,
        activeQueuePromptId: null,
      });
      arrange(ctx);
      reopen(ctx);
      await vi.advanceTimersByTimeAsync(1);
      return ctx;
    };
    // The read is refused: the rows stay as read, are marked, and no slot is taken from the chip.
    const refused = await reopenFailed((ctx) =>
      ctx.sequenceRead.mockRejectedValueOnce(new Error("refused")),
    );
    expect(refused.session.nleWorkspace.sequence.ui).toBe("failed");
    expect(rowStates(refused)).toEqual(FIRST_ROWS);
    expect(refused.session.nleWorkspace.sequence.lastReadFailed).toBe(true);
    expect(current(refused)).toBe(false);
    // An explicit refresh reads again; the answer clears the mark and replaces the rows.
    refused.sequenceRead.mockResolvedValueOnce(
      answer("paused_failure", stopped, '"e5"'),
    );
    await refused.nle.nleRefreshSequenceProjection();
    expect(rowStates(refused)).toEqual(stopped);
    expect(current(refused)).toBe(true);
    expect(refused.session.nleWorkspace.sequence.lastReadFailed ?? false).toBe(
      false,
    );
    refused.nle.nleDisposeOverlay();
    // An unchanged answer (304) confirms the rows: nothing is marked.
    const unchanged = await reopenFailed(() => undefined);
    expect(rowStates(unchanged)).toEqual(FIRST_ROWS);
    expect(current(unchanged)).toBe(true);
    expect(
      Object.hasOwn(unchanged.session.nleWorkspace.sequence, "lastReadFailed"),
    ).toBe(false);
    unchanged.nle.nleDisposeOverlay();
  });

  it("drops the held read authority at the next Start", async () => {
    const ctx = subject();
    await startAndReadOnce(ctx);
    ctx.nle.nleCloseOverlay("explicit_close");
    runnerFinishes(ctx);
    // The one read is refused, so the authority is still held for an explicit retry.
    ctx.sequenceRead.mockRejectedValueOnce(new Error("refused"));
    reopen(ctx);
    await vi.advanceTimersByTimeAsync(1);
    const reads = ctx.sequenceRead.mock.calls.length;
    // The next Start leaves no pointer behind, and its run ends at once, under the same parent id.
    (
      ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>
    ).mockImplementationOnce(async () => {
      Object.assign(ctx.snapshot, {
        attached: true,
        parentSequenceId: "parent.1",
        parentState: "running",
        activeSegmentId: "segment.one",
        activeQueuePromptId: "prompt.1",
      });
    });
    await ctx.nle.nleStartSequence();
    runnerFinishes(ctx);
    await ctx.nle.nleRefreshSequenceProjection();
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads);
    ctx.nle.nleDisposeOverlay();
  });

  // A cancelled parent keeps the segment that was running: the server accepts that segment's late
  // artifact and terminal. The chip says "cancelled" at once, and the rows follow the segment's own
  // end, so the pane reads on until nothing is in flight.
  const CANCELLED_ROWS = ["running", "cancelled", "cancelled"];
  const SETTLED_ROWS = ["succeeded", "cancelled", "cancelled"];
  /** Starts a run, reads it once, and cancels it while segment 1 runs. */
  const cancelWhileRunning = async (ctx: Subject) => {
    await startAndReadOnce(ctx);
    ctx.sequenceRead.mockResolvedValueOnce(
      answer("cancelled", CANCELLED_ROWS, '"e2"'),
    );
    await ctx.nle.nleCancelSequence();
  };
  const polling = (ctx: Subject) => ctx.session.nleWorkspace.sequence.polling;

  it("keeps reading a cancelled sequence whose segment is still running, and marks its rows", async () => {
    const ctx = subject();
    await cancelWhileRunning(ctx);
    expect(ctx.session.nleWorkspace.sequence.ui).toBe("cancelled");
    expect(rowStates(ctx)).toEqual(CANCELLED_ROWS);
    expect(current(ctx)).toBe(false);
    expect(polling(ctx)).toBe(true);
    const reads = ctx.sequenceRead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
    expect(polling(ctx)).toBe(true);
    ctx.nle.nleDisposeOverlay();
  });

  it.each([
    ["the runner still holds its pointer", false],
    ["the runner has recorded the end and cleared its pointer", true],
  ] as const)(
    "shows the segment's own end under a cancelled sequence, then stops reading, when %s",
    async (_cause, pointerCleared) => {
      const ctx = subject();
      await cancelWhileRunning(ctx);
      // The first read after the Cancel still finds the segment running; its end comes later. That
      // is what the old rule missed: it stopped reading at this first read.
      await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
      expect(rowStates(ctx)).toEqual(CANCELLED_ROWS);
      expect(polling(ctx)).toBe(true);
      if (pointerCleared) ctx.setPointer(undefined);
      ctx.sequenceRead.mockResolvedValueOnce(
        answer("cancelled", SETTLED_ROWS, '"e3"'),
      );
      const reads = ctx.sequenceRead.mock.calls.length;
      await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
      expect(rowStates(ctx)).toEqual(SETTLED_ROWS);
      expect(ctx.session.nleWorkspace.sequence.ui).toBe("cancelled");
      expect(current(ctx)).toBe(true);
      expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
      // With the pointer gone, the read is the one the run's held authority makes, without an ETag.
      if (pointerCleared)
        expect(ctx.sequenceRead.mock.calls[reads]!.slice(0, 3)).toEqual([
          "parent.1",
          fp("f"),
          undefined,
        ]);
      await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
      expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads + 1);
      expect(polling(ctx)).toBe(false);
      ctx.nle.nleDisposeOverlay();
    },
  );

  it("stops reading a cancelled sequence at the bound, leaves its rows marked, and lets Refresh read again", async () => {
    const ctx = subject();
    await cancelWhileRunning(ctx);
    // The bound runs from the first read after the Cancel, a poll interval or so after it.
    await vi.advanceTimersByTimeAsync(
      NLE_ENDED_SEQUENCE_READ_BOUND_MS - NLE_SEQUENCE_POLL_INTERVAL_MS * 3,
    );
    expect(polling(ctx)).toBe(true);
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 6);
    expect(polling(ctx)).toBe(false);
    expect(rowStates(ctx)).toEqual(CANCELLED_ROWS);
    expect(current(ctx)).toBe(false);
    const reads = ctx.sequenceRead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
    expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads);
    ctx.sequenceRead.mockResolvedValueOnce(
      answer("cancelled", SETTLED_ROWS, '"e3"'),
    );
    await ctx.nle.nleRefreshSequenceProjection();
    expect(rowStates(ctx)).toEqual(SETTLED_ROWS);
    expect(current(ctx)).toBe(true);
    ctx.nle.nleDisposeOverlay();
  });

  it.each([
    ["every slot has ended", ["cancelled", "cancelled", "cancelled"]],
    [
      "a slot waits for the user, not for the host",
      ["unknown_ownership", "cancelled", "cancelled"],
    ],
  ] as const)(
    "treats the rows of a cancelled sequence as final at once, and reads no more, when %s",
    async (_cause, rows) => {
      const ctx = subject();
      await startAndReadOnce(ctx);
      ctx.sequenceRead.mockResolvedValueOnce(answer("cancelled", rows, '"e2"'));
      await ctx.nle.nleCancelSequence();
      expect(ctx.session.nleWorkspace.sequence.ui).toBe("cancelled");
      expect(rowStates(ctx)).toEqual(rows);
      expect(current(ctx)).toBe(true);
      await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS + 1);
      expect(polling(ctx)).toBe(false);
      const reads = ctx.sequenceRead.mock.calls.length;
      await vi.advanceTimersByTimeAsync(NLE_SEQUENCE_POLL_INTERVAL_MS * 3);
      expect(ctx.sequenceRead).toHaveBeenCalledTimes(reads);
      ctx.nle.nleDisposeOverlay();
    },
  );

  it("names the slot states the host still owns, and classifies every state the server can send", () => {
    expect(NLE_IN_FLIGHT_SLOT_STATES).toEqual([
      "bound",
      "submitted",
      "running",
      "artifact_verified",
    ]);
    // A state added to the client's list fails here until it is classified as in flight or not.
    expect(
      managedSequenceSlotStates.filter(
        (state) => !NLE_IN_FLIGHT_SLOT_STATES.includes(state),
      ),
    ).toEqual([
      "pending",
      "eligible",
      "prepared",
      "succeeded",
      "reused",
      "failed",
      "interrupted",
      "cancelled",
      "unknown_ownership",
    ]);
    for (const state of managedSequenceSlotStates) {
      const { projection } = answer(
        "cancelled",
        [state],
        '"e1"',
      ) as unknown as {
        projection: Parameters<typeof projectionRowsAreFinal>[0];
      };
      expect(projectionRowsAreFinal(projection)).toBe(
        !NLE_IN_FLIGHT_SLOT_STATES.includes(state),
      );
    }
  });
});

describe("the question before a longer video replaces the workflow in the tab", () => {
  const filled = { nodes: [{ id: 1, type: "Anything" }], groups: [] };
  const sequence = (ctx: ReturnType<typeof subject>) =>
    ctx.session.nleWorkspace.sequence;
  const ownedReference = {
    nodeIds: ["1"],
    linkIds: [],
    anchorNodeId: "1",
    authoredWidgetNodeIds: [],
  };

  /** Ready for Generate, with `serialize` standing for what the tab holds. */
  async function startable(serialize: () => unknown = () => filled) {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    Object.assign(ctx.deps, { app: { graph: { serialize } } });
    return ctx;
  }

  /** What a page holds when it may resume: the bound label and the accepted owned reference. */
  function bindCanvas(ctx: ReturnType<typeof subject>) {
    const bound = {};
    Object.assign(ctx.deps, {
      app: {
        graph: { serialize: () => structuredClone(filled) },
        extensionManager: {
          workflow: { activeWorkflow: bound, openWorkflows: [bound] },
        },
      },
    });
    ctx.session.acceptedManagedIdentity = {
      ownedReference,
    } as unknown as typeof ctx.session.acceptedManagedIdentity;
    ctx.actions.managedSerialCanvasLabel.mockReturnValue({
      workflowAuthority: bound,
      activeWorkflowFingerprint: fp("1"),
    });
  }

  function show(ctx: ReturnType<typeof subject>, ui: "idle" | "resume_ready") {
    ctx.session.nleWorkspace = Object.freeze({
      ...ctx.session.nleWorkspace,
      sequence: Object.freeze({ ...sequence(ctx), ui }),
    });
  }

  /** A sequence this page never agreed to, as after a reload: it may resume, nothing was asked. */
  function unconsented() {
    const ctx = subject();
    ctx.expand();
    bindCanvas(ctx);
    show(ctx, "resume_ready");
    Object.assign(ctx.snapshot, {
      attached: true,
      parentSequenceId: "parent.1",
      parentState: "paused_client_absent",
    });
    return ctx;
  }

  it("asks before anything is decided, and Cancel leaves it all as it was", async () => {
    const ctx = await startable();
    const started = ctx.nle.nleStartSequence();
    expect(sequence(ctx)).toMatchObject({
      ui: "idle",
      replaceQuestion: true,
      busy: true,
    });
    // A second press while the question is open starts nothing.
    await ctx.nle.nleStartSequence();
    expect(ctx.fastGenerationFamily).not.toHaveBeenCalled();
    ctx.nle.nleAnswerReplaceQuestion(false);
    await started;
    expect(sequence(ctx)).toMatchObject({
      ui: "idle",
      replaceQuestion: false,
      busy: false,
    });
    expect(ctx.fastGenerationFamily).not.toHaveBeenCalled();
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
    // No sequence came of it, so the next press asks again.
    const again = ctx.nle.nleStartSequence();
    expect(sequence(ctx).replaceQuestion).toBe(true);
    ctx.nle.nleAnswerReplaceQuestion(false);
    await again;
  });

  it("starts once the replacement is accepted, and a later retry is covered", async () => {
    const ctx = await startable();
    const started = ctx.nle.nleStartSequence();
    ctx.nle.nleAnswerReplaceQuestion(true);
    await started;
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledOnce();
    ctx.nle.nleAnswerReplaceQuestion(false);
    bindCanvas(ctx);
    await ctx.nle.nleRetrySegment("segment.one");
    expect(sequence(ctx).replaceQuestion).toBeUndefined();
    expect(ctx.actions.retryManagedSerialSequence).toHaveBeenCalledOnce();
  });

  it("starts with the readiness read after the answer, not the one held when the question was asked", async () => {
    const ctx = await startable();
    expect(ctx.readinessSend).toHaveBeenCalledTimes(1);
    const started = ctx.nle.nleStartSequence();
    // The user takes over a minute to decide: the qualification held so far has expired.
    await vi.advanceTimersByTimeAsync(61_000);
    ctx.readinessSend.mockResolvedValueOnce({
      ...readyReadiness(),
      qualification_fingerprint: fp("9"),
    });
    ctx.nle.nleAnswerReplaceQuestion(true);
    await started;
    expect(ctx.readinessSend).toHaveBeenCalledTimes(2);
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledOnce();
    expect(
      (
        (ctx.actions.startManagedSerialSequence as ReturnType<typeof vi.fn>)
          .mock.calls[0]![0] as { qualificationFingerprint: string }
      ).qualificationFingerprint,
    ).toBe(fp("9"));
  });

  it("asks again for the next sequence", async () => {
    const ctx = await startable();
    const started = ctx.nle.nleStartSequence();
    ctx.nle.nleAnswerReplaceQuestion(true);
    await started;
    Object.assign(ctx.snapshot, {
      attached: false,
      parentSequenceId: null,
      parentState: null,
    });
    show(ctx, "idle");
    const next = ctx.nle.nleStartSequence();
    expect(sequence(ctx).replaceQuestion).toBe(true);
    ctx.nle.nleAnswerReplaceQuestion(false);
    await next;
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledOnce();
  });

  it("does not ask over an empty tab", async () => {
    const ctx = await startable(() => ({ nodes: [], groups: [] }));
    await ctx.nle.nleStartSequence();
    expect(sequence(ctx).replaceQuestion).toBeUndefined();
    expect(ctx.actions.startManagedSerialSequence).toHaveBeenCalledOnce();
  });

  it.each([
    ["groups only", () => ({ nodes: [], groups: [{ title: "kept" }] })],
    [
      "an unreadable graph",
      () => {
        throw new Error("synthetic unreadable");
      },
    ],
  ] as const)("asks over %s", async (_name, serialize) => {
    const ctx = await startable(serialize);
    const started = ctx.nle.nleStartSequence();
    expect(sequence(ctx).replaceQuestion).toBe(true);
    ctx.nle.nleAnswerReplaceQuestion(false);
    await started;
    expect(ctx.actions.startManagedSerialSequence).not.toHaveBeenCalled();
  });

  it.each(["resume", "retry"] as const)(
    "asks before %s writes when this page was never asked",
    async (act) => {
      const ctx = unconsented();
      const run = () =>
        act === "resume"
          ? ctx.nle.nleResumeSequence()
          : ctx.nle.nleRetrySegment("segment.one");
      const write =
        act === "resume"
          ? ctx.actions.resumeManagedSerialSequence
          : ctx.actions.retryManagedSerialSequence;
      const refused = run();
      expect(sequence(ctx).replaceQuestion).toBe(true);
      ctx.nle.nleAnswerReplaceQuestion(false);
      await refused;
      expect(write).not.toHaveBeenCalled();
      expect(sequence(ctx).busy).toBe(false);
      const accepted = run();
      ctx.nle.nleAnswerReplaceQuestion(true);
      await accepted;
      expect(write).toHaveBeenCalledOnce();
    },
  );

  it("asks once: the yes at Resume covers the retry after it", async () => {
    const ctx = unconsented();
    const resumed = ctx.nle.nleResumeSequence();
    ctx.nle.nleAnswerReplaceQuestion(true);
    await resumed;
    await ctx.nle.nleRetrySegment("segment.one");
    expect(sequence(ctx).replaceQuestion).toBe(false);
    expect(ctx.actions.retryManagedSerialSequence).toHaveBeenCalledOnce();
  });

  it("does not ask before a refusal", async () => {
    const ctx = unconsented();
    ctx.session.acceptedManagedIdentity = undefined;
    await ctx.nle.nleRetrySegment("segment.one");
    await ctx.nle.nleResumeSequence();
    expect(sequence(ctx).replaceQuestion).toBeUndefined();
    expect(sequence(ctx).failure).toBe("canvas_revalidation_unavailable");
    expect(ctx.actions.resumeManagedSerialSequence).not.toHaveBeenCalled();
    expect(ctx.actions.retryManagedSerialSequence).not.toHaveBeenCalled();
  });
});

// a longer video leaves one segment's graph on the canvas, and a film from a frame reads it
// from the user's workflow. The next Start writes that workflow back before anything is read.
describe("a second Start on the canvas a longer video left", () => {
  async function host() {
    const ctx = subject();
    ctx.expand();
    await planThroughImport(ctx);
    await ctx.nle.nleRequestReadiness();
    const fixture = existingManagedHostGraphFixture({
      task_mode: "i2va",
      first_frame_source: "9",
      user_intent: "synthetic",
      duration_milliseconds: 8_000,
      frame_count: 192,
    });
    const shellId = Object.entries(fixture.compiled.output).find(
      ([, value]) =>
        (value as { class_type?: string }).class_type ===
        H3_NODE_TYPES.productShell,
    )![0];
    const projection = (ctx.session.workspaceState as { projection: object })
      .projection;
    const mode = (task_mode: string) =>
      Object.assign(projection, {
        task_mode,
        correlation: { execution_node_id: shellId },
        reference_candidates: [{ asset_id: "first_frame_1", kind: "image" }],
      });
    mode("i2va");
    const userWorkflow = structuredClone(fixture.workflow) as object;
    const segment = {
      nodes: [{ id: 40, type: "Segment", widgets_values: [1] }],
      links: [],
    };
    const tab = {};
    const shown = { tab };
    const canvas = { now: structuredClone(userWorkflow), unreadable: false };
    // The depth of declared writes while the host loads: the configure hook leaves those alone.
    const declared: number[] = [];
    const loadGraphData = vi.fn(async (graph: object) => {
      declared.push(ctx.session.ownedGraphConfigureDepth);
      canvas.now = structuredClone(graph);
    });
    Object.assign(ctx.deps, {
      app: {
        graph: {
          serialize: () => {
            if (canvas.unreadable) throw new Error("synthetic unreadable");
            return structuredClone(canvas.now);
          },
        },
        // Only the user's own workflow compiles to the frame's generation.
        graphToPrompt: vi.fn(async () =>
          JSON.stringify(canvas.now) === JSON.stringify(userWorkflow)
            ? fixture.compiled
            : { output: {}, workflow: {} },
        ),
        loadGraphData,
        extensionManager: {
          workflow: {
            get activeWorkflow() {
              return shown.tab;
            },
            openWorkflows: [tab],
          },
        },
      },
    });
    ctx.deps.inputGeometryClient = {
      observe: vi.fn(async () => ({
        schema: "h3.context.input_geometry.receipt.v2",
        receipt_handle: `ig_${"a".repeat(40)}`,
        source_fingerprint: fp("8"),
      })),
    };
    const started = ctx.actions
      .startManagedSerialSequence as unknown as ReturnType<typeof vi.fn>;
    started.mockImplementation(
      async (_intent: unknown, bindings: { onChildQueued?: () => void }) => {
        canvas.now = structuredClone(segment);
        bindings.onChildQueued?.();
      },
    );
    /** The film is over: the pane offers Generate again. */
    const finished = () => {
      ctx.session.nleWorkspace = Object.freeze({
        ...ctx.session.nleWorkspace,
        sequence: Object.freeze({
          ...ctx.session.nleWorkspace.sequence,
          ui: "idle" as const,
          failure: null,
        }),
      });
    };
    return {
      ctx,
      canvas,
      declared,
      finished,
      loadGraphData,
      mode,
      segment,
      shown,
      started,
      userWorkflow,
    };
  }

  it("writes the user's workflow back before it reads the frame, and starts as the first time", async () => {
    const run = await host();
    await generate(run.ctx);
    expect(run.loadGraphData).not.toHaveBeenCalled();
    run.finished();
    await generate(run.ctx);

    expect(run.loadGraphData).toHaveBeenCalledOnce();
    expect(run.loadGraphData.mock.calls[0]![0]).toEqual(run.userWorkflow);
    expect(run.declared).toEqual([1]);
    expect(run.ctx.session.ownedGraphConfigureDepth).toBe(0);
    expect(run.started).toHaveBeenCalledTimes(2);
    expect(run.started.mock.calls[1]![0]).toMatchObject({
      sequenceTaskMode: "i2va",
    });
  });

  it("writes nothing over a canvas the user changed after the film", async () => {
    const run = await host();
    await generate(run.ctx);
    run.finished();
    run.canvas.now = {
      ...run.segment,
      nodes: [{ ...run.segment.nodes[0]!, widgets_values: [2] }],
    };
    await generate(run.ctx);

    expect(run.loadGraphData).not.toHaveBeenCalled();
    expect(run.started).toHaveBeenCalledOnce();
    expect(run.ctx.session.nleWorkspace.sequence.failure).toMatch(
      /^sequence_media_/,
    );
  });

  it("writes the workflow back for a film from references", async () => {
    const run = await host();
    await generate(run.ctx);
    run.finished();
    run.mode("ref2va");
    await generate(run.ctx);

    expect(run.loadGraphData).toHaveBeenCalledOnce();
    expect(run.loadGraphData.mock.calls[0]![0]).toEqual(run.userWorkflow);
  });

  it("writes the workflow back for a film that continues the user's own video", async () => {
    const run = await host();
    await generate(run.ctx);
    run.finished();
    run.mode("t2va");
    const view = run.ctx.session.nleWorkspace;
    run.ctx.session.nleWorkspace = Object.freeze({
      ...view,
      planning: Object.freeze({
        ...view.planning,
        projection: Object.freeze({
          ...view.planning.projection!,
          opening_source: {} as never,
        }),
      }),
    });
    await generate(run.ctx);

    expect(run.loadGraphData).toHaveBeenCalledOnce();
    expect(run.loadGraphData.mock.calls[0]![0]).toEqual(run.userWorkflow);
  });

  it("leaves a text film's canvas alone and still holds the workflow for the next frame film", async () => {
    const run = await host();
    await generate(run.ctx);
    run.finished();
    run.mode("t2va");
    await generate(run.ctx);
    expect(run.loadGraphData).not.toHaveBeenCalled();
    run.finished();
    run.mode("i2va");
    await generate(run.ctx);

    expect(run.loadGraphData).toHaveBeenCalledOnce();
    expect(run.loadGraphData.mock.calls[0]![0]).toEqual(run.userWorkflow);
  });

  it("keeps nothing from another tab that is shown when the canvas would be read", async () => {
    const run = await host();
    run.mode("t2va");
    const pressedOn = run.shown.tab;
    // The user switches tabs while the replace question is open.
    const pressed = run.ctx.nle.nleStartSequence();
    run.shown.tab = {};
    run.ctx.nle.nleAnswerReplaceQuestion(true);
    await pressed;
    expect(
      (run.started.mock.calls[0]![1] as { onChildQueued?: () => void })
        .onChildQueued,
    ).toBeUndefined();

    run.shown.tab = pressedOn;
    run.finished();
    run.mode("i2va");
    await generate(run.ctx);
    expect(run.loadGraphData).not.toHaveBeenCalled();
  });

  it("does not stop a generation when the canvas cannot be read as its prompt is queued", async () => {
    const run = await host();
    let thrown: unknown;
    run.started.mockImplementationOnce(
      async (_intent: unknown, bindings: { onChildQueued?: () => void }) => {
        run.canvas.now = structuredClone(run.segment);
        run.canvas.unreadable = true;
        try {
          bindings.onChildQueued?.();
        } catch (error) {
          thrown = error;
        }
        run.canvas.unreadable = false;
      },
    );
    await generate(run.ctx);
    expect(thrown).toBeUndefined();

    run.finished();
    await generate(run.ctx);
    expect(run.loadGraphData).not.toHaveBeenCalled();
  });

  it("starts nothing when the workflow cannot be written back", async () => {
    const run = await host();
    await generate(run.ctx);
    run.finished();
    run.loadGraphData.mockRejectedValueOnce(new Error("synthetic"));
    await generate(run.ctx);

    expect(run.started).toHaveBeenCalledOnce();
    expect(run.ctx.session.nleWorkspace.sequence).toMatchObject({
      ui: "idle",
      failure: "canvas_not_restored",
    });
  });
});
