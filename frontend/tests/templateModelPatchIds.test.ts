import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import type { MaterializeRouteOptions } from "../src/host/appModeRoutes";
import type { ModelPatch } from "../src/host/canvasModelPatchesWire";
import type { PreparedContinuationFields } from "../src/host/managedPreparedContextContract";
import { observeOwnedGraph } from "../src/host/ownedGraphIdentity";
import type { OwnedGraphReference } from "../src/host/ownedGraphIdentity";
import { applySequenceContinuation } from "../src/host/sequenceContinuationMaterialization";
import type { FastGenerationRequest } from "../src/host/templateAcceleration";
import { AppModeError } from "../src/host/appModeError";
import { TemplateSpliceError } from "../src/host/templateGraphTopology";
import { spliceContextPipeline } from "../src/host/templateMaterialization";
import { writeModelPatches } from "../src/host/templateModelPatches";
import { subgraphInstanceRegistry } from "./support/hostBehaviourCatalogue";
import {
  cloneGraph,
  subgraphLightningGraph,
  syntheticDefinition,
} from "./support/lightningSwitchFixture";
import {
  familySpecs,
  installedInventory,
  nodeDefinitions,
} from "./support/officialAssetInventoryFixture";
import { CAPTURE_HANDLE, CONSUME_HANDLE } from "./support/continuationFixtures";
import { preparedSequenceMediaFixture } from "./support/preparedSequenceMediaFixture";

type Json = Record<string, any>;

/**
 * Graph ids are one space per kind: the served template's `last_node_id` and `last_link_id` cover
 * the root and every subgraph definition together, and the host renumbers an id that two scopes
 * share. These tests hold the writer of the canvas's model patches to that space, in the shape of
 * the real image-family templates (a definition holder, with the root's link ids ahead of the
 * definition's own) and, where the pinned bytes exist, on the templates themselves.
 */

const LORA: ModelPatch = {
  kind: "lora",
  lora_name: "user-style.safetensors",
  strength_model: 0.4,
};
const SHIFT: ModelPatch = {
  kind: "sigma_shift",
  shift_video: 9,
  shift_audio: 2.5,
};
const SECOND_LORA: ModelPatch = {
  kind: "lora",
  lora_name: "second-style.safetensors",
  strength_model: 0.7,
};

/** The patch lists the item must hold for, with how many leading patches the scheduler follows. */
const SHAPES: readonly (readonly [string, readonly ModelPatch[], number])[] = [
  ["one LoRA", [LORA], 0],
  ["a LoRA and a sigma shift, scheduler follows the first", [LORA, SHIFT], 1],
  ["a LoRA and a sigma shift, scheduler follows both", [LORA, SHIFT], 2],
  ["two LoRAs and a sigma shift", [LORA, SECOND_LORA, SHIFT], 0],
];

const rowId = (row: unknown): number =>
  Array.isArray(row) ? Number(row[0]) : Number((row as Json).id);

type Space = Readonly<{
  /** `root` or the definition's id, with its own node ids, link ids and recorded counters. */
  scope: string;
  nodes: readonly number[];
  links: readonly number[];
  lastNode: number | undefined;
  lastLink: number | undefined;
}>;

function spaces(workflow: Json): readonly Space[] {
  const counter = (value: unknown) =>
    typeof value === "number" ? value : undefined;
  const root: Space = {
    scope: "root",
    nodes: (workflow.nodes as Json[]).map((node) => Number(node.id)),
    links: ((workflow.links as unknown[]) ?? []).map(rowId),
    lastNode: counter(workflow.last_node_id),
    lastLink: counter(workflow.last_link_id),
  };
  const definitions = ((workflow.definitions?.subgraphs as Json[]) ?? []).map(
    (definition): Space => ({
      scope: `definition ${String(definition.id).slice(0, 8)}`,
      nodes: (definition.nodes as Json[]).map((node) => Number(node.id)),
      links: ((definition.links as unknown[]) ?? []).map(rowId),
      lastNode: counter(definition.state?.lastNodeId),
      lastLink: counter(definition.state?.lastLinkId),
    }),
  );
  return [root, ...definitions];
}

