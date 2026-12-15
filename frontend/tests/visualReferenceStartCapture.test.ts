// The Start side of a visual Ref2VA parent: which Context references form a recipe, how the
// qualified capture finds the one Registry and the one native anchor, and what the runner
// accepts as a Start intent. A defect must refuse before any one-shot receipt is spent.
import { describe, expect, it } from "vitest";

import { validateStartIntent } from "../src/host/managedSequenceAuthority";
import type { ManagedSerialSequenceStartIntent } from "../src/host/managedSequenceRunnerContract";
import { decodeVisualSequenceMediaBindingSet } from "../src/host/sequenceMediaBindings";
import { visualSequenceMediaBindingFingerprint } from "../src/host/sequenceMediaBindings";
import { visualRecipeAssets } from "../src/host/visualReferenceRecipe";
import * as capture from "../src/host/visualSequenceMediaCapture";
import {
  VISUAL_BINDING_SET_SCHEMA,
  VISUAL_SETS,
  fp,
  visualEntry,
} from "./support/visualReferenceFixtures";
import {
  parentAssets,
  parentObservers,
  visualParentGraphs,
} from "./support/visualParentGraphFixture";

const names = (kinds: readonly string[]) => kinds.join("+");
const candidate = (asset_id: string, kind: string, ordinal = 1) => ({
  asset_id,
  kind,
  label: asset_id,
  ordinal,
  paired_with: null,
});

describe("visual recipe assets of a Context", () => {
  it.each(VISUAL_SETS.map((kinds) => [names(kinds), kinds] as const))(
    "derives the %s recipe in registry order with the reference role",
    (_name, kinds) => {
      const candidates = [
        ...kinds
          .filter((kind) => kind === "video")
          .map((kind, index) => candidate("video_1", kind, index + 2)),
        ...kinds
          .filter((kind) => kind === "image")
          .map((kind) => candidate("image_1", kind, 1)),
      ];
      expect(visualRecipeAssets(candidates)).toEqual(parentAssets(kinds));
    },
  );

  it("ignores audio candidates because a visual child never carries them", () => {
    expect(
      visualRecipeAssets([
        candidate("image_1", "image"),
        candidate("video_1", "video", 2),
        candidate("video_1_audio", "audio", 3),
        candidate("audio_1", "audio", 4),
      ]),
    ).toEqual(parentAssets(["image", "video"]));
  });

  it.each([
    ["no candidates", []],
    ["audio only", [candidate("audio_1", "audio")]],
    [
      "two images",
      [candidate("image_1", "image"), candidate("image_2", "image", 2)],
    ],
    [
      "two videos",
      [candidate("video_1", "video"), candidate("video_2", "video", 2)],
    ],
    ["a foreign image id", [candidate("first_frame_1", "image")]],
    ["a foreign video id", [candidate("video_2", "video")]],
    ["a kind that does not match its slot id", [candidate("image_1", "video")]],
  ])("does not treat %s as a recipe", (_name, candidates) => {
    expect(visualRecipeAssets(candidates)).toBeUndefined();
  });
});

