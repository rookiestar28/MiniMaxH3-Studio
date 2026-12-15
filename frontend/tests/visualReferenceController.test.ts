// The whole App Mode start of one visual Ref2VA child: template splice, canvas write, compile,
// the preparation fence, fresh receipts for the retained rows and the queue, through the real
// controller. Each defect case first proves that the same environment without the defect queues,
// so a refusal can only come from the one thing the case changes.
import { describe, expect, it, vi } from "vitest";

import {
  createAppModeController,
  type ManagedAppModePreflight,
  type ProductionCanonicalLowering,
} from "../src/host/appMode";
import type {
  InputGeometryRequest,
  InputVideoIdentityRequest,
} from "../src/host/inputGeometry";
import type { PreparedContinuationFields } from "../src/host/managedPreparedContextContract";
import {
  CONTINUATION_FINISH_NODE_TYPE,
  CONTINUATION_PIN_GUIDE_NODE_TYPE,
  CONTINUATION_TAIL_NODE_TYPE,
} from "../src/host/sequenceContinuationMaterialization";
import { segmentSeed } from "../src/host/segmentSeed";
import { CAPTURE_HANDLE, CONSUME_HANDLE } from "./support/continuationFixtures";
import { withOfficialJoinShape } from "./support/officialContinuationJoinShape";
import type { Json } from "./support/templateFixture";
import { syntheticTemplate } from "./support/templateFixture";
import { loadAvailableProfile } from "./support/generationProfileFixture";
import { compileSequenceWorkflow } from "./support/sequenceCompileFixture";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";
import { acceptedQueueResponse } from "./support/queuePromptTestDouble";
import {
  hermeticCompile,
  visualChildMedia,
} from "./support/visualReferenceChildFixture";
import {
  VISUAL_SETS,
  type VisualKind,
} from "./support/visualReferenceFixtures";

type Defect =
  | "source_changed"
  | "video_changed"
  | "live_edit"
  | "wrong_loader"
  | "no_video_observer"
  | "audio_node"
  | JoinDefect;

type Prompt = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;
const idOf = (output: Prompt, type: string): string =>
  Object.keys(output).find((id) => output[id]!.class_type === type)!;

const CARD_SLOT = "ref_images.ref_image_0";

// The reference picture and the predecessor's tail are both images, so the host would run either
// in the other's place without a word. Only where each wire comes from tells them apart.
const JOIN_DEFECTS = {
  card_under_pin: (output: Prompt) => {
    output[idOf(output, CONTINUATION_PIN_GUIDE_NODE_TYPE)]!.inputs.image = [
      idOf(output, "LoadImage"),
      0,
    ];
  },
  tail_in_card_slot: (output: Prompt) => {
    output[idOf(output, "MiniMaxH3ReferenceToVideo")]!.inputs[CARD_SLOT] = [
      idOf(output, CONTINUATION_TAIL_NODE_TYPE),
      0,
    ];
  },
  pin_on_other_tail_output: (output: Prompt) => {
    output[idOf(output, CONTINUATION_PIN_GUIDE_NODE_TYPE)]!.inputs.image = [
      idOf(output, CONTINUATION_TAIL_NODE_TYPE),
      1,
    ];
  },
  second_pin: (output: Prompt) => {
    output["9001"] = structuredClone(
      output[idOf(output, CONTINUATION_PIN_GUIDE_NODE_TYPE)]!,
    );
  },
} as const;
type JoinDefect = keyof typeof JOIN_DEFECTS;

const join = (pinned: boolean): PreparedContinuationFields => ({
  join_policy: pinned ? "continuation_v1" : "cut",
  route: "r_g_l",
  pin_frames: pinned ? 39 : 0,
  head_trim_frames: pinned ? 39 : 0,
  generated_frames: pinned ? 192 : 158,
  expected_frames: pinned ? 153 : 158,
  pin_guide: pinned ? "continuation_pin" : null,
  capture_handle: CAPTURE_HANDLE,
  consume_handle: pinned ? CONSUME_HANDLE : null,
});

