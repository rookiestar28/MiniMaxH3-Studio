/**
 * A longer video leaves its last queued segment on the canvas, and Generate reads that canvas again.
 * The nodes the product wired into a segment must read as its own, and a node the user adds beside
 * them must still be named and refused.
 *
 * The segments here are made by the real materializer route, so a new node in a splice fails these
 * tests instead of failing the user's next Start.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { PRODUCTION_CANONICAL_LOWERING_SCHEMA } from "../src/host/appMode";
import type { AppModeInputs } from "../src/host/appModeContract";
import { H3_NODE_TYPES } from "../src/host/graphAdapter";
import {
  captureQualifiedSequenceMediaBindings,
  qualifiedRegistryNodeId,
} from "../src/host/sequenceMediaCapture";
import type { SequenceMediaBindingError } from "../src/host/sequenceMediaBindings";
import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import type { MaterializeRouteOptions } from "../src/host/appModeRoutes";
import { closureOf } from "../src/host/canvasClosure";
import { isManagedSegmentGraph } from "../src/host/canvasParameters";
import { readCanvasModelPatches } from "../src/host/canvasModelPatches";
import type { ModelPatch } from "../src/host/canvasModelPatchesWire";
import type { CanvasParameters } from "../src/host/canvasParameters";
import { readGenerationCanvas } from "../src/host/generationCanvas";
import type { PreparedContinuationFields } from "../src/host/managedPreparedContextContract";
import { applySequenceContinuation } from "../src/host/sequenceContinuationMaterialization";
import type { Json } from "../src/host/templateGraphTopology";
import { spliceContextPipeline } from "../src/host/templateMaterialization";
import { allNodes } from "./support/canvasTemplateFixture";
import {
  CAPTURE_HANDLE,
  CONSUME_HANDLE,
  fp,
} from "./support/continuationFixtures";
import { subgraphInstanceRegistry } from "./support/hostBehaviourCatalogue";
import { withOfficialJoinShape } from "./support/officialContinuationJoinShape";
import {
  familySpecs,
  installedInventory,
  nodeDefinitions,
} from "./support/officialAssetInventoryFixture";
import { preparedSequenceMediaFixture } from "./support/preparedSequenceMediaFixture";
import { syntheticTemplate } from "./support/templateFixture";
import { visualChildMedia } from "./support/visualReferenceChildFixture";

const TEMPLATES = join(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
);
const PINNED_PRESENT = existsSync(TEMPLATES);
const pinnedBytes = (name: string): Json =>
  JSON.parse(readFileSync(join(TEMPLATES, `${name}.json`), "utf8")) as Json;

const LORA_NAME = "user-style.safetensors";
const LORA: ModelPatch = {
  kind: "lora",
  lora_name: LORA_NAME,
  strength_model: 0.4,
};
const SHIFT: ModelPatch = {
  kind: "sigma_shift",
  shift_video: 9,
  shift_audio: 2.5,
};
type Patching = Readonly<{
  label: string;
  patches: readonly ModelPatch[];
  scheduler: number;
  fast?: boolean;
}>;
const PATCHING: readonly Patching[] = [
  { label: "no patch", patches: [], scheduler: 0 },
  { label: "one LoRA", patches: [LORA], scheduler: 0 },
  { label: "a LoRA and a sigma shift", patches: [LORA, SHIFT], scheduler: 1 },
  {
    label: "no patch with Fast Generation",
    patches: [],
    scheduler: 0,
    fast: true,
  },
];

const joinFields = (
  pinned: boolean,
  generated = pinned ? 175 : 158,
  expected = pinned ? 136 : 158,
): PreparedContinuationFields => ({
  join_policy: pinned ? "continuation_v1" : "cut",
  route: "r_g_l",
  pin_frames: pinned ? 39 : 0,
  head_trim_frames: pinned ? 39 : 0,
  generated_frames: generated,
  expected_frames: expected,
  pin_guide: pinned ? "continuation_pin" : null,
  capture_handle: CAPTURE_HANDLE,
  consume_handle: pinned ? CONSUME_HANDLE : null,
});

type Family = "t2v" | "i2v" | "r2v";
type Segment = Readonly<{
  label: string;
  family: Family;
  /** The plan's mode, which is what the next Generate asks the canvas for. */
  plan: AppModeInputs["task_mode"];
  /** The guides the product wires into this segment. */
  guides: number;
  continuousJoins: boolean;
  media?: "i2va" | "fl2va" | "l2va" | "visual";
  join?: "pinned" | "unpinned";
  cropped?: boolean;
  /** Where the segment's own mode differs from the plan's: a later or closing segment. */
  child?: "t2va" | "l2va" | "i2va";
  /** The segment loads a frame for its size alone. */
  donor?: boolean;
}>;

