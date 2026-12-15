import { existsSync, readFileSync } from "node:fs";
import { dirname, join as joinPath, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import type { PreparedContinuationFields } from "../src/host/managedPreparedContextContract";
import { segmentSeed } from "../src/host/segmentSeed";
import type { Json } from "../src/host/templateGraphTopology";
import {
  CAPTURE_HANDLE,
  CONSUME_HANDLE,
  fp,
} from "./support/continuationFixtures";
import { visualChildMedia } from "./support/visualReferenceChildFixture";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = joinPath(
  resolve(HERE, "..", ".."),
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
  "video_minimax_h3_r2v.json",
);
// The repository's copy of the reference template carries this seed at its root `RandomNoise`.
const TEMPLATE_SEED = 157368968253448;

const join = (pinned: boolean): PreparedContinuationFields => ({
  join_policy: pinned ? "continuation_v1" : "cut",
  route: "r_g_l",
  pin_frames: pinned ? 39 : 0,
  head_trim_frames: pinned ? 39 : 0,
  generated_frames: pinned ? 175 : 158,
  expected_frames: pinned ? 136 : 158,
  pin_guide: pinned ? "continuation_pin" : null,
  capture_handle: CAPTURE_HANDLE,
  consume_handle: pinned ? CONSUME_HANDLE : null,
});

async function materialize(
  segmentSeedIndex?: number,
  pinned = true,
  withNamedMap = false,
) {
  const {
    inputs,
    prepared,
    rows: bindings,
  } = visualChildMedia(["image"], true);
  return resolveMaterializeRoute({ nodes: [], links: [] }, inputs, {
    admitted: { status: "admitted" },
    signal: undefined,
    artifactScope: undefined,
    loadTemplate: () => {
      const template = JSON.parse(readFileSync(TEMPLATE, "utf8")) as {
        nodes: Json[];
      };
      // The host's installed template names its widgets; the repository's copy does not.
      if (withNamedMap)
        noiseOf(template).widgets_values_named = {
          noise_seed: TEMPLATE_SEED,
          control_after_generate: "randomize",
        };
      return template as unknown as Json;
    },
    readNodeDefinitions: () => ({
      ImageCropV2: {
        nodeData: {
          name: "ImageCropV2",
          input: {
            required: { image: ["IMAGE"], crop_region: ["BOUNDING_BOX"] },
          },
        },
      },
    }),
    nodeDefinitionReadinessReached: () => true,
    preparedSequenceMedia: prepared,
    preparedContinuation: join(pinned),
    ...(segmentSeedIndex === undefined ? {} : { segmentSeedIndex }),
    preparedCanonicalPrompt: {
      schema: "h3.context.production_canonical_lowering.v2",
      canonicalPrompt: inputs.user_intent,
      baseReportFingerprint: fp("7"),
      baseReportRevision: 0,
      overrideRevision: 1,
      reason: "Materialize approved Production segment prompt",
      taskMode: "ref2va",
      bindingRoles: ["reference"],
      bindingAssets: bindings.map((binding) => ({
        assetId: binding.asset_id,
        role: "reference",
        kind: binding.kind,
      })),
    },
  } as never);
}

const noiseOf = (workflow: unknown): Json => {
  const nodes = (workflow as { nodes: Json[] }).nodes.filter(
    (node) => node.type === "RandomNoise",
  );
  expect(nodes).toHaveLength(1);
  return nodes[0]!;
};

// The workflow with the seed node's two seed copies removed: what must stay equal between segments.
const withoutSeed = (workflow: unknown): string => {
  const copy = structuredClone(workflow) as { nodes: Json[] };
  const node = noiseOf(copy);
  (node.widgets_values as unknown[])[0] = null;
  if (node.widgets_values_named !== undefined)
    (node.widgets_values_named as Json).noise_seed = null;
  return JSON.stringify(copy);
};

describe.runIf(existsSync(TEMPLATE))(
  "a Ref2VA child's seed on the pinned reference template bytes",
  () => {
    it("keeps the template's own seed when no position is given", async () => {
      const graph = await materialize();
      expect(noiseOf(graph.candidateWorkflow).widgets_values).toEqual([
        TEMPLATE_SEED,
        "randomize",
      ]);
      expect(graph.ownedReference.authoredWidgetNodeIds).not.toContain(
        String(noiseOf(graph.candidateWorkflow).id),
      );
    });

    it("gives the first position the template's seed, with the graph byte-equal to the unseeded one", async () => {
      const plain = await materialize();
      const first = await materialize(0);
      expect(JSON.stringify(first.candidateWorkflow)).toBe(
        JSON.stringify(plain.candidateWorkflow),
      );
    });

    it("gives each later position its own seed and changes nothing else", async () => {
      const plain = await materialize();
      const seen = new Set<number>();
      for (const index of [0, 1, 2, 5]) {
        const graph = await materialize(index);
        const widgets = noiseOf(graph.candidateWorkflow)
          .widgets_values as unknown[];
        expect(widgets[0]).toBe(segmentSeed(TEMPLATE_SEED, index));
        expect(widgets[1]).toBe("randomize");
        seen.add(widgets[0] as number);
        expect(withoutSeed(graph.candidateWorkflow)).toBe(
          withoutSeed(plain.candidateWorkflow),
        );
        // The product now authors that widget, so the ownership record names the node.
        expect(graph.ownedReference.authoredWidgetNodeIds).toContain(
          String(noiseOf(graph.candidateWorkflow).id),
        );
      }
      expect(seen.size).toBe(4);
    });

    it("reproduces a segment on a retry or a resume: the same position builds the same bytes", async () => {
      for (const pinned of [true, false]) {
        const first = await materialize(3, pinned);
        const again = await materialize(3, pinned);
        expect(JSON.stringify(again.candidateWorkflow)).toBe(
          JSON.stringify(first.candidateWorkflow),
        );
        expect(again.expectedGraphFingerprint).toBe(
          first.expectedGraphFingerprint,
        );
      }
    });

    it("writes the named copy together with the positional one, as the host's installed template carries both", async () => {
      const graph = await materialize(4, true, true);
      const node = noiseOf(graph.candidateWorkflow);
      const expected = segmentSeed(TEMPLATE_SEED, 4);
      expect((node.widgets_values as unknown[])[0]).toBe(expected);
      expect(node.widgets_values_named).toEqual({
        noise_seed: expected,
        control_after_generate: "randomize",
      });
    });
  },
);