function environment(
  kinds: readonly VisualKind[],
  cropped = false,
  defect?: Defect,
  continuation?: PreparedContinuationFields,
  seedIndex?: number,
) {
  const { inputs, prepared } = visualChildMedia(kinds, cropped);
  let visible: Json = { nodes: [], links: [] };
  const loadGraphData = vi.fn((value: unknown) => {
    visible = structuredClone(value) as Json;
  });
  const graphToPrompt = vi.fn(async (value?: unknown) => {
    const workflow = (value ?? visible) as Json;
    // The shared sequence double lowers the request, audit and duration nodes the prepared
    // route compares; the visual double adds the loader and crop widgets it does not know.
    const compiled = compileSequenceWorkflow(workflow, false);
    const media = hermeticCompile(workflow);
    for (const [id, node] of Object.entries(
      media.output as Record<string, { inputs: Record<string, unknown> }>,
    ))
      Object.assign(
        (
          compiled.output as Record<string, { inputs: Record<string, unknown> }>
        )[id]!.inputs,
        node.inputs,
      );
    // The host compiles `ref_image_size` even though a joined slot's template gives it no socket;
    // the shared double lowers socket widgets only.
    if (continuation !== undefined)
      for (const node of workflow.nodes as Json[])
        if (node.type === "MiniMaxH3ReferenceToVideo")
          (compiled.output as unknown as Prompt)[
            String(node.id)
          ]!.inputs.ref_image_size = (node.widgets_values as unknown[]).at(-1);
    if (defect === "wrong_loader")
      Object.values(
        compiled.output as Record<string, { class_type: string }>,
      ).find((node) => node.class_type === "LoadVideo")!.class_type =
        "LoadImage";
    if (defect === "audio_node")
      (compiled.output as Record<string, unknown>)["999"] = {
        class_type: "LoadAudio",
        inputs: { audio: "synthetic/private.wav" },
      };
    if (defect !== undefined && defect in JOIN_DEFECTS)
      JOIN_DEFECTS[defect as JoinDefect](compiled.output as unknown as Prompt);
    return compiled;
  });
  const queuePrompt = vi.fn(async (_batch: number, _prompt: unknown) =>
    acceptedQueueResponse(31),
  );
  const activeWorkflow = {};
  const bound = fixtureBackedAppModeHost(
    {
      extensionManager: {
        workflow: { activeWorkflow, openWorkflows: [activeWorkflow] },
      },
      loadApiJson: vi.fn(),
      loadGraphData,
      graphToPrompt,
      graph: { serialize: () => visible },
    },
    { queuePrompt },
  );
  const onQueueFailed = vi.fn();
  const prepareManaged = vi.fn(async (value: ManagedAppModePreflight) => ({
    expectedIdentity: {
      graphFingerprint: value.observation.graph_fingerprint,
      compiledPromptFingerprint: value.observation.compiled_prompt_fingerprint,
    },
    onQueueSubmitted: vi.fn(),
    onQueueAccepted: vi.fn(),
    onQueueFailed,
  }));
  const rowFor = (locator: string) =>
    prepared.bindings.entries.find((row) => row.locator === locator)!;
  const observeSourceIdentity = vi.fn(async (request: InputGeometryRequest) => {
    const entry = rowFor(request.locator);
    // The canvas is still the user's own here: the controller writes its one candidate only after
    // the receipts are observed, so a node added now is a user edit that the pre-write fence sees.
    if (defect === "live_edit")
      (visible.nodes as Json[]).push({
        id: 1,
        type: "Note",
        mode: 0,
        inputs: [],
        outputs: [],
        widgets_values: ["edited while a receipt was observed"],
      });
    return {
      ...(entry.source_identity as object),
      receipt_handle: "ig_" + "n".repeat(40),
      source_fingerprint:
        defect === "source_changed"
          ? "sha256:" + "f".repeat(64)
          : entry.source_identity.source_fingerprint,
    } as never;
  });
  const observeVideoSourceIdentity = vi.fn(
    async (request: InputVideoIdentityRequest) => {
      const entry = rowFor(request.locator);
      return {
        ...(entry.source_identity as object),
        receipt_handle: "ig_" + "m".repeat(40),
        source_fingerprint:
          defect === "video_changed"
            ? "sha256:" + "e".repeat(64)
            : entry.source_identity.source_fingerprint,
      } as never;
    },
  );
  const lowering: ProductionCanonicalLowering = {
    schema: "h3.context.production_canonical_lowering.v2",
    canonicalPrompt: inputs.user_intent,
    baseReportFingerprint: "sha256:" + "7".repeat(64),
    baseReportRevision: 0,
    overrideRevision: 1,
    reason: "Materialize approved Production segment prompt",
    taskMode: "ref2va",
    bindingRoles: kinds.map(() => "reference"),
    bindingAssets: prepared.bindings.entries.map((row) => ({
      assetId: row.asset_id,
      kind: row.kind,
      role: row.role,
    })),
  } as ProductionCanonicalLowering;
  const controller = createAppModeController(bound.app, bound.api, {
    loadProfile: loadAvailableProfile,
    loadTemplate: async (name: string) => {
      const template = syntheticTemplate(name);
      // The official reference template holds one root noise node; the shared synthetic one has none.
      if (seedIndex !== undefined)
        (template.nodes as Json[]).push({
          id: 9001,
          type: "RandomNoise",
          widgets_values: [SEED_BASE, "randomize"],
        });
      // A joined slot runs the real continuation splice, which reads the official shape.
      if (continuation !== undefined) return withOfficialJoinShape(template);
      // GUARD: a spliced Reference to Video anchor carries its prompt as the FIRST widget value,
      // because the splice makes the prompt port a widget input, but the shared synthetic anchor
      // omits that slot. Without this prepend every later widget reads one place early (height takes
      // the length and ref_image_size falls off the end) and the controller refuses the compiled
      // prompt at its compatibility stage. Do not simplify it away, and do not edit the shared
      // synthetic template instead: other suites depend on its shape.
      for (const node of template.nodes as Json[])
        if (node.type === "MiniMaxH3ReferenceToVideo")
          node.widgets_values = ["", ...(node.widgets_values as unknown[])];
      return template;
    },
    readNodeDefinitions: () =>
      cropped
        ? {
            ImageCropV2: {
              nodeData: {
                name: "ImageCropV2",
                input: {
                  required: { image: ["IMAGE"], crop_region: ["BOUNDING_BOX"] },
                },
                output: ["IMAGE"],
              },
            },
          }
        : undefined,
    nodeDefinitionReadinessReached: () => cropped,
  });
  return {
    start: () =>
      controller.start(inputs, {
        replaceExisting: true,
        preparedCanonicalPrompt: lowering,
        preparedSequenceMedia: prepared,
        prepareManaged,
        observeSourceIdentity,
        ...(continuation === undefined
          ? {}
          : { preparedContinuation: continuation }),
        ...(seedIndex === undefined ? {} : { segmentSeedIndex: seedIndex }),
        ...(defect === "no_video_observer"
          ? {}
          : { observeVideoSourceIdentity }),
      }),
    prepareManaged,
    observeSourceIdentity,
    observeVideoSourceIdentity,
    queuePrompt,
    loadGraphData,
    onQueueFailed,
  };
}