const TEXT = { plan: "t2va", family: "t2v" } as const;
const REFERENCE = { plan: "ref2va", family: "r2v", media: "visual" } as const;
const frame = (mode: "i2va" | "fl2va" | "l2va", cropped: boolean): Segment => ({
  label: `${mode} frame segment${cropped ? ", cropped" : ""}`,
  family: "i2v",
  plan: mode,
  media: mode,
  cropped,
  guides: mode === "i2va" ? 0 : 1,
  continuousJoins: false,
});

/**
 * A segment of a video that starts on a frame, which loads that frame for its size alone. Such a
 * video joins by cuts only (`CONTINUOUS_TASK_MODES`), so none of these carries a join.
 */
const sized = (
  parent: "i2va" | "fl2va" | "l2va",
  child: "t2va" | "l2va",
  cropped: boolean,
): Segment => ({
  label: `${parent} ${child === "l2va" ? "closing" : "later"} segment${
    cropped ? ", cropped" : ""
  }`,
  family: child === "t2va" ? "t2v" : "i2v",
  plan: parent,
  media: parent,
  child,
  donor: true,
  cropped,
  guides: child === "l2va" ? 1 : 0,
  continuousJoins: false,
});

const SEGMENTS: readonly Segment[] = [
  { ...TEXT, label: "text, cuts only", guides: 0, continuousJoins: false },
  {
    ...TEXT,
    label: "text, first slot of a continuous join",
    join: "unpinned",
    guides: 0,
    continuousJoins: true,
  },
  {
    ...TEXT,
    label: "text, pinned (later segments and a start from a video)",
    join: "pinned",
    guides: 1,
    continuousJoins: true,
  },
  {
    ...REFERENCE,
    label: "reference, cuts only",
    guides: 0,
    continuousJoins: false,
  },
  {
    ...REFERENCE,
    label: "reference, first slot of a continuous join",
    join: "unpinned",
    guides: 0,
    continuousJoins: true,
  },
  {
    ...REFERENCE,
    label: "reference, pinned",
    join: "pinned",
    guides: 1,
    continuousJoins: true,
  },
  frame("i2va", false),
  frame("i2va", true),
  frame("fl2va", false),
  frame("fl2va", true),
  frame("l2va", false),
  frame("l2va", true),
  sized("i2va", "t2va", false),
  sized("i2va", "t2va", true),
  sized("fl2va", "t2va", false),
  sized("fl2va", "t2va", true),
  sized("fl2va", "l2va", false),
  sized("fl2va", "l2va", true),
  sized("l2va", "t2va", false),
  sized("l2va", "t2va", true),
  // The first segment of a video that starts and ends on a frame loads only its first frame.
  ...[false, true].map((cropped): Segment => ({
    label: `fl2va first segment${cropped ? ", cropped" : ""}`,
    family: "i2v",
    plan: "fl2va",
    media: "fl2va",
    child: "i2va",
    cropped,
    guides: 0,
    continuousJoins: false,
  })),
  {
    ...REFERENCE,
    label: "reference, cuts only, cropped",
    cropped: true,
    guides: 0,
    continuousJoins: false,
  },
  {
    ...REFERENCE,
    label: "reference, pinned, cropped",
    cropped: true,
    join: "pinned",
    guides: 1,
    continuousJoins: true,
  },
];

