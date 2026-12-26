import { createRoot, type Root } from "react-dom/client";
import tokenStyles from "../src/styles/tokens.css?inline";
import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import type { NleWorkspaceBinding } from "../src/components/nle/nleWorkspaceBinding";
import { decodeProductionPlanningResponse } from "../src/contracts/productionPlanningCodec";
import {
  H3_FAST_GENERATION_SETTING_ID,
  H3_FAST_GENERATION_STEPS_SETTING_ID,
} from "../src/host/fastGenerationSettings";
import { readGenerationCanvas } from "../src/host/generationCanvas";
import { createGenerationStepsAdapter } from "../src/host/generationSteps";
import { observeOwnedGraph } from "../src/host/ownedGraphIdentity";
import { ProductionPlanningClientError } from "../src/host/productionPlanningActions";
import { createNleWorkspaceSession } from "../src/lifecycle/nleWorkspaceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { initialNleWorkspaceState } from "../src/state/nleWorkspaceState";
import { createManagedSequenceHarnessEngine } from "./managedSequence";
import {
  CONTEXT_HANDLE,
  fp,
  plan,
  planningProjection,
  proposedProjection,
  sequenceProductionProjection,
  readyReadiness,
} from "../tests/support/nleSequenceFixture";

// Real NLE orchestration and serial runner; only model-free application/queue responses
// are injected. Recreate models a page reload and discards both the React root and the
// shell/runner instances; leaveView models a view leave and return, which keeps them.
const ownedReference = Object.freeze({
  nodeIds: Object.freeze(["1"]),
  linkIds: Object.freeze([]),
  anchorNodeId: "1",
  authoredWidgetNodeIds: Object.freeze([]),
});
// . `?video=mine` plans a film that continues the video of the Load Video node on the canvas,
// and `?video=short` refuses that video at planning. Without the parameter the page is unchanged.
const videoVariant = new URLSearchParams(location.search).get("video");
// `?locale=` draws the page in one of the product's locales; without it the page is unchanged.
const localeParameter = new URLSearchParams(location.search).get("locale");
const VIDEO_NODE = "12";
const VIDEO_FILE = "clips/mine.mp4";
const videoFacts = Object.freeze({
  width: 1280,
  height: 720,
  duration_milliseconds: 8_000,
  has_sound: true,
});
let videoReceipts = 0;
/** What each request named: the file and the one-shot receipt it was read with. */
const videoRequests: { by: string; locator: string; receipt: string }[] = [];
const recordVideo = (by: string, selection: unknown) => {
  const named = selection as
    | { locator: string; source_identity: { receipt_handle: string } }
    | undefined;
  if (named !== undefined)
    videoRequests.push({
      by,
      locator: named.locator,
      receipt: named.source_identity.receipt_handle,
    });
};
const canvasGraph = () => ({
  nodes: [
    { id: 1, type: "SyntheticAnchor", inputs: [], outputs: [] },
    ...(videoVariant === null
      ? []
      : [
          {
            id: Number(VIDEO_NODE),
            type: "LoadVideo",
            inputs: [],
            outputs: [],
            widgets_values: [VIDEO_FILE],
          },
        ]),
  ],
  links: [],
});
/** The proposal of a video film: segment 1 continues the video, the rest are unchanged. */
function videoProposal() {
  const projected = proposedProjection();
  const proposal = projected.proposal as unknown as {
    segments: Record<string, unknown>[];
  };
  return {
    ...projected,
    proposal: {
      ...proposal,
      segments: proposal.segments.map((segment, index) => ({
        ...segment,
        segment_id: `segment.${index + 1}`,
        join_policy: index === 0 ? "continuation_v1" : segment.join_policy,
      })),
    },
    opening_source: videoFacts,
  };
}
const engine = createManagedSequenceHarnessEngine({
  ownedProjectionFingerprint: observeOwnedGraph(canvasGraph(), ownedReference)
    .fingerprint,
});
//  (gates A4 and A6). `?fast=` chooses what the host answers when a managed Start asks about
// fast generation: `on` (the stored setting is on and the plan's family can supply it), `off` (the
// stored setting is off), `lora_missing` (on, but the Lightning LoRA is not installed) or `no_switch`
// (on, but the template has no Lightning switch, the older pinned corpus). The setting goes through the
// real settings adapter and the answer through the real Start decision. Without the parameter the
// page has no adapter and no fast answer, exactly as before, so every earlier journey is unchanged.
const fastVariant = new URLSearchParams(location.search).get("fast");
const events: string[] = [];
const container = document.getElementById("root")!;
let root: Root | undefined;
let session = createShellSession();
let nle: ReturnType<typeof createNleWorkspaceSession>;
let mounts = 0;
let assemblyState: "unavailable" | "ready" | "running" | "succeeded" =
  "unavailable";

