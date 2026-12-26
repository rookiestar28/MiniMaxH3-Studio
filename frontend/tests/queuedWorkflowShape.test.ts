// What every queueing path of the product hands the host as `workflow`, read the way a
// co-installed extension reads it.
//
// The host's own `api.queuePrompt(number, { output, workflow })` copies `workflow` into
// `extra_data.extra_pnginfo.workflow`. A co-installed queue wrapper (the Inspire-Pack
// `js/prompt.js`) first adds `widget_idx_map` to that same object, and an on-prompt handler (the
// Inspire-Pack revision `a577013`, `inspire_server.py`, line 212) then reads `['workflow']['nodes']`
// for every prompt that carries a `widget_idx_map`. A workflow without `nodes` raised
// `KeyError: 'nodes'` in that handler once per prompt.
import { describe, expect, it, vi } from "vitest";
import {
  createAppModeController,
  type AppModeCompiledPrompt,
} from "../src/host/appMode";
import { contentFreeBootstrapWorkflow } from "../src/host/appModeContract";
import { buildReferenceStillPrompt } from "../src/host/referenceStillGraph";
import { queueReferenceStill } from "../src/host/referenceStillPorts";
import { loadAvailableProfile } from "./support/generationProfileFixture";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";
import { createQualifiedBasePrompt } from "./support/qualifiedBasePrompt";
import { acceptedQueueResponse } from "./support/queuePromptTestDouble";
import { loadSyntheticTemplate } from "./support/templateFixture";
import members from "../../tests/fixtures/reference_still_members_v1.json";

const assets = {
  unet: "u.safetensors",
  textEncoder: "t.safetensors",
  videoVae: "v.safetensors",
  lora: "l.safetensors",
};

type Workflow = Record<string, unknown>;
type Envelope = { output: unknown; workflow: Workflow };
type WireBody = { extra_data: { extra_pnginfo: { workflow: Workflow } } };

/** The wire body the host builds from an envelope, after a wrapper like Inspire's has run. */
function wireBodyAfterWrapper(workflow: Workflow): WireBody {
  // Inspire-Pack js/prompt.js: `workflow.widget_idx_map = {}` on whatever object it is handed.
  workflow.widget_idx_map = {};
  // Host ComfyApi.queuePrompt: `extra_data: { extra_pnginfo: { workflow } }`.
  return JSON.parse(
    JSON.stringify({ extra_data: { extra_pnginfo: { workflow } } }),
  ) as WireBody;
}

/** Inspire-Pack a577013 `prompt_sampler_update`: guarded by widget_idx_map, then unguarded nodes. */
function inspireOldHandlerReadsNodes(body: WireBody) {
  const workflow = body.extra_data.extra_pnginfo.workflow;
  if (!("widget_idx_map" in workflow)) return "skipped";
  if (!("nodes" in workflow)) throw new Error("KeyError: 'nodes'");
  return "read";
}

const STILL_ACCEPTED = {
  prompt_id: "12345678-1234-4234-8234-123456789abc",
  number: 3,
  node_errors: {},
};

/** The envelope the reference still queues, as the host's queue call receives it. */
async function stillEnvelope(): Promise<Envelope> {
  let seen: Envelope | undefined;
  const queuePrompt = vi.fn(async (_number: number, envelope: Envelope) => {
    seen = envelope;
    return STILL_ACCEPTED;
  });
  await queueReferenceStill(
    { queuePrompt },
    buildReferenceStillPrompt(members.still_run, assets),
  );
  expect(seen).toBeDefined();
  return seen as Envelope;
}

/** The host's own serialization of a canvas, as a single generation relays it. */
const HOST_OWNED_WORKFLOW = {
  last_node_id: 7,
  last_link_id: 3,
  nodes: [{ id: 7, type: "HostOwnedNode" }],
  links: [],
  groups: [],
  config: {},
  extra: { hostOwned: true },
  version: 0.4,
} as const;