const TURBO_FOLDER = familySpecs("image_to_video").find(
  (spec) => spec.slot === "image_turbo_lora",
)!.folderCategory;

const CROP_DEFINITION = {
  nodeData: {
    name: "ImageCropV2",
    input: {
      required: { image: ["IMAGE"], crop_region: ["BOUNDING_BOX"] },
    },
  },
};

/**
 * One segment's graph as the route writes it to the canvas. With `queued` off it is the user's own
 * generation instead: the same splice under no managed scope and with no lowered prompt.
 */
async function materialize(
  segment: Segment,
  patching: Pick<Patching, "patches" | "scheduler" | "fast">,
  values: CanvasParameters = {},
  queued = true,
): Promise<Json> {
  const base = installedInventory(
    segment.family === "r2v" ? "reference_to_video" : "image_to_video",
  ).inventory;
  const inventory: Record<string, string[]> = Object.fromEntries(
    Object.entries(base).map(([category, files]) => [category, [...files]]),
  );
  (inventory[TURBO_FOLDER] ??= []).push(LORA_NAME);
  const registry = subgraphInstanceRegistry(nodeDefinitions(inventory));
  const canvasParameters = {
    ...values,
    ...(patching.patches.length === 0
      ? {}
      : {
          model_patches: patching.patches,
          scheduler_patches: patching.scheduler,
        }),
  };
  const visual =
    segment.media === "visual"
      ? visualChildMedia(["image", "video"], segment.cropped === true)
      : null;
  const frames =
    segment.media === undefined || segment.media === "visual"
      ? null
      : preparedSequenceMediaFixture(
          segment.child ?? segment.media,
          segment.media,
          segment.cropped === true,
        );
  const media = visual ?? frames;
  const inputs: AppModeInputs = media?.inputs ?? {
    task_mode: "t2va",
    user_intent: "A quiet landscape.",
    duration_milliseconds: 5167,
    frame_count: 124,
  };
  const options: MaterializeRouteOptions = {
    signal: undefined,
    // Every segment of a longer video is queued under a managed scope, which is how its canvas is told.
    artifactScope: queued ? `managed.${"a1".repeat(16)}` : undefined,
    // Every segment also carries its approved prompt, which puts one node ahead of the Product Shell
    // and so moves that node's id. A row without it would read a graph the product never queues.
    preparedCanonicalPrompt: !queued
      ? undefined
      : ({
          schema:
            visual === null
              ? PRODUCTION_CANONICAL_LOWERING_SCHEMA
              : "h3.context.production_canonical_lowering.v2",
          canonicalPrompt: inputs.user_intent,
          baseReportFingerprint: fp("7"),
          baseReportRevision: 0,
          overrideRevision: 1,
          reason: "Materialize approved Production segment prompt",
          ...(visual === null
            ? {}
            : {
                taskMode: "ref2va",
                bindingRoles: ["reference", "reference"],
                bindingAssets: visual.rows.map((row) => ({
                  assetId: row.asset_id,
                  role: "reference",
                  kind: row.kind,
                })),
              }),
        } as MaterializeRouteOptions["preparedCanonicalPrompt"]),
    loadTemplate: async () => pinnedBytes(`video_minimax_h3_${segment.family}`),
    readNodeDefinitions: () => ({
      ...registry.registry,
      ImageCropV2: CROP_DEFINITION,
    }),
    nodeDefinitionReadinessReached: () => true,
    admitted: { status: "admitted" },
    fastGeneration: {
      source: "setting",
      enabled: patching.fast === true,
      lightningSteps: 6,
      normalSteps: 33,
    },
    canvasParameters,
    ...(media === null
      ? {}
      : {
          preparedSequenceMedia:
            Object.keys(canvasParameters).length === 0
              ? media.prepared
              : { ...media.prepared, canvasParameters },
        }),
    ...(segment.join === undefined
      ? {}
      : {
          preparedContinuation:
            segment.join === "unpinned"
              ? joinFields(false)
              : visual === null
                ? joinFields(true)
                : joinFields(true, 192, 153),
        }),
  };
  const result = await resolveMaterializeRoute(
    { nodes: [], links: [] },
    inputs,
    options,
  );
  return result.candidateWorkflow as Json;
}