const name = (kinds: readonly VisualKind[]) => kinds.join("+");
const SEED_BASE = 157368968253448;

describe("visual Ref2VA child through the App Mode controller", () => {
  it.each(VISUAL_SETS.map((kinds) => [name(kinds), kinds] as const))(
    "queues one %s child with one canvas write and one fresh receipt per retained row",
    async (_name, kinds) => {
      const subject = environment(kinds);
      const result = await subject.start();
      expect(result).toBeDefined();
      expect(subject.loadGraphData).toHaveBeenCalledTimes(1);
      expect(subject.queuePrompt).toHaveBeenCalledTimes(1);
      expect(subject.prepareManaged).toHaveBeenCalledTimes(1);
      expect(subject.observeSourceIdentity).toHaveBeenCalledTimes(
        kinds.filter((kind) => kind === "image").length,
      );
      expect(subject.observeVideoSourceIdentity).toHaveBeenCalledTimes(
        kinds.filter((kind) => kind === "video").length,
      );
      const preflight = subject.prepareManaged.mock.calls[0]![0];
      expect(preflight.observation.schema).toBe(
        "h3.context.prepared_graph_observation.v6",
      );
    },
  );

  it("keeps a retained crop on the queued image child", async () => {
    const subject = environment(["image", "video"], true);
    await subject.start();
    const queued = JSON.stringify(subject.queuePrompt.mock.calls[0]![1]);
    expect(queued).toContain("ImageCropV2");
    expect(queued).toContain('"width":96');
  });

  it.each(VISUAL_SETS.map((kinds) => [name(kinds), kinds] as const))(
    "queues the %s child without any soundtrack or audio input",
    async (_name, kinds) => {
      const subject = environment(kinds);
      await subject.start();
      const queued = JSON.stringify(subject.queuePrompt.mock.calls[0]![1]);
      expect(queued).not.toContain("LoadAudio");
      expect(queued).not.toContain("ref_video_audios");
      expect(queued).not.toContain("ref_audios");
    },
  );

  it.each([
    ["an image source that changed", "source_changed", ["image"]],
    ["a video source that changed", "video_changed", ["video"]],
    ["a compiled video loader of another class", "wrong_loader", ["video"]],
    ["an audio node in the compiled child", "audio_node", ["image", "video"]],
  ] as const)(
    "refuses %s before the queue and before the managed authority binds",
    async (_label, defect, kinds) => {
      const control = environment(kinds);
      await control.start();
      expect(control.queuePrompt).toHaveBeenCalledTimes(1);
      const subject = environment(kinds, false, defect);
      await expect(subject.start()).rejects.toBeInstanceOf(Error);
      expect(subject.queuePrompt).not.toHaveBeenCalled();
      expect(subject.prepareManaged).not.toHaveBeenCalled();
    },
  );

  it("refuses a canvas edited while a receipt was observed and releases the managed authority unused", async () => {
    const control = environment(["image"]);
    await control.start();
    expect(control.queuePrompt).toHaveBeenCalledTimes(1);
    const subject = environment(["image"], false, "live_edit");
    await expect(subject.start()).rejects.toMatchObject({
      code: "stale_graph",
    });
    // The fence sits right before the one canvas write, after the managed preparation, so the
    // authority was bound and must be released without any queue call.
    expect(subject.prepareManaged).toHaveBeenCalledTimes(1);
    expect(subject.onQueueFailed).toHaveBeenCalledWith("not_invoked");
    expect(subject.queuePrompt).not.toHaveBeenCalled();
  });

  it("refuses a video child without a video observer before any receipt is spent", async () => {
    const control = environment(["image", "video"]);
    await control.start();
    expect(control.queuePrompt).toHaveBeenCalledTimes(1);
    const subject = environment(["image", "video"], false, "no_video_observer");
    // The same vocabulary as the frame branch: receipts are one-shot, so an absent observer is
    // refused before the image receipt is spent.
    await expect(subject.start()).rejects.toMatchObject({
      code: "sequence_media_changed",
    });
    expect(subject.observeSourceIdentity).not.toHaveBeenCalled();
    expect(subject.queuePrompt).not.toHaveBeenCalled();
    expect(subject.prepareManaged).not.toHaveBeenCalled();
  });

  it("reports a changed video with its typed code after the clean child queued", async () => {
    const control = environment(["video"]);
    await control.start();
    expect(control.queuePrompt).toHaveBeenCalledTimes(1);
    const subject = environment(["video"], false, "video_changed");
    await expect(subject.start()).rejects.toMatchObject({
      code: "sequence_media_changed",
    });
  });

  it("reports a changed source with its typed code", async () => {
    const subject = environment(["image"], false, "source_changed");
    await expect(subject.start()).rejects.toMatchObject({
      code: "sequence_media_changed",
    });
  });
});