describe("qualified visual capture at Start", () => {
  it.each(VISUAL_SETS.map((kinds) => [names(kinds), kinds] as const))(
    "reads the %s set through the Product Shell chain with one receipt per row in order",
    async (_name, kinds) => {
      const g = visualParentGraphs(kinds);
      const observe = parentObservers();
      const set = await capture.captureQualifiedVisualSequenceMediaBindings(
        g.visible,
        g.compiled,
        g.shell,
        g.assets,
        observe,
      );
      expect(set.entries.map((row) => [row.asset_id, row.kind])).toEqual(
        g.assets.map((row) => [row.asset_id, row.kind]),
      );
      expect(observe.image).toHaveBeenCalledTimes(
        kinds.filter((kind) => kind === "image").length,
      );
      expect(observe.video).toHaveBeenCalledTimes(
        kinds.filter((kind) => kind === "video").length,
      );
      // The qualified path only adds the chain lookup; the set itself is the plain capture's.
      const plain = await capture.captureVisualSequenceMediaBindings(
        g.visible,
        g.compiled,
        g.registry,
        g.native,
        g.assets,
        parentObservers(),
      );
      expect(visualSequenceMediaBindingFingerprint(set)).toBe(
        visualSequenceMediaBindingFingerprint(plain),
      );
    },
  );

  it("never selects a Registry that is not on the Product Shell chain", async () => {
    const g = visualParentGraphs(["image"]);
    // A decoy Registry with its own loader, which a first-Registry search would pick.
    g.visible.nodes.unshift({
      id: "decoy",
      type: "MiniMaxH3ReferenceRegistry",
      inputs: [],
      widgets_values: [],
    });
    g.compiled.output.decoy = {
      class_type: "MiniMaxH3ReferenceRegistry",
      inputs: {},
    };
    const observe = parentObservers();
    const set = await capture.captureQualifiedVisualSequenceMediaBindings(
      g.visible,
      g.compiled,
      g.shell,
      g.assets,
      observe,
    );
    expect(set.entries[0]!.registry_endpoint.node_id).toBe(g.registry);
  });

  it("finds a native anchor inside a subgraph instance", async () => {
    const g = visualParentGraphs(["image", "video"], { nested: true });
    const set = await capture.captureQualifiedVisualSequenceMediaBindings(
      g.visible,
      g.compiled,
      g.shell,
      g.assets,
      parentObservers(),
    );
    expect(set.entries).toHaveLength(2);
  });

  it.each([
    [
      "a Product Shell of another type",
      "changed",
      (g: ReturnType<typeof visualParentGraphs>) => {
        g.seen(g.shell).type = "Foreign";
      },
    ],
    [
      "a missing report link",
      "changed",
      (g: ReturnType<typeof visualParentGraphs>) => {
        delete g.compile(g.shell).inputs.report;
      },
    ],
    [
      "a Validator of another type",
      "changed",
      (g: ReturnType<typeof visualParentGraphs>) => {
        g.seen("validator").type = "Foreign";
      },
    ],
    [
      "a Plan missing from the visible graph",
      "unavailable",
      (g: ReturnType<typeof visualParentGraphs>) => {
        g.visible.nodes.splice(
          g.visible.nodes.findIndex((row) => row.id === "plan"),
          1,
        );
      },
    ],
    [
      "a Registry missing from the compiled graph",
      "unavailable",
      (g: ReturnType<typeof visualParentGraphs>) => {
        delete g.compiled.output.registry;
      },
    ],
    [
      "no native anchor in the compiled graph",
      "unavailable",
      (g: ReturnType<typeof visualParentGraphs>) => {
        delete g.compiled.output.native;
      },
    ],
    [
      "two native anchors in the compiled graph",
      "changed",
      (g: ReturnType<typeof visualParentGraphs>) => {
        g.compiled.output.second = {
          class_type: "MiniMaxH3ReferenceToVideo",
          inputs: {},
        };
      },
    ],
    [
      "a native anchor whose instance is missing from the visible graph",
      "unavailable",
      (g: ReturnType<typeof visualParentGraphs>) => {
        const nested = visualParentGraphs(["image"], { nested: true });
        g.compiled.output = nested.compiled.output;
        g.visible.nodes = nested.visible.nodes.filter(
          (row) => row.id !== "instance",
        );
        g.visible.links = nested.visible.links;
      },
    ],
    [
      "a locator that is not a safe input path",
      "changed",
      (g: ReturnType<typeof visualParentGraphs>) => {
        g.compile("loader0").inputs.image = "../outside.png";
      },
    ],
  ] as const)(
    "refuses %s as %s before any receipt is requested",
    async (_name, category, mutate) => {
      const g = visualParentGraphs(["image"]);
      mutate(g);
      const observe = parentObservers();
      await expect(
        capture.captureQualifiedVisualSequenceMediaBindings(
          g.visible,
          g.compiled,
          g.shell,
          g.assets,
          observe,
        ),
      ).rejects.toMatchObject({ category: `sequence_media_${category}` });
      expect(observe.image).not.toHaveBeenCalled();
      expect(observe.video).not.toHaveBeenCalled();
    },
  );

  it("refuses an asset list the recipe does not allow", async () => {
    const g = visualParentGraphs(["image"]);
    await expect(
      capture.captureQualifiedVisualSequenceMediaBindings(
        g.visible,
        g.compiled,
        g.shell,
        [],
        parentObservers(),
      ),
    ).rejects.toMatchObject({ category: "sequence_media_changed" });
  });
});