/** Every id that more than one scope, or one scope twice, holds, as `kind id: where`. */
function duplicateIds(workflow: Json): string[] {
  const out: string[] = [];
  for (const kind of ["nodes", "links"] as const) {
    const seen = new Map<number, string[]>();
    for (const space of spaces(workflow))
      for (const id of space[kind])
        seen.set(id, [...(seen.get(id) ?? []), space.scope]);
    for (const [id, where] of seen)
      if (where.length > 1) out.push(`${kind} ${id}: ${where.join(" + ")}`);
  }
  return out;
}

/** The counters that sit below an id they must cover, as `where kind counter < max`. */
function counterShortfalls(workflow: Json): string[] {
  const all = spaces(workflow);
  const highest = (kind: "nodes" | "links") =>
    Math.max(...all.flatMap((space) => space[kind]));
  const out: string[] = [];
  const root = all[0]!;
  // The root counters are the graph's own: they cover the root and every definition together.
  if (root.lastNode !== undefined && root.lastNode < highest("nodes"))
    out.push(`root last_node_id ${root.lastNode} < ${highest("nodes")}`);
  if (root.lastLink !== undefined && root.lastLink < highest("links"))
    out.push(`root last_link_id ${root.lastLink} < ${highest("links")}`);
  for (const space of all.slice(1)) {
    const ownNodes = Math.max(...space.nodes);
    const ownLinks = Math.max(...space.links);
    if (space.lastNode !== undefined && space.lastNode < ownNodes)
      out.push(`${space.scope} lastNodeId ${space.lastNode} < ${ownNodes}`);
    if (space.lastLink !== undefined && space.lastLink < ownLinks)
      out.push(`${space.scope} lastLinkId ${space.lastLink} < ${ownLinks}`);
  }
  return out;
}

const expectOneIdSpace = (workflow: Json): void => {
  expect(duplicateIds(workflow)).toEqual([]);
  expect(counterShortfalls(workflow)).toEqual([]);
};

describe("the id space of a definition holder, in the shape of the image-family templates", () => {
  /**
   * The i2v template's shape: the root already holds a link (and a node) with the id one past the
   * definition's own maximum, and the root counters are ahead of the definition's.
   */
  function rootAhead(): Json {
    const { workflow, ids } = subgraphLightningGraph(700, 900);
    const definition = syntheticDefinition(workflow);
    const maxOf = (rows: unknown) =>
      Math.max(...(rows as unknown[]).map(rowId));
    // The t2v and i2v shape: the scheduler takes the switch's output, so a patch count that the
    // scheduler follows has a link to re-point.
    const schedulerLink = maxOf(definition.links) + 1;
    const scheduler = (definition.nodes as Json[]).find(
      (node) => node.id === ids.scheduler,
    )!;
    const origin = (definition.nodes as Json[]).find(
      (node) => node.id === ids.modelSwitch,
    )!;
    const input = (scheduler.inputs as Json[]).find(
      (entry) => entry.name === "model",
    )!;
    input.link = schedulerLink;
    (origin.outputs as Json[])[0]!.links = [
      ...(((origin.outputs as Json[])[0]!.links as number[] | undefined) ?? []),
      schedulerLink,
    ];
    (definition.links as unknown[]).push({
      id: schedulerLink,
      origin_id: ids.modelSwitch,
      origin_slot: 0,
      target_id: ids.scheduler,
      target_slot: (scheduler.inputs as Json[]).indexOf(input),
      type: "MODEL",
    });
    const nextNode = maxOf(definition.nodes) + 1;
    const nextLink = maxOf(definition.links) + 1;
    (workflow.nodes as Json[]).push({
      id: nextNode,
      type: "Note",
      mode: 0,
      inputs: [],
      outputs: [],
      widgets_values: [],
    });
    (workflow.links as unknown[]).push([
      nextLink,
      nextNode,
      0,
      900,
      0,
      "MODEL",
    ]);
    workflow.last_node_id = Math.max(900, nextNode);
    workflow.last_link_id = nextLink;
    definition.state = { lastNodeId: nextNode - 1, lastLinkId: nextLink - 1 };
    return workflow as Json;
  }

  it("starts from a graph that is itself one id space", () => {
    expectOneIdSpace(rootAhead());
  });

  it.each(SHAPES)(
    "keeps one id space after writing %s",
    (_name, patches, schedulerPatches) => {
      const source = rootAhead();
      const written = writeModelPatches(cloneGraph(source), {
        patches,
        schedulerPatches,
        hostLoras: undefined,
      }) as Json;
      expectOneIdSpace(written);
    },
  );
});