describe("visual Ref2VA child that joins its predecessor", () => {
  const joined = (pinned: boolean, defect?: JoinDefect) =>
    environment(["image"], false, defect, join(pinned));
  const queuedTypes = (subject: ReturnType<typeof environment>) => {
    const queued = JSON.stringify(subject.queuePrompt.mock.calls[0]![1]);
    return [
      CONTINUATION_FINISH_NODE_TYPE,
      CONTINUATION_TAIL_NODE_TYPE,
      CONTINUATION_PIN_GUIDE_NODE_TYPE,
    ].map((type) => queued.includes(`"${type}"`));
  };

  it.each([
    ["after a continuous boundary", true, [true, true, true]],
    ["that only keeps its own tail", false, [true, false, false]],
  ] as const)(
    "queues one child %s with the reference picture in its slot",
    async (_label, pinned, present) => {
      const subject = joined(pinned);
      await subject.start();
      expect(subject.queuePrompt).toHaveBeenCalledTimes(1);
      expect(queuedTypes(subject)).toEqual(present);
      expect(JSON.stringify(subject.queuePrompt.mock.calls[0]![1])).toContain(
        '"MiniMaxH3ReferenceToVideo"',
      );
    },
  );

  //  A1: the position the resolver hands over reaches the loaded graph through the whole start.
  it.each([0, 3])(
    "carries position %s through the start into the segment's own seed",
    async (index) => {
      const subject = environment(
        ["image"],
        false,
        undefined,
        join(true),
        index,
      );
      await subject.start();
      const loaded = subject.loadGraphData.mock.calls.at(-1)![0] as {
        nodes: Json[];
      };
      const noise = loaded.nodes.filter((node) => node.type === "RandomNoise");
      expect(noise).toHaveLength(1);
      expect((noise[0]!.widgets_values as unknown[])[0]).toBe(
        segmentSeed(SEED_BASE, index),
      );
    },
  );

  it("wires the reference picture to its slot and the predecessor's tail to the pin", async () => {
    const subject = joined(true);
    await subject.start();
    const { output } = subject.queuePrompt.mock.calls[0]![1] as {
      output: Prompt;
    };
    expect(
      output[idOf(output, "MiniMaxH3ReferenceToVideo")]!.inputs[CARD_SLOT],
    ).toEqual([idOf(output, "LoadImage"), 0]);
    expect(
      output[idOf(output, CONTINUATION_PIN_GUIDE_NODE_TYPE)]!.inputs.image,
    ).toEqual([idOf(output, CONTINUATION_TAIL_NODE_TYPE), 0]);
  });

  it.each(Object.keys(JOIN_DEFECTS) as JoinDefect[])(
    "refuses %s before the queue",
    async (defect) => {
      const control = joined(true);
      await control.start();
      expect(control.queuePrompt).toHaveBeenCalledTimes(1);
      const subject = joined(true, defect);
      await expect(subject.start()).rejects.toBeInstanceOf(Error);
      expect(subject.queuePrompt).not.toHaveBeenCalled();
    },
  );
});