function currentProduction() {
  return sequenceProductionProjection(assemblyState);
}

function render() {
  if (!root) return;
  const binding = {
    locale: localeParameter ?? "en",
    state: session.nleWorkspace,
    production: session.productionState,
    contextAvailable: true,
    actions: {
      setTargetSeconds: nle.nleSetTargetSeconds,
      setPolicy: nle.nleSetSegmentationPolicy,
      ...(videoVariant === null
        ? {}
        : { setOpeningVideo: nle.nleSetOpeningVideo }),
      prepareContext: nle.nlePrepareContext,
      openStoryboardReview: nle.nleOpenStoryboardReview,
      setStoryboardRows: nle.nleSetStoryboardRows,
      admitStoryboard: nle.nleAdmitStoryboard,
      propose: nle.nlePropose,
      approveAndImportPlan: nle.nleApproveAndImportPlan,
      requestReadiness: nle.nleRequestReadiness,
      sequenceStartable: nle.nleSequenceStartable,
      startSequence: nle.nleStartSequence,
      detachSequence: nle.nleDetachSequence,
      reattachSequence: nle.nleReattachSequence,
      resumeSequence: nle.nleResumeSequence,
      answerReplaceQuestion: nle.nleAnswerReplaceQuestion,
      cancelSequence: nle.nleCancelSequence,
      retrySegment: nle.nleRetrySegment,
      refreshSequence: nle.nleRefreshSequenceProjection,
      recoveryPointerPresent: nle.nleRecoveryPointerPresent,
      assembly: nle.nleAssembly,
      refreshProduction: nle.nleRefreshProduction,
    },
  } as unknown as NleWorkspaceBinding;
  const productionProjection =
    "projection" in binding.production
      ? binding.production.projection
      : undefined;
  root.render(
    // IMPORTANT: draw under the product's sheet, as the product does. Without it an icon group's
    // tooltip takes room in the page, so a press that closes another tooltip moves the button under
    // the pointer and no click follows.
    <div className="h3c" lang={localeParameter ?? undefined}>
      <style>{tokenStyles}</style>
      <main aria-label="NLE sequence workspace">
        {/* planning lives in Production only. The harness keeps its flows by
            mounting Production's planning section beside the editor's Sequence tab, the
            composition the product has when the sidebar and the editor are both open. */}
        <section aria-label="Production">
          <NlePlanningSection
            locale={binding.locale}
            planning={binding.state.planning}
            readiness={binding.state.readiness}
            workspaceFingerprint={productionProjection?.workspaceFingerprint}
            enabled={
              productionProjection !== undefined && binding.contextAvailable
            }
            actions={binding.actions}
            {...(videoVariant === null
              ? {}
              : {
                  contextTaskMode: "t2va",
                  videoSources: [
                    { node_id: VIDEO_NODE, label: `Video node ${VIDEO_NODE}` },
                  ],
                })}
          />
        </section>
        <section aria-label="Clip editor">
          <NleSequencePanel binding={binding} />
        </section>
      </main>
    </div>,
  );
}