/** The Product Shell of a canvas: a Start asks for the imported Context's one by this id. */
function shellOf(canvas: Json): string {
  const shells = (canvas.nodes as Json[]).filter(
    (node) => node.type === H3_NODE_TYPES.productShell,
  );
  expect(shells).toHaveLength(1);
  return String(shells[0]!.id);
}

/**
 * The root of a canvas as the host's compiler reads it, as far as the media read of a Start goes:
 * each node's wired inputs, the picture a loader names and a crop's region.
 */
function compiledRoot(canvas: Json) {
  const links = new Map(
    (canvas.links as unknown[][]).map((row) => [row[0], row]),
  );
  return {
    output: Object.fromEntries(
      (canvas.nodes as Json[]).map((node) => {
        const inputs: Record<string, unknown> = {};
        for (const input of (node.inputs ?? []) as Json[]) {
          const row = links.get(input.link);
          if (row !== undefined)
            inputs[String(input.name)] = [String(row[1]), row[2]];
        }
        const widgets = (node.widgets_values ?? []) as unknown[];
        if (node.type === "LoadImage") inputs.image = widgets[0];
        if (node.type === "ImageCropV2") inputs.crop_region = widgets[0];
        return [String(node.id), { class_type: String(node.type), inputs }];
      }),
    ),
    workflow: {},
  };
}

/** The code a media read refuses with, or "read". */
function refusalOf(read: () => unknown): string {
  try {
    read();
    return "read";
  } catch (error) {
    return (error as SequenceMediaBindingError).category;
  }
}

const guidesOf = (canvas: Json): Json[] =>
  allNodes(canvas).filter((node) => node.type === "MiniMaxH3AddGuide");

/** What the next Generate of a longer video reads from this canvas. */
const startAgain = (canvas: Json, segment: Segment) =>
  readGenerationCanvas(
    { status: "ready", value: canvas },
    { taskMode: segment.plan, continuousJoins: segment.continuousJoins },
    async (name) => pinnedBytes(name),
  );

/** The graph scope that holds node `id`, and whether its link rows are tuples (the root's). */
function scopeOf(
  canvas: Json,
  held: Json,
): Readonly<{ scope: Json; root: boolean }> {
  if ((canvas.nodes as Json[]).includes(held))
    return { scope: canvas, root: true };
  const definitions = (canvas.definitions as Json).subgraphs as Json[];
  return {
    scope: definitions.find((definition) =>
      (definition.nodes as Json[]).includes(held),
    )!,
    root: false,
  };
}

