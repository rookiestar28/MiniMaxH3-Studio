import { createRoot, type Root } from "react-dom/client";
import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import type { NleWorkspaceBinding } from "../src/components/nle/nleWorkspaceBinding";
import { createNleWorkspaceSession } from "../src/lifecycle/nleWorkspaceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { initialNleWorkspaceState } from "../src/state/nleWorkspaceState";
import {
  CONTEXT_HANDLE,
  HANDLE,
  fp,
  plan,
  planningProjection,
  productionProjection,
  proposedProjection,
} from "../tests/support/nleSequenceFixture";
import stillMembers from "../../tests/fixtures/reference_still_members_v1.json";

// A text-only film planned into a Production project that already holds a generation. This
// harness mounts the REAL shell session and the REAL planning section, and answers every backend
// call from scripted in-page clients, so a journey can click the real controls and read what the
// session did: which planning actions it sent, to which project, and how many reference pictures
// it queued. Nothing leaves the page. The server model is one rule: an import into the first
// project is refused with a 409, and an import into any other project is accepted.
//
// `?members=unknown` makes the read of the first project's retained members answer 409, as it
// does for a project that was never accumulated; the default lists one committed member.

const container = document.getElementById("root")!;
const membersKnown =
  new URLSearchParams(location.search).get("members") !== "unknown";

type PlanningCall = { action: string; workspaceHandle: unknown };
const calls: PlanningCall[] = [];
const intents: string[] = [];
let reads = 0;
let pictures = 0;
let prepares = 0;
let root: Root | undefined;
let session = createShellSession();
let nle: ReturnType<typeof createNleWorkspaceSession>;

const NEW_PROJECT = () => ({
  ...productionProjection(),
  workspaceHandle: `pw_${"n".repeat(32)}`,
  workspaceId: "workspace.new",
  workspaceFingerprint: fp("e"),
  segments: [],
});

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