function mount() {
  mounts += 1;
  session = createShellSession();
  session.container = container;
  if (fastVariant !== null) {
    const stored = new Map<string, unknown>([
      [H3_FAST_GENERATION_SETTING_ID, fastVariant !== "off"],
      [H3_FAST_GENERATION_STEPS_SETTING_ID, 6],
    ]);
    session.fastGenerationSettingsAdapter = createGenerationStepsAdapter({
      getSettingValue: (id) => stored.get(id),
      setSettingValueAsync: async (id, value) => {
        stored.set(id, value);
      },
    });
  }
  session.acceptedManagedIdentity = {
    workflowAuthority: engine.workflowAuthority,
    ownedReference,
    ownedProjectionFingerprint: observeOwnedGraph(canvasGraph(), ownedReference)
      .fingerprint,
  } as unknown as typeof session.acceptedManagedIdentity;
  session.nleWorkspace = {
    ...initialNleWorkspaceState,
    surface: {
      ...initialNleWorkspaceState.surface,
      status: "expanded",
      generation: mounts,
      bounds: { width: 1200, height: 800 },
    },
  };
  session.productionState = {
    status: "ready",
    projection: currentProduction(),
  };
  session.workspaceState = {
    status: "ready",
    projection: {
      workspace_id: CONTEXT_HANDLE,
      report_revision: 0,
      report_fingerprint: fp("a"),
      ...(videoVariant === null ? {} : { task_mode: "t2va" }),
    },
  } as unknown as typeof session.workspaceState;
  const actions = {
    renderCurrent: render,
    managedSerialSequenceSnapshot: () => ({
      ...engine.runner().snapshot(),
      failure: null,
    }),
    startManagedSerialSequence: async (
      intent: Parameters<ReturnType<typeof engine.runner>["start"]>[0],
    ) => {
      events.push("sequence:start");
      await engine.runner().start(intent);
    },
    detachManagedSerialSequence: async () => {
      events.push("sequence:detach");
      await engine.runner().detach();
    },
    reattachManagedSerialSequence: async () => {
      events.push("sequence:reattach");
      return engine.runner().reattach();
    },
    resumeManagedSerialSequence: async (
      identity: Parameters<ReturnType<typeof engine.runner>["resume"]>[0],
    ) => {
      events.push("sequence:resume");
      return engine.runner().resume(identity);
    },
    retryManagedSerialSequence: async (
      identity: Parameters<ReturnType<typeof engine.runner>["retry"]>[0],
    ) => {
      events.push("sequence:retry");
      await engine.runner().retry(identity);
    },
    managedSerialCanvasLabel: () => engine.runner().canvasLabel(),
    runProductionIntent: async ({ action }: { action: string }) => {
      events.push(`production:${action}`);
      if (action === "assemble_sequence") assemblyState = "running";
      if (action === "read_projection" && assemblyState === "running")
        assemblyState = "succeeded";
      session.productionState = {
        status: "ready",
        projection: currentProduction(),
      };
      render();
    },
  };
  const ctx = {
    session,
    actions,
    deps: {
      app: {
        graph: { serialize: canvasGraph },
        ...(videoVariant === null
          ? {}
          : {
              graphToPrompt: async () => ({
                output: {
                  [VIDEO_NODE]: {
                    class_type: "LoadVideo",
                    inputs: { file: VIDEO_FILE },
                  },
                },
                workflow: {},
              }),
            }),
        // The workflow tab the engine's children were bound in stays the active open tab.
        extensionManager: {
          workflow: {
            activeWorkflow: engine.workflowAuthority,
            openWorkflows: [engine.workflowAuthority],
          },
        },
      },
      api: {
        fetchApi: async () => {
          throw new Error("unexpected_host_effect");
        },
      },
      appModeController: {
        // every Start reads the canvas first, so the page answers this with or without
        // `?fast=`. The product's own reader answers: this graph has no H3 anchor, so no value is
        // the user's and each segment takes the template's. A graph that needed a template would
        // be refused, not guessed.
        generationCanvas: (
          visible: Parameters<typeof readGenerationCanvas>[0],
          request: Parameters<typeof readGenerationCanvas>[1],
        ) =>
          readGenerationCanvas(visible, request, async () => {
            throw new Error("unexpected_host_effect");
          }),
        ...(fastVariant === null
          ? {}
          : {
              fastGenerationFamily: async () => ({
                turbo: fastVariant === "lora_missing" ? "absent" : "present",
                hasSwitch: fastVariant !== "no_switch",
              }),
            }),
      },
      // One receipt per read, as the server issues them: a receipt is claimed once.
      inputVideoIdentityClient: {
        observe: async () => {
          videoReceipts += 1;
          events.push("video:identity");
          return {
            schema: "h3.context.input_geometry.receipt.v3",
            kind: "video",
            receipt_handle: `ig_${String(videoReceipts).repeat(40)}`,
            source_fingerprint: fp("7"),
          };
        },
      },
      managedSequenceReattachStore: engine.reattachStore,
      managedSequenceClient: engine.parentClient,
      productionPlanningClient: {
        async send(
          requestId: string,
          action: string,
          payload: Record<string, unknown>,
        ) {
          events.push(`planning:${action}`);
          recordVideo(action, payload.opening_source);
          if (action === "prepare_context" && videoVariant === "short")
            throw new ProductionPlanningClientError(
              422,
              "opening_source_too_short",
            );
          const video =
            videoVariant === null ? {} : { opening_source: videoFacts };
          const selectors = {
            request_id: requestId,
            target_seconds: session.nleWorkspace.planning.targetSeconds,
            policy: session.nleWorkspace.planning.policy,
          };
          if (action === "prepare_context")
            return decodeProductionPlanningResponse(
              planningProjection({ ...selectors, ...video }),
            );
          if (action === "admit_storyboard") {
            if (
              payload.source_kind === "user_reviewed_typed_rows" &&
              payload.user_reviewed !== true
            )
              throw new Error("review_required");
            return decodeProductionPlanningResponse(
              planningProjection({
                ...selectors,
                ...video,
                admission_id: "admission_owned",
              }),
            );
          }
          if (action === "propose")
            return decodeProductionPlanningResponse({
              ...(videoVariant === null
                ? proposedProjection()
                : videoProposal()),
              ...selectors,
            });
          if (action === "import_plan")
            return decodeProductionPlanningResponse(
              plan({
                request_id: requestId,
                segment_ids: ["segment.1", "segment.2"],
                reconstruction_order: ["segment.1", "segment.2"],
                cut_boundary_receipts: [
                  {
                    schema: "h3.context.production_cut_boundary_receipt.v1",
                    predecessor_segment_id: "segment.1",
                    successor_segment_id: "segment.2",
                    boundary_milliseconds: 10000,
                    join_policy: "cut",
                    predecessor_artifact_required: false,
                  },
                ],
              }),
            );
          throw new Error("unexpected_planning_action");
        },
      },
      managedQualificationClient: {
        async send() {
          events.push("readiness:request");
          return readyReadiness();
        },
      },
    },
  } as unknown as ShellRuntime;
  nle = createNleWorkspaceSession(ctx);
  root = createRoot(container);
  render();
}