/** A guide the user wires behind `after`'s conditioning, on a picture the user loads. */
function addUserGuide(canvas: Json, after: Json): void {
  const afterId = after.id;
  const { scope, root } = scopeOf(canvas, after);
  const nodes = scope.nodes as Json[];
  const links = scope.links as unknown[];
  const idOf = (row: unknown): number =>
    Array.isArray(row) ? Number(row[0]) : Number((row as Json).id);
  const nextNode =
    Math.max(...allNodes(canvas).map((node) => Number(node.id))) + 1;
  const nextLink =
    Math.max(
      ...[
        canvas,
        ...(((canvas.definitions as Json | undefined)?.subgraphs as Json[]) ??
          []),
      ].flatMap((graph) => (graph.links as unknown[]).map(idOf)),
    ) + 1;
  const guideId = nextNode;
  const loaderId = nextNode + 1;
  const [before, picture] = [nextLink, nextLink + 1];
  const slot = (after.outputs as Json[]).findIndex(
    (output) => output.name === "positive",
  );
  const output = (after.outputs as Json[])[slot]!;
  const moved = output.links as number[];
  for (const row of links)
    if (moved.includes(idOf(row))) {
      if (Array.isArray(row)) {
        row[1] = guideId;
        row[2] = 0;
      } else Object.assign(row as Json, { origin_id: guideId, origin_slot: 0 });
    }
  output.links = [before];
  const link = (
    id: number,
    origin: unknown,
    originSlot: number,
    targetSlot: number,
    type: string,
  ) =>
    links.push(
      root
        ? [id, origin, originSlot, guideId, targetSlot, type]
        : {
            id,
            origin_id: origin,
            origin_slot: originSlot,
            target_id: guideId,
            target_slot: targetSlot,
            type,
          },
    );
  link(before, afterId, slot, 0, "CONDITIONING");
  link(picture, loaderId, 0, 1, "IMAGE");
  nodes.push(
    {
      id: guideId,
      type: "MiniMaxH3AddGuide",
      mode: 0,
      inputs: [
        { name: "positive", type: "CONDITIONING", link: before },
        { name: "image", type: "IMAGE", link: picture },
        {
          name: "frame_idx",
          type: "INT",
          widget: { name: "frame_idx" },
          link: null,
        },
      ],
      outputs: [{ name: "positive", type: "CONDITIONING", links: moved }],
      widgets_values: [0],
    },
    {
      id: loaderId,
      type: "LoadImage",
      mode: 0,
      inputs: [],
      outputs: [{ name: "IMAGE", type: "IMAGE", links: [picture] }],
      widgets_values: ["user.png", "image"],
    },
  );
}

/** The anchor the run uses: a joined segment also keeps the unused shared definition's one. */
const anchorOf = (canvas: Json, segment: Segment): Json =>
  closureOf(
    canvas,
    segment.family === "r2v" ? "reference_to_video" : "image_to_video",
  )!.anchor.node;

const REFUSED_GUIDE = {
  status: "refused",
  failure: "canvas_node_unsupported",
  failureNode: "MiniMaxH3AddGuide",
} as const;