async function planningSend(
  _id: string,
  action: string,
  payload: Record<string, unknown>,
) {
  calls.push({ action, workspaceHandle: payload.workspace_handle });
  const answer = (revision: number, proposal: object | null) =>
    planningProjection({
      workspace_handle: payload.workspace_handle,
      workspace_revision: payload.expected_workspace_revision,
      workspace_fingerprint: payload.expected_workspace_fingerprint,
      planning_context_id: `planning_${prepares}`,
      planning_revision: revision,
      segment_joins: "continuous",
      admission_id: revision < 2 ? null : "admission_owned",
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
      if (payload.workspace_handle === HANDLE)
        throw Object.assign(new Error("refused"), { status: 409 });
      return plan();
    default:
      throw new Error(`unexpected planning action ${action}`);
  }
}

async function readAccumulated(
  _id: string,
  target: { workspaceHandle: string; workspaceId: string },
) {
  reads += 1;
  if (membersKnown && target.workspaceHandle === HANDLE)
    return {
      attempts: [
        {
          candidateId: "candidate_1",
          attemptId: "attempt_1",
          memberSegmentId: "segment_1",
          status: "succeeded",
          recovery: null,
          committed: true,
        },
      ],
    };
  throw Object.assign(new Error("not accumulated"), {
    status: 409,
    code: "accumulation_version_mismatch",
  });
}

function render(): void {
  if (!root) return;
  const binding = {
    locale: "en",
    state: session.nleWorkspace,
    production: session.productionState,
    contextAvailable: session.workspaceState.status !== "awaiting",
    actions: {
      setTargetSeconds: nle.nleSetTargetSeconds,
      setPolicy: nle.nleSetSegmentationPolicy,
      prepareContext: nle.nlePrepareContext,
      openStoryboardReview: nle.nleOpenStoryboardReview,
      setStoryboardRows: nle.nleSetStoryboardRows,
      admitStoryboard: nle.nleAdmitStoryboard,
      propose: nle.nlePropose,
      approveAndImportPlan: nle.nleApproveAndImportPlan,
      createPlannedProject: nle.nleCreatePlannedProject,
      requestReadiness: nle.nleRequestReadiness,
    },
  } as unknown as NleWorkspaceBinding;
  const production =
    "projection" in binding.production
      ? binding.production.projection
      : undefined;
  root.render(
    <main aria-label="Planned project journey">
      <section aria-label="Production">
        <NlePlanningSection
          locale={binding.locale}
          planning={binding.state.planning}
          readiness={binding.state.readiness}
          workspaceFingerprint={production?.workspaceFingerprint}
          enabled={production !== undefined && binding.contextAvailable}
          actions={binding.actions}
          contextPromptText={undefined}
        />
      </section>
    </main>,
  );
}

function mount(): void {
  session = createShellSession();
  session.container = container;
  session.nleWorkspace = {
    ...initialNleWorkspaceState,
    surface: {
      ...initialNleWorkspaceState.surface,
      status: "expanded",
      bounds: { width: 1200, height: 800 },
    },
  };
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
      task_mode: "t2va",
    },
  } as unknown as typeof session.workspaceState;
  const actions = {
    renderCurrent: render,
    selectPage: () => {},
    startNewProductionProject: () => {
      intents.push("project:new");
    },
    runProductionIntent: async ({ action }: { action: string }) => {
      intents.push(`production:${action}`);
      if (action === "create_workspace_from_context") {
        session.productionState = {
          status: "ready",
          projection: NEW_PROJECT(),
        };
        render();
      }
    },
  };
  const ctx = {
    session,
    actions,
    deps: {
      app: { graph: null },
      api: {
        fetchApi: () => {
          throw new Error("this harness reaches no host route");
        },
        // One call is one reference picture.
        queuePrompt: async () => {
          pictures += 1;
          return {
            prompt_id: "12345678-1234-4234-8234-123456789abc",
            number: 1,
            node_errors: {},
          };
        },
      },
      productionPlanningClient: { send: planningSend },
      productionActions: { readAccumulated },
      managedQualificationClient: { send: async () => ({}) },
      managedSequenceReattachStore: { read: () => undefined },
      managedSequenceClient: { read: async () => ({ status: 304 }) },
      comfyPromptHistoryClient: {
        readSavedImage: async () => ({
          promptId: "12345678-1234-4234-8234-123456789abc",
          disposition: "succeeded",
          image: { filename: "still_00001_.png", subfolder: "x" },
        }),
      },
      appModeController: {
        referenceRoute: async () => ({
          route: "reference" as const,
          request: {
            origin: "text_only" as const,
            asset_binding_fingerprint: fp("e"),
            steps: 6,
            fast_generation: true,
          },
          assets: {
            unet: "u.safetensors",
            textEncoder: "t.safetensors",
            videoVae: "v.safetensors",
            lora: "l.safetensors",
          },
        }),
      },
    },
  } as unknown as ShellRuntime;
  nle = createNleWorkspaceSession(ctx);
  root = createRoot(container);
  render();
}

mount();

window.plannedProjectHarness = {
  snapshot() {
    const planning = session.nleWorkspace.planning;
    const production = session.productionState;
    return {
      status: planning.status,
      error: planning.error,
      segments: planning.projection?.proposal?.segments.length ?? 0,
      projectHandle:
        production.status === "ready"
          ? production.projection.workspaceHandle
          : null,
      calls: calls.map((call) => ({ ...call })),
      intents: [...intents],
      reads,
      pictures,
      firstProjectHandle: HANDLE,
      newProjectHandle: NEW_PROJECT().workspaceHandle,
    };
  },
};

declare global {
  interface Window {
    plannedProjectHarness: {
      snapshot(): {
        status: string;
        error: string | null;
        segments: number;
        projectHandle: string | null;
        calls: { action: string; workspaceHandle: unknown }[];
        intents: string[];
        reads: number;
        pictures: number;
        firstProjectHandle: string;
        newProjectHandle: string;
      };
    };
  }
}