const TEMPLATES = join(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
);
const PINNED_PRESENT = existsSync(TEMPLATES);
const pinned = (name: string): Json =>
  JSON.parse(readFileSync(join(TEMPLATES, `${name}.json`), "utf8")) as Json;

const TURBO_SPEC = familySpecs("image_to_video").find(
  (spec) => spec.slot === "image_turbo_lora",
)!;
const PATCH_FILES = [LORA, SECOND_LORA].map((patch) =>
  patch.kind === "lora" ? patch.lora_name : "",
);

/**
 * The first segment of a longer video, as Generate materializes it: the served template, the
 * canvas's patches written, then the context splice.
 */
async function materializeRoute(
  mode: "t2va" | "i2va",
  template: string,
  patches: readonly ModelPatch[],
  options: {
    fast: boolean;
    schedulerPatches: number;
    /** Changes the served template before the route reads it (a refusal case). */
    mutate?: (workflow: Json) => void;
  },
): Promise<Readonly<{ workflow: Json; ownedReference: OwnedGraphReference }>> {
  const base = installedInventory("image_to_video").inventory;
  const inventory: Record<string, string[]> = Object.fromEntries(
    Object.entries(base).map(([category, files]) => [category, [...files]]),
  );
  (inventory[TURBO_SPEC.folderCategory] ??= []).push(...PATCH_FILES);
  const registry = subgraphInstanceRegistry(nodeDefinitions(inventory));
  const request: FastGenerationRequest = {
    source: "setting",
    enabled: options.fast,
    lightningSteps: 6,
    normalSteps: 33,
  };
  // A frame child binds the media the sequence prepared; the fixture is the one the route's own
  // tests use, so the route reaches the splice instead of refusing a missing source.
  const media =
    mode === "i2va"
      ? preparedSequenceMediaFixture("i2va", "i2va", false)
      : null;
  const route: MaterializeRouteOptions = {
    signal: undefined,
    artifactScope: undefined,
    preparedCanonicalPrompt: undefined,
    loadTemplate: async () => {
      const served = pinned(template);
      options.mutate?.(served);
      return served;
    },
    readNodeDefinitions: () => registry.registry,
    nodeDefinitionReadinessReached: () => true,
    admitted: { status: "admitted" },
    fastGeneration: request,
    canvasParameters: {
      model_patches: patches,
      scheduler_patches: options.schedulerPatches,
    },
    ...(media === null
      ? {}
      : {
          // A sequence child runs the values stored on its authorization, never the route's own
          // option, so the patches travel on the prepared media.
          preparedSequenceMedia: {
            ...media.prepared,
            canvasParameters: {
              model_patches: patches,
              scheduler_patches: options.schedulerPatches,
            },
          },
        }),
  };
  const inputs =
    media === null
      ? ({
          task_mode: mode,
          user_intent: "A quiet landscape.",
          duration_milliseconds: 5167,
          frame_count: 124,
        } as Parameters<typeof resolveMaterializeRoute>[1])
      : media.inputs;
  const result = await resolveMaterializeRoute(
    { nodes: [], links: [] },
    inputs,
    route,
  );
  const workflow = result.candidateWorkflow as Json;
  // Guard against a vacuous pass: the route must really have written every patch it was given.
  const written = [
    ...(workflow.nodes as Json[]),
    ...((workflow.definitions?.subgraphs as Json[]) ?? []).flatMap(
      (definition) => definition.nodes as Json[],
    ),
  ].filter((node) =>
    ["LoraLoaderModelOnly", "MiniMaxH3SigmaShift"].includes(String(node.type)),
  );
  const userNodes = written.filter((node) =>
    patches.some((patch) =>
      patch.kind === "lora"
        ? node.type === "LoraLoaderModelOnly" &&
          (node.widgets_values as unknown[])[0] === patch.lora_name
        : node.type === "MiniMaxH3SigmaShift",
    ),
  );
  expect(userNodes).toHaveLength(patches.length);
  return { workflow, ownedReference: result.ownedReference };
}