mount();
window.nleSequenceHarness = {
  snapshot: () => ({
    mounts,
    events: [...events],
    engine: engine.snapshot(),
    pointer: engine.reattachStore.read(),
    state: session.nleWorkspace.sequence.ui,
    videoRequests: videoRequests.map((request) => ({ ...request })),
  }),
  async failCurrent() {
    const prompt = engine.runner().snapshot().activeQueuePromptId;
    if (prompt === null) throw new Error("no_current_child");
    await engine.sendFailure(prompt);
    await nle.nleRefreshSequenceProjection();
    render();
  },
  async completeCurrent() {
    const prompt = engine.runner().snapshot().activeQueuePromptId;
    if (prompt === null) throw new Error("no_current_child");
    await engine.sendTerminalPair(prompt);
    // Backend truth only: the workspace itself must read the new Production projection.
    if (engine.runner().snapshot().parentState === "succeeded")
      assemblyState = "ready";
    await nle.nleRefreshSequenceProjection();
    render();
  },
  recreate() {
    nle.nleDisposeOverlay();
    root?.unmount();
    root = undefined;
    container.replaceChildren();
    engine.recreateRunner();
    mount();
  },
  leaveView() {
    nle.nleDisposeOverlay();
    root?.unmount();
    root = undefined;
    container.replaceChildren();
    mounts += 1;
    session.nleWorkspace = {
      ...session.nleWorkspace,
      surface: {
        ...session.nleWorkspace.surface,
        status: "expanded",
        generation: mounts,
        bounds: { width: 1200, height: 800 },
      },
    };
    root = createRoot(container);
    render();
  },
};

declare global {
  interface Window {
    nleSequenceHarness: {
      snapshot(): {
        mounts: number;
        events: string[];
        engine: ReturnType<typeof engine.snapshot>;
        pointer: ReturnType<typeof engine.reattachStore.read>;
        state: string;
        videoRequests: { by: string; locator: string; receipt: string }[];
      };
      failCurrent(): Promise<void>;
      completeCurrent(): Promise<void>;
      recreate(): void;
      leaveView(): void;
    };
  }
}