describe.runIf(PINNED_PRESENT)(
  "Start again from the canvas a longer video left",
  () => {
    for (const patching of PATCHING)
      it.each(SEGMENTS)(
        `reads ${patching.label} back from a $label`,
        async (segment) => {
          const canvas = await materialize(segment, patching);
          // Guard against a vacuous pass: the segment holds the guides this row is about.
          expect(guidesOf(canvas)).toHaveLength(segment.guides);
          const read = await startAgain(canvas, segment);
          expect(read).toMatchObject({ status: "ready" });
          if (read.status !== "ready") return;
          expect(read.values.model_patches ?? []).toEqual(patching.patches);
          expect(read.values.scheduler_patches ?? 0).toBe(patching.scheduler);
        },
      );

    it.each(SEGMENTS)(
      "builds the next segments of a $label with the guides of the new plan only",
      async (segment) => {
        const canvas = await materialize(segment, PATCHING[0]!);
        const read = await startAgain(canvas, segment);
        expect(read).toMatchObject({ status: "ready" });
        if (read.status !== "ready") return;
        // The next plan's segments come from the served template and these values, so the same
        // shape holds exactly its own guides again, none of the canvas that was read.
        const next = await materialize(segment, PATCHING[0]!, read.values);
        expect(guidesOf(next)).toHaveLength(segment.guides);
      },
    );

    const GUIDED = SEGMENTS.filter((segment) => segment.guides === 1);

    it.each(GUIDED)(
      "refuses a guide the user adds behind the product's own on a $label",
      async (segment) => {
        const canvas = await materialize(segment, PATCHING[0]!);
        addUserGuide(canvas, guidesOf(canvas)[0]!);
        expect(await startAgain(canvas, segment)).toEqual(REFUSED_GUIDE);
      },
    );

    it.each(GUIDED)(
      "does not recognise a muted or rewired product guide on a $label",
      async (segment) => {
        for (const change of [
          (guide: Json) => {
            guide.mode = 2;
          },
          (guide: Json) => {
            guide.widgets_values = [1];
            delete guide.widgets_values_named;
          },
        ]) {
          const canvas = await materialize(segment, PATCHING[0]!);
          change(guidesOf(canvas)[0]!);
          expect(await startAgain(canvas, segment)).toEqual(REFUSED_GUIDE);
        }
      },
    );

    /** The crop that also sizes the film, the closure it sits in and what it feeds there. */
    const sizingCrop = (canvas: Json, segment: Segment) => {
      const closure = closureOf(
        canvas,
        segment.family === "r2v" ? "reference_to_video" : "image_to_video",
      )!;
      const crop = closure.edges.find(
        (edge) =>
          edge.from.type === "ImageCropV2" &&
          edge.to.type === "ImageScaleToTotalPixels",
      )!.from;
      return {
        closure,
        crop,
        replaced: closure.edges.filter(
          (edge) =>
            edge.from === crop && edge.to.type !== "ImageScaleToTotalPixels",
        ),
      };
    };
    const REFUSED_CROP = {
      status: "refused",
      failure: "canvas_node_unsupported",
      failureNode: "ImageCropV2",
    };
    // Where the film only ends on a frame, the sizing crop is the closing guide's own picture and
    // is recognised with the guide, not as a replaced source: these two guards are not about it.
    const CROPPED = SEGMENTS.filter(
      (segment) =>
        segment.cropped === true &&
        segment.donor !== true &&
        segment.media !== "visual" &&
        segment.plan !== "l2va",
    );

    it.each(CROPPED)(
      "refuses the crop of a $label once it feeds anything else",
      async (segment) => {
        const canvas = await materialize(segment, PATCHING[0]!);
        const { closure, replaced } = sizingCrop(canvas, segment);
        const anchor = closure.anchor.node;
        const fed = replaced.find((edge) => edge.to === anchor)!;
        const input = (anchor.inputs as Json[]).find(
          (held) => held.name === fed.input,
        )!;
        const { scope, root } = scopeOf(canvas, anchor);
        const links = scope.links as unknown[];
        // A second wire from the same source into an input the splice does not replace.
        const held = links.find((link) =>
          root
            ? (link as unknown[])[0] === input.link
            : (link as Json).id === input.link,
        )!;
        const extra = 9_102;
        links.push(
          root
            ? [extra, ...(held as unknown[]).slice(1)]
            : { ...(held as Json), id: extra },
        );
        (anchor.inputs as Json[]).push({
          name: "extra",
          type: "IMAGE",
          link: extra,
        });
        expect(
          sizingCrop(canvas, segment).replaced.map((edge) => edge.input),
        ).toContain("extra");
        expect(await startAgain(canvas, segment)).toEqual(REFUSED_CROP);
      },
    );

    const SIZED = SEGMENTS.filter((segment) => segment.donor === true);

    // A later segment of a frame video loads the frame only for its size, so a picture that only
    // sizes the film is the product's own wiring there; on a canvas it did not queue it is not.
    it.each(SIZED)(
      "reads the size picture of a $label as the product's own",
      async (segment) => {
        const canvas = await materialize(segment, PATCHING[0]!);
        expect(isManagedSegmentGraph(canvas)).toBe(true);
        expect(await startAgain(canvas, segment)).toMatchObject({
          status: "ready",
        });
      },
    );

    it.each(SIZED)(
      "refuses the same wiring of a $label on a canvas the product did not queue",
      async (segment) => {
        const canvas = await materialize(segment, PATCHING[0]!);
        const save = (canvas.nodes as Json[]).find(
          (node) => node.type === "SaveVideo",
        )!;
        (save.widgets_values as unknown[])[0] = "video/mine";
        delete save.widgets_values_named;
        expect(isManagedSegmentGraph(canvas)).toBe(false);
        const reading = await startAgain(canvas, segment);
        expect(reading).toMatchObject({
          status: "refused",
          failure: "canvas_node_unsupported",
        });
        expect(["LoadImage", "ImageCropV2"]).toContain(
          (reading as { failureNode?: string }).failureNode,
        );
      },
    );

    it.each(SEGMENTS.filter((segment) => segment.guides === 0))(
      "refuses a guide the user adds on a $label",
      async (segment) => {
        const canvas = await materialize(segment, PATCHING[0]!);
        addUserGuide(canvas, anchorOf(canvas, segment));
        expect(await startAgain(canvas, segment)).toEqual(REFUSED_GUIDE);
      },
    );

    // Why a Start puts the user's workflow back first: a film from frames or references is bound again
    // at every Start, from the canvas, starting at the Product Shell of the Context the user imported.
    // The canvas a film leaves is one segment's, so the binding read from it refuses. The put-back
    // itself is `userCanvas`'s; the binding's rule, pinned here, does not change.
    describe("why a Start puts the workflow back: the binding on a film's own canvas", () => {
      const BOUND = SEGMENTS.filter((segment) => segment.media !== undefined);
      /** The user's own generation in the mode of the plan that left the segment. */
      const usersOwn = (segment: Segment): Segment =>
        segment.media === "visual"
          ? { ...REFERENCE, label: "own", guides: 0, continuousJoins: false }
          : frame(segment.media!, segment.cropped === true);

      it.each(BOUND)(
        "refuses on the canvas a $label left, asked from the user's own Context",
        async (segment) => {
          const own = await materialize(
            usersOwn(segment),
            PATCHING[0]!,
            {},
            false,
          );
          const shell = shellOf(own);
          // Guard against a vacuous pass: the same walk reads the user's own generation from this id.
          expect(
            refusalOf(() =>
              qualifiedRegistryNodeId(own, compiledRoot(own), shell),
            ),
          ).toBe("read");
          const left = await materialize(segment, PATCHING[0]!);
          expect(
            refusalOf(() =>
              qualifiedRegistryNodeId(left, compiledRoot(left), shell),
            ),
          ).toBe("sequence_media_changed");
        },
      );

      // A Context the user built by hand has ids of its own, which the served template does not use.
      it.each(BOUND)(
        "refuses on the canvas a $label left, asked from a hand-made Context's id",
        async (segment) => {
          const left = await materialize(segment, PATCHING[0]!);
          expect(
            refusalOf(() =>
              qualifiedRegistryNodeId(left, compiledRoot(left), "7"),
            ),
          ).toBe("sequence_media_unavailable");
        },
      );

      // The cause, as a control of the two rows above: from the segment's own id the walk arrives,
      // except for a later segment with no closing guide, which loads its frame for the size alone
      // and has no Registry. A closing segment has one, for the frame it ends on.
      it.each(BOUND)(
        "control: from the segment's own Product Shell on a $label",
        async (segment) => {
          const left = await materialize(segment, PATCHING[0]!);
          expect(
            refusalOf(() =>
              qualifiedRegistryNodeId(left, compiledRoot(left), shellOf(left)),
            ),
          ).toBe(segment.child === "t2va" ? "sequence_media_changed" : "read");
        },
      );

      it.each(
        BOUND.filter(
          (segment) =>
            segment.child === undefined && segment.media !== "visual",
        ),
      )(
        "control: binds the frames of a $label from its own Product Shell",
        async (segment) => {
          const left = await materialize(segment, PATCHING[0]!);
          const roles =
            segment.media === "fl2va"
              ? ["first_frame", "last_frame"]
              : [segment.media === "i2va" ? "first_frame" : "last_frame"];
          const bound = await captureQualifiedSequenceMediaBindings(
            left,
            compiledRoot(left),
            shellOf(left),
            roles.map((role) => ({
              asset_id: `${role}_1`,
              role,
              kind: "image",
            })),
            async () => ({
              schema: "h3.context.input_geometry.receipt.v2" as const,
              receipt_handle: `ig_${"a".repeat(40)}`,
              source_fingerprint: fp("8"),
            }),
          );
          expect(bound.entries.map((entry) => entry.role)).toEqual(roles);
        },
      );
    });
  },
);