const materialize = async (
  ...args: Parameters<typeof materializeRoute>
): Promise<Json> => (await materializeRoute(...args)).workflow;

describe.skipIf(!PINNED_PRESENT)(
  "the pinned image-family templates (the served bytes)",
  () => {
    const TEMPLATE_NAMES = [
      "video_minimax_h3_t2v",
      "video_minimax_h3_i2v",
      "video_minimax_h3_r2v",
    ] as const;

    it.each(TEMPLATE_NAMES)("%s is itself one id space", (name) => {
      expectOneIdSpace(pinned(name));
    });

    describe("after the patch write", () => {
      for (const name of TEMPLATE_NAMES)
        it.each(SHAPES)(`${name}: %s`, (_shape, patches, schedulerPatches) => {
          const written = writeModelPatches(pinned(name), {
            patches,
            schedulerPatches,
            hostLoras: undefined,
          }) as Json;
          expectOneIdSpace(written);
        });
    });

    describe("after the real context splice of the first segment", () => {
      const ROUTES = [
        ["t2va", "video_minimax_h3_t2v"],
        ["i2va", "video_minimax_h3_i2v"],
      ] as const;
      for (const [mode, template] of ROUTES)
        for (const fast of [true, false])
          it.each(SHAPES)(
            `${mode} on ${template}, fast generation ${fast ? "on" : "off"}: %s`,
            async (_shape, patches, schedulerPatches) => {
              const workflow = await materialize(mode, template, patches, {
                fast,
                schedulerPatches,
              });
              expectOneIdSpace(workflow);
            },
          );
    });
  },
);

/**
 * A model of the host's documented renumbering, NOT a proof of the host's behaviour: when a node or
 * link id is held by the root and by a definition, the root's row takes a new id (the adversarial
 * side, because the root rows are the ones the owned-graph check fingerprints). Every reference to
 * the row follows it, so the result is a valid graph that differs only in the renamed ids.
 */
function renumberRootDuplicates(source: Json): Json {
  const workflow = structuredClone(source);
  const definitions = (workflow.definitions?.subgraphs as Json[]) ?? [];
  const insideNodes = new Set(
    definitions.flatMap((definition) =>
      (definition.nodes as Json[]).map((node) => Number(node.id)),
    ),
  );
  const insideLinks = new Set(
    definitions.flatMap((definition) =>
      ((definition.links as unknown[]) ?? []).map(rowId),
    ),
  );
  const all = spaces(workflow);
  let nextNode = Math.max(...all.flatMap((space) => space.nodes)) + 1;
  let nextLink = Math.max(...all.flatMap((space) => space.links)) + 1;
  const nodeMap = new Map<number, number>();
  const linkMap = new Map<number, number>();
  for (const node of workflow.nodes as Json[])
    if (insideNodes.has(Number(node.id)))
      nodeMap.set(Number(node.id), nextNode++);
  for (const row of workflow.links as unknown[])
    if (insideLinks.has(rowId(row))) linkMap.set(rowId(row), nextLink++);
  for (const node of workflow.nodes as Json[]) {
    for (const input of (node.inputs as Json[]) ?? [])
      if (typeof input.link === "number" && linkMap.has(input.link))
        input.link = linkMap.get(input.link);
    for (const output of (node.outputs as Json[]) ?? [])
      if (Array.isArray(output.links))
        output.links = output.links.map((id: number) => linkMap.get(id) ?? id);
    if (nodeMap.has(Number(node.id))) node.id = nodeMap.get(Number(node.id));
  }
  for (const row of workflow.links as unknown[][]) {
    row[0] = linkMap.get(Number(row[0])) ?? row[0];
    row[1] = nodeMap.get(Number(row[1])) ?? row[1];
    row[3] = nodeMap.get(Number(row[3])) ?? row[3];
  }
  return workflow;
}