describe("the runner's Start intent for a Ref2VA parent", () => {
  const authorization = {
    workspace_handle: "pw_" + "a".repeat(40),
    expected_workspace_revision: 1,
    expected_workspace_fingerprint: fp("1"),
    expected_plan_fingerprint: fp("2"),
    generation_plan_fingerprint: fp("3"),
    compiler_fingerprint: fp("4"),
    host_capability_fingerprint: fp("5"),
    generation_acceleration: {
      reference_to_video: { mode: "lightning" as const, steps: 6 },
    },
    explicit_intent: "generate_approved_sequence" as const,
  };
  const intent = (
    overrides: Record<string, unknown> = {},
  ): ManagedSerialSequenceStartIntent =>
    ({
      authorization,
      qualificationFingerprint: fp("6"),
      segmentIds: ["segment.1"],
      ...overrides,
    }) as ManagedSerialSequenceStartIntent;
  const visualSet = (kinds: readonly ("image" | "video")[]) =>
    decodeVisualSequenceMediaBindingSet({
      schema: VISUAL_BINDING_SET_SCHEMA,
      entries: kinds.map(visualEntry),
    });

  it.each(VISUAL_SETS.map((kinds) => [names(kinds), kinds] as const))(
    "admits a ref2va intent with the %s retained set",
    (_name, kinds) => {
      expect(() =>
        validateStartIntent(
          intent({
            sequenceTaskMode: "ref2va",
            mediaBindings: visualSet(kinds),
          }),
        ),
      ).not.toThrow();
    },
  );

  it("admits a binding-free ref2va intent that no product flow forms, because readiness holds a non-recipe parent; the backend refuses it (test_a_binding_free_start_is_refused_for_a_ref2va_parent_outside_the_closed_recipes)", () => {
    expect(() =>
      validateStartIntent(intent({ sequenceTaskMode: "ref2va" })),
    ).not.toThrow();
  });

  it.each([
    [
      "frame bindings on a ref2va intent",
      {
        sequenceTaskMode: "ref2va",
        mediaBindings: {
          schema: "h3.context.sequence_media_binding_set.v1",
          entries: [],
        },
      },
      { code: "invalid_start_intent" },
    ],
    [
      "a visual set on a T2VA intent",
      { mediaBindings: visualSet(["image"]) },
      { code: "invalid_start_intent" },
    ],
    [
      "an unknown mode",
      { sequenceTaskMode: "ref2video" },
      { code: "invalid_start_intent" },
    ],
    [
      "a visual set on a frame intent",
      { sequenceTaskMode: "i2va", mediaBindings: visualSet(["image"]) },
      { category: "sequence_media_binding_invalid" },
    ],
    [
      "a visual set with an extra key",
      {
        sequenceTaskMode: "ref2va",
        mediaBindings: { ...visualSet(["image"]), extra: 1 },
      },
      { category: "sequence_media_binding_invalid" },
    ],
  ])("refuses %s", (_name, overrides, expected) => {
    let thrown: unknown;
    try {
      validateStartIntent(intent(overrides));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject(expected);
  });
});
