// The generated transition's control over the real session, route client, graph, queue seam and
// history client. Only the host is stubbed, at its outer edge: the route and ComfyUI's two reads,
// `queuePrompt` and the node registry. `?tries=2` lets the first try not connect.
import { createRoot } from "react-dom/client";

import wire from "../../tests/fixtures/clip_transition_wire_v1.json";
import { ClipTransitionPanel } from "../src/components/nle/ClipTransitionPanel";
import type { PublicCompositionSnapshot } from "../src/contracts/compositionCodec";
import { createComfyPromptHistoryClient } from "../src/host/comfyPromptHistory";
import { createNleClipTransition } from "../src/lifecycle/nleClipTransition";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import tokenStyles from "../src/styles/tokens.css?inline";

const tries = new URLSearchParams(location.search).get("tries") === "2" ? 2 : 1;
const log = {
  sent: [] as string[],
  queued: [] as string[],
  intents: [] as string[],
};
(window as unknown as { transitionHarness: typeof log }).transitionHarness =
  log;

const loader = (name: string, widget: string, values: string[]) => ({
  nodeData: { name, input: { required: { [widget]: [values] } } },
});
(globalThis as unknown as { LiteGraph: object }).LiteGraph = {
  registered_node_types: {
    UNETLoader: loader("UNETLoader", "unet_name", [
      "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
    ]),
    CLIPLoader: loader("CLIPLoader", "clip_name", [
      "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
    ]),
    VAELoader: loader("VAELoader", "vae_name", [
      "minimax_h3_video_vae_fp16.safetensors",
      "minimax_h3_audio_vae_fp32.safetensors",
    ]),
    LoraLoaderModelOnly: loader("LoraLoaderModelOnly", "lora_name", [
      "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors",
    ]),
  },
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });

// The run answers what `begin` asked for, as the server does.
let asked = { fast_generation: false, steps: 1 };
// Where each job's save node writes, so that its history row names that folder.
const savedUnder = new Map<string, string>();
let completed = 0;
const runAnswer = (attempt: 1 | 2) => ({
  ...wire.answers.run,
  run: { ...wire.answers.run.run, ...asked, try: attempt },
});

async function fetchApi(path: string, init: RequestInit): Promise<Response> {
  if (path === wire.route) {
    const request = JSON.parse(String(init.body)) as {
      action: string;
      fast_generation: boolean;
      steps: number;
    };
    log.sent.push(request.action);
    if (request.action === "check") return json(wire.answers.eligible);
    if (request.action === "cancel") return json(wire.answers.cancelled);
    if (request.action === "begin") {
      asked = {
        fast_generation: request.fast_generation,
        steps: request.steps,
      };
      return json(runAnswer(1));
    }
    completed += 1;
    return json(
      completed < tries
        ? runAnswer(2)
        : { ...wire.answers.placed, connects: tries === 1 },
    );
  }
  if (path === "/queue") return json({ queue_running: [], queue_pending: [] });
  const promptId = decodeURIComponent(path.slice("/history/".length));
  return json({
    [promptId]: {
      status: {
        status_str: "success",
        completed: true,
        messages: [["execution_success", {}]],
      },
      outputs: {
        save: {
          images: [
            {
              filename: "transition_00001_.mp4",
              subfolder: savedUnder.get(promptId) ?? "",
              type: "output",
            },
          ],
          animated: [true],
        },
      },
    },
  });
}

function queuePrompt(
  _number: number,
  envelope: { output: Record<string, { inputs: Record<string, unknown> }> },
) {
  log.queued.push(Object.keys(envelope.output).join());
  const promptId = `00000000-0000-4000-8000-00000000000${log.queued.length}`;
  const prefix = String(envelope.output.save!.inputs.filename_prefix);
  savedUnder.set(promptId, prefix.slice(0, prefix.lastIndexOf("/")));
  return Promise.resolve({
    prompt_id: promptId,
    number: log.queued.length,
    node_errors: {},
  });
}

const session = createShellSession();
session.authoringState = {
  status: "ready",
  projection: {
    workspaceHandle: wire.requests.check.authoring_workspace_handle,
  },
} as unknown as typeof session.authoringState;

const ctx = {
  session,
  deps: {
    api: { fetchApi, queuePrompt },
    comfyPromptHistoryClient: createComfyPromptHistoryClient({ fetchApi }),
  },
  actions: {
    runAuthoringIntent: async ({ action }: { action: string }) => {
      log.intents.push(action);
    },
  },
} as unknown as ShellRuntime;

const clip = (clipId: string, assetId: string, startFrame: number) => ({
  clipId,
  assetId,
  trackId: "main",
  startFrame,
  durationFrames: 48,
  enabled: true,
});
const snapshot = {
  workspaceHandle: wire.requests.check.authoring_workspace_handle,
  timelineFingerprint: "timeline-1",
  tracks: [{ trackId: "main", kind: "primary_video" }],
  assets: [
    { assetId: "first", kind: "video" },
    { assetId: "second", kind: "video" },
  ],
  clips: [clip("clip-1", "first", 0), clip("clip-2", "second", 48)],
} as unknown as PublicCompositionSnapshot;

const root = createRoot(document.getElementById("root")!);
const transition = createNleClipTransition({
  ctx,
  state: () => session.nleWorkspace,
  patch: (next) => {
    session.nleWorkspace = { ...session.nleWorkspace, ...next };
    render();
  },
  syncOwnerRenewal: () => undefined,
});

// IMPORTANT: the page draws under the product's sheet. Without it an icon group's tooltip takes
// room in the page, and a press can move the button away before the release.
function render(): void {
  root.render(
    <div className="h3c">
      <style>{tokenStyles}</style>
      <div className="h3-nle-inspector">
        <ClipTransitionPanel
          locale="en"
          snapshot={snapshot}
          clip={snapshot.clips[1]}
          busy={false}
          transition={{
            state: session.nleWorkspace.clipTransition,
            check: transition.nleCheckClipTransition,
            setDraft: transition.nleSetClipTransitionDraft,
            start: transition.nleStartClipTransition,
            cancel: transition.nleCancelClipTransition,
            place: transition.nlePlaceClipTransition,
          }}
        />
      </div>
    </div>,
  );
}

render();