describe("the pin guide of a joined slot, on the synthetic official shape", () => {
  // The closure starts at the sampler, which the shared synthetic template leaves out.
  const template = (): Json => {
    const graph = withOfficialJoinShape(
      syntheticTemplate("video_minimax_h3_t2v"),
    ) as Json;
    const nodes = graph.nodes as Json[];
    const guider = nodes.find((node) => node.type === "BasicGuider")!;
    const anchor = nodes.find((node) => node.type === "MiniMaxH3ImageToVideo")!;
    const latent = (anchor.outputs as Json[]).findIndex(
      (output) => output.name === "LATENT",
    );
    const output = (anchor.outputs as Json[])[latent]!;
    output.links = [...(output.links as number[]), 8_001];
    guider.outputs = [{ name: "GUIDER", type: "GUIDER", links: [8_002] }];
    nodes.push({
      id: 8_000,
      type: "SamplerCustomAdvanced",
      mode: 0,
      inputs: [
        { name: "latent_image", type: "LATENT", link: 8_001 },
        { name: "guider", type: "GUIDER", link: 8_002 },
      ],
      outputs: [],
    });
    (graph.links as unknown[]).push(
      [8_001, anchor.id, latent, 8_000, 0, "LATENT"],
      [8_002, guider.id, 0, 8_000, 1, "GUIDER"],
    );
    return graph;
  };
  const segment = (): Json =>
    applySequenceContinuation(
      spliceContextPipeline(template(), {
        taskMode: "t2va",
        userIntent: "A red kite crosses the sky.",
        durationSeconds: 5,
      }),
      joinFields(true),
    ).result.workflow as Json;
  const read = (canvas: Json) =>
    readCanvasModelPatches(canvas, template(), "image_to_video");

  it("reads its own guide and audio VAE as the product's", () => {
    const canvas = segment();
    expect(guidesOf(canvas)).toHaveLength(1);
    // Guard against a vacuous pass: the guide is one of the nodes that were classified.
    expect(
      closureOf(canvas, "image_to_video")!.members.has(guidesOf(canvas)[0]!),
    ).toBe(true);
    expect(read(canvas)).toEqual({
      status: "ready",
      patches: [],
      schedulerPatches: 0,
    });
  });

  it("refuses a guide the user adds behind it", () => {
    const canvas = segment();
    addUserGuide(canvas, guidesOf(canvas)[0]!);
    expect(read(canvas)).toEqual(REFUSED_GUIDE);
  });

  it("refuses the Tail once something else reads it too", () => {
    const canvas = segment();
    const guide = guidesOf(canvas)[0]!;
    const { scope, root } = scopeOf(canvas, guide);
    const nodes = scope.nodes as Json[];
    const tail = nodes.find((node) =>
      String(node.type).endsWith("SequenceContinuationTail"),
    )!;
    const guider = nodes.find((node) => String(node.type).endsWith("Guider"))!;
    const link = 9_000;
    (guider.inputs as Json[]).push({ name: "image", type: "IMAGE", link });
    const images = (tail.outputs as Json[])[0]!;
    images.links = [...(images.links as number[]), link];
    const slot = (guider.inputs as Json[]).length - 1;
    (scope.links as unknown[]).push(
      root
        ? [link, tail.id, 0, guider.id, slot, "IMAGE"]
        : {
            id: link,
            origin_id: tail.id,
            origin_slot: 0,
            target_id: guider.id,
            target_slot: slot,
            type: "IMAGE",
          },
    );

    expect(read(canvas)).toEqual({
      status: "refused",
      failure: "canvas_node_unsupported",
      failureNode: tail.type,
    });
  });
});