describe.skipIf(!PINNED_PRESENT)(
  "the owned-graph check against a host that renumbers a shared id (a model, not a host proof)",
  () => {
    const fingerprintAfterRenumbering = (
      workflow: Json,
      reference: OwnedGraphReference,
    ) =>
      observeOwnedGraph(renumberRootDuplicates(workflow), reference)
        .fingerprint;

    it("sees a changed graph when a root row it owns is renumbered (the stand-in is not vacuous)", async () => {
      const { workflow, ownedReference } = await materializeRoute(
        "t2va",
        "video_minimax_h3_t2v",
        [LORA],
        { fast: true, schedulerPatches: 0 },
      );
      const ownedLink = Number(ownedReference.linkIds[0]);
      const poisoned = structuredClone(workflow);
      // Re-create the defect on purpose: a definition link that takes an owned root link's id.
      (poisoned.definitions.subgraphs[0].links as unknown[]).push({
        id: ownedLink,
        origin_id: 6,
        origin_slot: 0,
        target_id: 6,
        target_slot: 0,
        type: "MODEL",
      });
      expect(duplicateIds(poisoned)).not.toEqual([]);
      expect(fingerprintAfterRenumbering(poisoned, ownedReference)).not.toBe(
        observeOwnedGraph(poisoned, ownedReference).fingerprint,
      );
    });

    it.each(["t2va", "i2va"] as const)(
      "%s: the owned fingerprint survives the renumbering because no id is shared",
      async (mode) => {
        for (const [, patches, schedulerPatches] of SHAPES) {
          const { workflow, ownedReference } = await materializeRoute(
            mode,
            mode === "t2va" ? "video_minimax_h3_t2v" : "video_minimax_h3_i2v",
            patches,
            { fast: true, schedulerPatches },
          );
          expect(fingerprintAfterRenumbering(workflow, ownedReference)).toBe(
            observeOwnedGraph(workflow, ownedReference).fingerprint,
          );
        }
      },
    );
  },
);