/** A new-route single generation: the queued envelope is the compiled candidate, relayed as is. */
async function singleGenerationEnvelope(): Promise<Envelope> {
  const inputs = {
    task_mode: "t2va" as const,
    user_intent: "A kite crosses the sky.",
    duration_milliseconds: 5167,
    frame_count: 124,
  };
  const compiled = {
    output: createQualifiedBasePrompt(
      inputs,
      {},
      { sharedDurationSource: true },
    ),
    workflow: structuredClone(HOST_OWNED_WORKFLOW),
  };
  const received: Envelope[] = [];
  const queuePrompt = vi.fn(
    async (_batch: number, envelope: AppModeCompiledPrompt) => {
      received.push(envelope as Envelope);
      return acceptedQueueResponse(5);
    },
  );
  const { app, api } = fixtureBackedAppModeHost(
    {
      loadApiJson: vi.fn(),
      loadGraphData: vi.fn(),
      graphToPrompt: vi.fn().mockResolvedValue(compiled),
      graph: { serialize: () => ({ nodes: [] }) },
    },
    { queuePrompt },
  );
  await createAppModeController(app, api, {
    loadTemplate: loadSyntheticTemplate,
    loadProfile: loadAvailableProfile,
  }).start(inputs);
  expect(received).toHaveLength(1);
  return received[0] as Envelope;
}

describe("the workflow each queueing path hands the host", () => {
  // One row per path the product queues a prompt on. A new path that sends something else, or
  // sends `{}`, fails here. Native renders do not queue on the host at all, and the apparatus
  // scripts are not the product.
  const paths: ReadonlyArray<
    readonly [string, () => Promise<Workflow>, boolean]
  > = [
    ["reference still", async () => (await stillEnvelope()).workflow, true],
    [
      "managed model submission and managed segments",
      async () => contentFreeBootstrapWorkflow(),
      true,
    ],
    [
      "single App Mode generation",
      async () => (await singleGenerationEnvelope()).workflow,
      false,
    ],
  ];

  it.each(paths)(
    "%s: a handler that reads workflow.nodes finds them",
    async (_name, queued) => {
      const body = wireBodyAfterWrapper(await queued());
      expect(() => inspireOldHandlerReadsNodes(body)).not.toThrow();
      expect(inspireOldHandlerReadsNodes(body)).toBe("read");
      expect(Array.isArray(body.extra_data.extra_pnginfo.workflow.nodes)).toBe(
        true,
      );
    },
  );

  it.each(paths.filter(([, , contentFree]) => contentFree))(
    "%s: the workflow is the content-free graph, with no canvas content",
    async (_name, queued) => {
      expect(await queued()).toEqual(contentFreeBootstrapWorkflow());
    },
  );

  it("the reference still and the managed path send the same shape, key for key", async () => {
    const still = (await stillEnvelope()).workflow;
    expect(Object.keys(still)).toEqual(
      Object.keys(contentFreeBootstrapWorkflow()),
    );
  });

  it("a single generation relays the workflow the host built, not a replacement", async () => {
    const queued = (await singleGenerationEnvelope()).workflow;
    expect(queued).toEqual(HOST_OWNED_WORKFLOW);
    expect(queued).not.toEqual(contentFreeBootstrapWorkflow());
  });

  it("the content-free workflow is a fresh object on every call", () => {
    expect(contentFreeBootstrapWorkflow()).not.toBe(
      contentFreeBootstrapWorkflow(),
    );
    expect(contentFreeBootstrapWorkflow().nodes).not.toBe(
      contentFreeBootstrapWorkflow().nodes,
    );
  });

  it("the old handler fails on the workflow the reference still queued before the repair", () => {
    // The negative control: the shape `{}` plus a wrapper's `widget_idx_map` is what raised the
    // error, so this test fails if the emulation above ever stops being able to see it.
    const body = wireBodyAfterWrapper({});
    expect(() => inspireOldHandlerReadsNodes(body)).toThrow(
      "KeyError: 'nodes'",
    );
  });
});