describe.skipIf(!PINNED_PRESENT)(
  "a template the writer refuses reaches the panel as incompatible_seam",
  () => {
    // The served t2v template carries a root counter that is not a whole number. Its guider sits
    // in a subgraph definition, so the writer takes the one id space of the template, refuses the
    // counter, and raises `model_patch_seam` (a `TemplateSpliceError`). The route turns every
    // splice error except `too_many_references` into `incompatible_seam`; this is the one place
    // that decides the code the person sees. The template is loaded by the test, so no asset
    // resolution runs and the other source of `incompatible_seam` is ruled out.
    const corrupt = (workflow: Json): void => {
      workflow.last_link_id = "not-a-number";
    };
    const options = { fast: false, schedulerPatches: 0 } as const;

    it("the writer itself raises model_patch_seam on that template", () => {
      const workflow = pinned("video_minimax_h3_t2v");
      corrupt(workflow);

      let thrown: unknown;
      try {
        writeModelPatches(workflow, {
          patches: [LORA],
          schedulerPatches: 0,
          hostLoras: undefined,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(TemplateSpliceError);
      expect((thrown as TemplateSpliceError).code).toBe("model_patch_seam");
    });

    it("the same route accepts the template without that corruption", async () => {
      await expect(
        materializeRoute("t2va", "video_minimax_h3_t2v", [LORA], options),
      ).resolves.toBeDefined();
    });

    it("the route turns that splice error into incompatible_seam with the splice-branch message", async () => {
      let thrown: unknown;
      try {
        await materializeRoute("t2va", "video_minimax_h3_t2v", [LORA], {
          ...options,
          mutate: corrupt,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(AppModeError);
      expect((thrown as AppModeError).code).toBe("incompatible_seam");
      // Only a splice or an asset error gets this sentence; a template that could not be read
      // gets another one, so this is not the unreadable-template branch.
      // `AppModeError` prefixes its message with the code.
      expect((thrown as AppModeError).message).toBe(
        "incompatible_seam: the pinned generation template no longer carries the expected splice point",
      );
    });
  },
);

describe("a definition holder whose id space cannot be trusted refuses before writing", () => {
  /** The refusal is the seam refusal, and the writer's input is exactly what it was. */
  const expectSeamRefusal = (workflow: Json): void => {
    const before = structuredClone(workflow);
    let thrown: unknown;
    try {
      writeModelPatches(workflow, {
        patches: [LORA],
        schedulerPatches: 0,
        hostLoras: undefined,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TemplateSpliceError);
    expect((thrown as TemplateSpliceError).code).toBe("model_patch_seam");
    expect(workflow).toEqual(before);
  };

  const base = (): Json => subgraphLightningGraph(700, 900).workflow as Json;

  it("refuses a definition that holds one id twice", () => {
    const workflow = base();
    const nodes = syntheticDefinition(workflow).nodes as Json[];
    nodes.push({ ...nodes[0]! });
    expectSeamRefusal(workflow);
  });

  it("refuses a counter that is not a whole number", () => {
    const workflow = base();
    workflow.last_link_id = "not-a-number";
    expectSeamRefusal(workflow);
  });

  it("refuses a definition whose state counter is not a number", () => {
    const workflow = base();
    syntheticDefinition(workflow).state = { lastNodeId: "x", lastLinkId: 1 };
    expectSeamRefusal(workflow);
  });
});

describe.skipIf(!PINNED_PRESENT)(
  "a text-only continuous join over the patched template (the shared definition and the join's own)",
  () => {
    const JOIN: PreparedContinuationFields = {
      join_policy: "continuation_v1",
      route: "r_g_l",
      pin_frames: 39,
      head_trim_frames: 39,
      generated_frames: 175,
      expected_frames: 136,
      pin_guide: "continuation_pin",
      capture_handle: CAPTURE_HANDLE,
      consume_handle: CONSUME_HANDLE,
    };

    it("leaves the root counters where they were when there are no patches (the join's own convention)", () => {
      const base = spliceContextPipeline(pinned("video_minimax_h3_t2v"), {
        taskMode: "t2va",
        userIntent: "A red kite crosses the sky.",
        durationSeconds: 5,
      });
      const { result } = applySequenceContinuation(base, JOIN);
      expect(duplicateIds(result.workflow as Json)).toEqual([]);
      expect(
        counterShortfalls(result.workflow as Json).some((line) =>
          line.startsWith("root"),
        ),
      ).toBe(true);
    });

    it.each(SHAPES)(
      "holds one id space and keeps the join's ids apart from the patches: %s",
      (_shape, patches, schedulerPatches) => {
        const patched = writeModelPatches(pinned("video_minimax_h3_t2v"), {
          patches,
          schedulerPatches,
          hostLoras: undefined,
        });
        const base = spliceContextPipeline(patched, {
          taskMode: "t2va",
          userIntent: "A red kite crosses the sky.",
          durationSeconds: 5,
        });
        const { result, scope } = applySequenceContinuation(base, JOIN);
        const workflow = result.workflow as Json;
        expect(duplicateIds(workflow)).toEqual([]);
        // The join keeps its own ids in its private definition and raises that definition's
        // counters; the root's counters are not part of the join's contract, and the join does not
        // move them with or without patches. Every definition's own counters must cover its ids.
        expect(
          counterShortfalls(workflow).filter(
            (line) => !line.startsWith("root"),
          ),
        ).toEqual([]);

        const definitions = workflow.definitions.subgraphs as Json[];
        expect(definitions.length).toBeGreaterThan(1);
        const shared = definitions.find(
          (definition) => definition.id !== scope!.definitionId,
        )!;
        const patchNodeIds = (shared.nodes as Json[])
          .filter((node) =>
            ["LoraLoaderModelOnly", "MiniMaxH3SigmaShift"].includes(
              String(node.type),
            ),
          )
          .map((node) => String(node.id));
        expect(patchNodeIds).toHaveLength(patches.length);
        const patchLinkIds = (shared.links as Json[])
          .filter(
            (link) =>
              patchNodeIds.includes(String(link.origin_id)) ||
              patchNodeIds.includes(String(link.target_id)),
          )
          .map((link) => String(link.id));
        for (const id of [...patchNodeIds, ...patchLinkIds]) {
          expect(scope!.nodeIds).not.toContain(id);
          expect(scope!.linkIds).not.toContain(id);
        }
      },
    );
  },
);
