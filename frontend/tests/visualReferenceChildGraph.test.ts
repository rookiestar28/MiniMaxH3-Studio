import { describe, expect, it } from "vitest";
import {
  compiledOutputNodes,
  isSafeCompiledPromptEnvelope,
  type AppModeInputs,
} from "../src/host/appModeContract";
import { H3_NODE_TYPES } from "../src/host/graphAdapter";
import { matchesPreparedSequenceMedia } from "../src/host/preparedSequenceAdmission";
import { createPreparedSequenceGraphGuard } from "../src/host/preparedSequenceGraph";
import {
  applyPreparedSequenceCrops,
  resolvePreparedSequenceSpliceMedia,
} from "../src/host/preparedSequenceMedia";
import type { Json } from "../src/host/templateMaterialization";
import { withCompiledPackIdentity } from "./support/compiledMetadataFixture";
import {
  CROP_REGION,
  completeVisualChild,
  expectedVisualSpliceMedia,
  visualChildMedia,
  visualChildSplice,
  type CompletedVisualChild,
} from "./support/visualReferenceChildFixture";
import {
  VISUAL_SETS,
  type VisualKind,
} from "./support/visualReferenceFixtures";

// A binding refusal carries `category`; an App Mode refusal carries `code`. Both name the same
// closed vocabulary, so the helper pins whichever the thrown error exposes.
const refuses = (run: () => unknown, code: string) => {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  const raised = caught as { code?: string; category?: string } | undefined;
  expect(raised, "the call must refuse").toBeDefined();
  expect(raised?.code ?? raised?.category).toBe(code);
};
const label = (kinds: readonly VisualKind[]) => kinds.join("+");
const CASES = VISUAL_SETS.flatMap((kinds) =>
  [false, true].map((cropped) => [label(kinds), kinds, cropped] as const),
);

describe("visual Ref2VA child: private splice request", () => {
  it.each(VISUAL_SETS.map((kinds) => [label(kinds), kinds] as const))(
    "turns the retained %s set into the ordered loader request and nothing else",
    (_name, kinds) => {
      const { inputs, prepared } = visualChildMedia(kinds);
      expect(resolvePreparedSequenceSpliceMedia(inputs, prepared)).toEqual(
        expectedVisualSpliceMedia(kinds),
      );
    },
  );

  const mutate = (
    name: string,
    kinds: readonly VisualKind[],
    change: (inputs: Record<string, unknown>) => void,
    code = "sequence_media_changed",
  ) => ({ name, kinds, change, code });
  const SELECTOR_AND_SHAPE = [
    mutate("a frame selector", ["image"], (i) => (i.first_frame_source = "80")),
    mutate("a last-frame selector", ["image"], (i) => {
      i.last_frame_source = "80";
    }),
    mutate("an audio selector", ["image"], (i) => {
      i.reference_audio_sources = ["79"];
    }),
    mutate("a canvas crop table", ["image"], (i) => {
      i.image_crops = {};
    }),
    mutate("a frame task mode", ["image"], (i) => (i.task_mode = "i2va")),
    mutate("a text-only task mode", ["image"], (i) => (i.task_mode = "t2va")),
    mutate("a wrong image selector", ["image"], (i) => {
      i.reference_image_sources = ["81"];
    }),
    mutate("a wrong video selector", ["video"], (i) => {
      i.reference_video_sources = ["81"];
    }),
    mutate("an image selector missing", ["image"], (i) => {
      delete i.reference_image_sources;
    }),
    mutate("an extra image selector", ["image"], (i) => {
      i.reference_image_sources = ["80", "82"];
    }),
    mutate("a video selector on an image-only set", ["image"], (i) => {
      i.reference_video_sources = ["81"];
    }),
    mutate("an included soundtrack", ["video"], (i) => {
      i.reference_video_soundtrack = "included";
    }),
    mutate("an unavailable soundtrack", ["video"], (i) => {
      i.reference_video_soundtrack = "unavailable";
    }),
    mutate("a missing soundtrack decision", ["video"], (i) => {
      delete i.reference_video_soundtrack;
    }),
    mutate("a soundtrack decision with no video", ["image"], (i) => {
      i.reference_video_soundtrack = "excluded";
    }),
  ];
  it.each(SELECTOR_AND_SHAPE.map((row) => [row.name, row] as const))(
    "refuses %s",
    (_name, row) => {
      const { inputs, prepared } = visualChildMedia(row.kinds);
      const wire = structuredClone(inputs) as Record<string, unknown>;
      row.change(wire);
      refuses(
        () =>
          resolvePreparedSequenceSpliceMedia(
            wire as unknown as AppModeInputs,
            prepared,
          ),
        row.code,
      );
    },
  );

  it("refuses a retained object that is not the closed three-key visual shape", () => {
    const { inputs, prepared } = visualChildMedia(["image"]);
    refuses(
      () =>
        resolvePreparedSequenceSpliceMedia(inputs, {
          ...prepared,
          extra: true,
        } as never),
      "sequence_media_changed",
    );
    refuses(
      () =>
        resolvePreparedSequenceSpliceMedia(inputs, {
          ...prepared,
          geometryDonorAssetId: "image_1",
        } as never),
      "sequence_media_changed",
    );
    refuses(
      () =>
        resolvePreparedSequenceSpliceMedia(inputs, {
          ...prepared,
          bindings: null,
        } as never),
      "sequence_media_binding_invalid",
    );
  });

  it("refuses a retained set that is not one of the three closed recipes", () => {
    const reversed = visualChildMedia(["video", "image"]);
    refuses(
      () =>
        resolvePreparedSequenceSpliceMedia(reversed.inputs, reversed.prepared),
      "sequence_media_unavailable",
    );
    for (const change of [
      (row: Json) => (row.role = "subject_reference"),
      (row: Json) => (row.asset_id = "reference_9"),
    ]) {
      const { inputs, prepared } = visualChildMedia(["image"]);
      const rows = structuredClone(
        (prepared as unknown as { bindings: { entries: Json[] } }).bindings
          .entries,
      );
      change(rows[0]!);
      refuses(
        () =>
          resolvePreparedSequenceSpliceMedia(inputs, {
            ...prepared,
            bindings: {
              schema: "h3.context.sequence_media_binding_set.v2",
              entries: rows,
            },
          } as never),
        "sequence_media_unavailable",
      );
    }
  });
});

describe("visual Ref2VA child: retained crop insertion", () => {
  it.each(VISUAL_SETS.map((kinds) => [label(kinds), kinds] as const))(
    "returns the %s splice untouched when the image has no crop",
    (_name, kinds) => {
      const { spliced, inputs, prepared } = visualChildSplice(kinds);
      expect(applyPreparedSequenceCrops(spliced, inputs, prepared)).toBe(
        spliced,
      );
    },
  );

  it.each([["image"], ["image", "video"]] as const)(
    "inserts the one retained crop between the image loader and both consumers for %s",
    (...kinds) => {
      const set = kinds as readonly VisualKind[];
      const { spliced, inputs, prepared } = visualChildSplice(set, true);
      const result = applyPreparedSequenceCrops(spliced, inputs, prepared);
      const nodes = result.workflow.nodes as Json[];
      const links = result.workflow.links as unknown[][];
      const loaderId = result.mediaNodeIds.referenceImages[0]!;
      const crops = Object.entries(result.mediaNodeIds.retainedCrops ?? {});
      expect(crops).toHaveLength(1);
      const [cropOf, crop] = crops[0]!;
      expect(cropOf).toBe(String(loaderId));
      expect(crop.region).toEqual(CROP_REGION);
      const node = nodes.find((row) => row.id === crop.nodeId)!;
      expect(node.type).toBe("ImageCropV2");
      expect(node.widgets_values).toEqual([CROP_REGION]);
      const fromLoader = links.filter((edge) => edge[1] === loaderId);
      expect(fromLoader.map((edge) => edge[3])).toEqual([crop.nodeId]);
      const fromCrop = links.filter((edge) => edge[1] === crop.nodeId);
      const names = fromCrop
        .map((edge) => {
          const target = nodes.find((row) => row.id === edge[3])!;
          return (target.inputs as Json[])[edge[4] as number]!.name;
        })
        .sort();
      expect(names).toEqual(["images.image0", "ref_images.ref_image_0"]);
      expect(result.mediaNodeIds.retainedCrops).not.toHaveProperty(
        String(result.mediaNodeIds.referenceVideos[0] ?? "none"),
      );
    },
  );

  it("refuses a splice that already carries a crop table or a changed loader", () => {
    const { spliced, inputs, prepared } = visualChildSplice(["image"], true);
    refuses(
      () =>
        applyPreparedSequenceCrops(
          {
            ...spliced,
            mediaNodeIds: { ...spliced.mediaNodeIds, retainedCrops: {} },
          },
          inputs,
          prepared,
        ),
      "sequence_media_changed",
    );
    const edited = structuredClone(spliced);
    const loader = (edited.workflow.nodes as Json[]).find(
      (row) => row.id === edited.mediaNodeIds.referenceImages[0],
    )!;
    (loader.widgets_values as unknown[])[0] = "synthetic/other.png";
    refuses(
      () => applyPreparedSequenceCrops(edited, inputs, prepared),
      "sequence_media_changed",
    );
  });
});

describe("visual Ref2VA child: visible graph fence", () => {
  const guardOf = (child: CompletedVisualChild) =>
    createPreparedSequenceGraphGuard(
      child.result.workflow,
      child.result.anchorNodeId,
      child.result.mediaNodeIds,
      child.inputs,
      child.prepared,
    );

  it.each(CASES)(
    "accepts a content-equal fresh serialization of %s (crop=%s)",
    (_name, kinds, cropped) => {
      const child = completeVisualChild(kinds, cropped);
      const guard = guardOf(child);
      expect(() => guard(structuredClone(child.result.workflow))).not.toThrow();
    },
  );

  const DRIFT: readonly [
    string,
    readonly VisualKind[],
    boolean,
    (graph: Json, child: CompletedVisualChild) => void,
  ][] = [
    [
      "an image locator edit",
      ["image"],
      false,
      (graph, child) =>
        ((
          (graph.nodes as Json[]).find(
            (row) => row.id === child.result.mediaNodeIds.referenceImages[0],
          )!.widgets_values as unknown[]
        )[0] = "synthetic/other.png"),
    ],
    [
      "a video locator edit",
      ["video"],
      false,
      (graph, child) =>
        ((
          (graph.nodes as Json[]).find(
            (row) => row.id === child.result.mediaNodeIds.referenceVideos[0],
          )!.widgets_values as unknown[]
        )[0] = "synthetic/other.native"),
    ],
    [
      "a crop region edit",
      ["image"],
      true,
      (graph, child) => {
        const crop = Object.values(
          child.result.mediaNodeIds.retainedCrops ?? {},
        )[0]!;
        const node = (graph.nodes as Json[]).find(
          (row) => row.id === crop.nodeId,
        )!;
        ((node.widgets_values as Json[])[0] as Json).x = 17;
      },
    ],
    [
      "a removed video reference",
      ["image", "video"],
      false,
      (graph, child) => {
        const loader = child.result.mediaNodeIds.referenceVideos[0];
        graph.nodes = (graph.nodes as Json[]).filter(
          (row) => row.id !== loader,
        );
        graph.links = (graph.links as unknown[][]).filter(
          (edge) => edge[1] !== loader && edge[3] !== loader,
        );
      },
    ],
    [
      "a repointed Registry image endpoint",
      ["image", "video"],
      false,
      (graph, child) => {
        const registry = (graph.nodes as Json[]).find(
          (row) => row.type === H3_NODE_TYPES.referenceRegistry,
        )!;
        const port = (registry.inputs as Json[]).find(
          (row) => row.name === "images.image0",
        )!;
        const edge = (graph.links as unknown[][]).find(
          (row) => row[0] === port.link,
        )!;
        edge[1] = child.result.mediaNodeIds.referenceVideos[0];
      },
    ],
    [
      "a connected reference soundtrack",
      ["video"],
      false,
      (graph) => {
        const components = (graph.nodes as Json[]).find(
          (row) => row.type === "GetVideoComponents",
        )!;
        const anchor = (graph.nodes as Json[]).find(
          (row) => row.type === "MiniMaxH3ReferenceToVideo",
        )!;
        const port = (anchor.inputs as Json[]).find(
          (row) => row.name === "ref_video_audios.ref_video_audio_0",
        )!;
        const id = Number(graph.last_link_id) + 1;
        graph.last_link_id = id;
        (graph.links as unknown[][]).push([
          id,
          components.id,
          1,
          anchor.id,
          (anchor.inputs as Json[]).indexOf(port),
          "AUDIO",
        ]);
        port.link = id;
      },
    ],
  ];
  it.each(DRIFT)(
    "refuses %s after the guard was built",
    (_name, kinds, cropped, change) => {
      const child = completeVisualChild(kinds, cropped);
      const guard = guardOf(child);
      const edited = structuredClone(child.result.workflow);
      change(edited, child);
      refuses(() => guard(edited), "sequence_media_changed");
    },
  );

  it("refuses to build a guard over a candidate that already connects the soundtrack", () => {
    const child = completeVisualChild(["video"]);
    const graph = structuredClone(child.result.workflow);
    const components = (graph.nodes as Json[]).find(
      (row) => row.type === "GetVideoComponents",
    )!;
    const anchor = (graph.nodes as Json[]).find(
      (row) => row.type === "MiniMaxH3ReferenceToVideo",
    )!;
    const port = (anchor.inputs as Json[]).find(
      (row) => row.name === "ref_video_audios.ref_video_audio_0",
    )!;
    const id = Number(graph.last_link_id) + 1;
    graph.last_link_id = id;
    (graph.links as unknown[][]).push([
      id,
      components.id,
      1,
      anchor.id,
      (anchor.inputs as Json[]).indexOf(port),
      "AUDIO",
    ]);
    port.link = id;
    expect(() =>
      createPreparedSequenceGraphGuard(
        graph,
        child.result.anchorNodeId,
        child.result.mediaNodeIds,
        child.inputs,
        child.prepared,
      ),
    ).toThrow(expect.objectContaining({ code: "sequence_media_changed" }));
  });
});

type CompiledNode = { class_type: string; inputs: Record<string, unknown> };
const compiledOf = (child: CompletedVisualChild) =>
  child.compiled.output as Record<string, CompiledNode>;
const ofClass = (child: CompletedVisualChild, name: string) =>
  Object.entries(compiledOf(child)).filter(
    ([, node]) => node.class_type === name,
  );
const anchorOf = (child: CompletedVisualChild) =>
  ofClass(child, "MiniMaxH3ReferenceToVideo")[0]!;
const registryOf = (child: CompletedVisualChild) =>
  ofClass(child, H3_NODE_TYPES.referenceRegistry)[0]!;
const admits = (child: CompletedVisualChild) =>
  matchesPreparedSequenceMedia(
    child.compiled,
    child.result.mediaNodeIds,
    child.inputs,
    child.prepared,
  );

describe("visual Ref2VA child: compiled admission", () => {
  it.each(CASES)("admits the exact owned child of %s (crop=%s)", (_n, k, c) => {
    expect(admits(completeVisualChild(k, c))).toBe(true);
  });

  const link = (id: string | number, slot = 0) => [String(id), slot];
  const DEFECTS: readonly [
    string,
    readonly VisualKind[],
    boolean,
    (child: CompletedVisualChild) => void,
  ][] = [
    [
      "an extra image loader",
      ["image"],
      false,
      (c) => {
        compiledOf(c)["998"] = {
          class_type: "LoadImage",
          inputs: { image: "synthetic/extra.png" },
        };
      },
    ],
    [
      "an extra video loader",
      ["video"],
      false,
      (c) => {
        compiledOf(c)["998"] = {
          class_type: "LoadVideo",
          inputs: { file: "synthetic/extra.native" },
        };
      },
    ],
    [
      "an audio loader",
      ["video"],
      false,
      (c) => {
        compiledOf(c)["998"] = {
          class_type: "LoadAudio",
          inputs: { audio: "synthetic/extra.wav" },
        };
      },
    ],
    [
      "a crop region edit",
      ["image"],
      true,
      (c) => {
        (ofClass(c, "ImageCropV2")[0]![1].inputs.crop_region as Json).x = 17;
      },
    ],
    [
      "a crop bypass",
      ["image"],
      true,
      (c) => {
        anchorOf(c)[1].inputs["ref_images.ref_image_0"] = link(
          ofClass(c, "LoadImage")[0]![0],
        );
      },
    ],
    [
      "a raw-loader consumer beside the crop",
      ["image"],
      true,
      (c) => {
        compiledOf(c)["998"] = {
          class_type: "PreviewImage",
          inputs: { images: link(ofClass(c, "LoadImage")[0]![0]) },
        };
      },
    ],
    [
      "an image locator drift",
      ["image"],
      false,
      (c) => {
        ofClass(c, "LoadImage")[0]![1].inputs.image = "synthetic/other.png";
      },
    ],
    [
      "a video locator drift",
      ["video"],
      false,
      (c) => {
        ofClass(c, "LoadVideo")[0]![1].inputs.file = "synthetic/other.native";
      },
    ],
    [
      "a Registry audio input",
      ["video"],
      false,
      (c) => {
        registryOf(c)[1].inputs["audios.audio0"] = link(
          ofClass(c, "LoadVideo")[0]![0],
        );
      },
    ],
    [
      "a Registry paired soundtrack",
      ["video"],
      false,
      (c) => {
        registryOf(c)[1].inputs["paired_audios.paired_audio0"] = link(
          ofClass(c, "GetVideoComponents")[0]![0],
          1,
        );
      },
    ],
    [
      "an anchor audio reference",
      ["image"],
      false,
      (c) => {
        anchorOf(c)[1].inputs["ref_audios.ref_audio_0"] = link(
          ofClass(c, "LoadImage")[0]![0],
        );
      },
    ],
    [
      "an anchor video soundtrack",
      ["video"],
      false,
      (c) => {
        anchorOf(c)[1].inputs["ref_video_audios.ref_video_audio_0"] = link(
          ofClass(c, "GetVideoComponents")[0]![0],
          1,
        );
      },
    ],
    [
      "another consumer of the soundtrack output",
      ["video"],
      false,
      (c) => {
        compiledOf(c)["998"] = {
          class_type: "SaveAudio",
          inputs: { audio: link(ofClass(c, "GetVideoComponents")[0]![0], 1) },
        };
      },
    ],
    [
      "components fed by the wrong loader",
      ["image", "video"],
      false,
      (c) => {
        ofClass(c, "GetVideoComponents")[0]![1].inputs.video = link(
          ofClass(c, "LoadImage")[0]![0],
        );
      },
    ],
    [
      "a video that bypasses its components",
      ["video"],
      false,
      (c) => {
        anchorOf(c)[1].inputs["ref_videos.ref_video_0"] = link(
          ofClass(c, "LoadVideo")[0]![0],
        );
      },
    ],
    [
      "a Registry image endpoint on the video",
      ["image", "video"],
      false,
      (c) => {
        registryOf(c)[1].inputs["images.image0"] = link(
          ofClass(c, "LoadVideo")[0]![0],
        );
      },
    ],
    [
      "an anchor image fed by the video loader",
      ["image", "video"],
      false,
      (c) => {
        anchorOf(c)[1].inputs["ref_images.ref_image_0"] = link(
          ofClass(c, "LoadVideo")[0]![0],
        );
      },
    ],
    [
      "a duplicate components node",
      ["video"],
      false,
      (c) => {
        compiledOf(c)["998"] = {
          class_type: "GetVideoComponents",
          inputs: { video: link(ofClass(c, "LoadVideo")[0]![0]) },
        };
      },
    ],
    [
      "a missing components node",
      ["video"],
      false,
      (c) => {
        const [id] = ofClass(c, "GetVideoComponents")[0]!;
        delete compiledOf(c)[id];
        delete anchorOf(c)[1].inputs["ref_videos.ref_video_0"];
      },
    ],
    [
      "a second anchor image",
      ["image"],
      false,
      (c) => {
        anchorOf(c)[1].inputs["ref_images.ref_image_1"] = link(
          ofClass(c, "LoadImage")[0]![0],
        );
      },
    ],
  ];
  it.each(DEFECTS)("refuses %s", (_name, kinds, cropped, change) => {
    const child = completeVisualChild(kinds, cropped);
    expect(admits(child)).toBe(true);
    change(child);
    expect(admits(child)).toBe(false);
  });

  it("refuses retained ids that are missing, carry a canvas crop table or drift from the inputs", () => {
    const child = completeVisualChild(["image"], true);
    const ids = child.result.mediaNodeIds;
    expect(
      matchesPreparedSequenceMedia(
        child.compiled,
        undefined,
        child.inputs,
        child.prepared,
      ),
    ).toBe(false);
    expect(
      matchesPreparedSequenceMedia(
        child.compiled,
        { ...ids, crops: {} },
        child.inputs,
        child.prepared,
      ),
    ).toBe(false);
    expect(
      matchesPreparedSequenceMedia(
        child.compiled,
        ids,
        { ...child.inputs, reference_image_sources: ["81"] },
        child.prepared,
      ),
    ).toBe(false);
  });
});

// The host's compiled `_meta` is title-only on the older tested frontend line and carries the
// documented pack members on the newer one. The child's admission must not depend on which
// shape the served frontend emits, and the controls the child owns (loader locators, the
// retained crop, the Registry edges) must reach the compiled prompt unchanged in both. No
// frontend version string is read here or anywhere in the admission.
describe("visual Ref2VA child: both compiled metadata shapes", () => {
  const titleOnly = (child: CompletedVisualChild) => {
    Object.values(compiledOf(child)).forEach((node) => {
      (node as Record<string, unknown>)._meta = { title: "Node" };
    });
    return child;
  };
  const packIdentity = (child: CompletedVisualChild) => {
    withCompiledPackIdentity(child.compiled);
    return child;
  };
  const SHAPES = [
    ["title-only", titleOnly],
    ["pack-identity", packIdentity],
  ] as const;
  const withoutMeta = (child: CompletedVisualChild) =>
    JSON.stringify(
      Object.entries(compiledOf(child)).map(([id, node]) => {
        const { _meta, ...rest } = node as Record<string, unknown>;
        void _meta;
        return [id, rest];
      }),
    );

  it.each(
    CASES.flatMap(([name, kinds, cropped]) =>
      SHAPES.map(
        ([shape, apply]) => [name, shape, cropped, kinds, apply] as const,
      ),
    ),
  )(
    "admits the owned child of %s with %s metadata (crop=%s)",
    (_name, _shape, cropped, kinds, apply) => {
      const baseline = withoutMeta(completeVisualChild(kinds, cropped));
      const child = apply(completeVisualChild(kinds, cropped));
      const nodes = Object.values(compiledOf(child));
      // The shape really reached every node, and the host envelope admits it.
      expect(
        nodes.every((node) => (node as Record<string, unknown>)._meta),
      ).toBe(true);
      expect(isSafeCompiledPromptEnvelope(child.compiled)).toBe(true);
      expect(compiledOutputNodes(child.compiled)).toHaveLength(nodes.length);
      expect(admits(child)).toBe(true);
      // Every control the child owns reaches the compiled prompt unchanged.
      expect(withoutMeta(child)).toBe(baseline);
      if (cropped && kinds.includes("image")) {
        const [crop] = ofClass(child, "ImageCropV2");
        expect(crop![1].inputs.crop_region).toEqual(CROP_REGION);
        expect(anchorOf(child)[1].inputs["ref_images.ref_image_0"]).toEqual([
          crop![0],
          0,
        ]);
      }
    },
  );

  it("refuses a node whose metadata names a member outside the host contract", () => {
    const child = packIdentity(completeVisualChild(["image"], true));
    expect(admits(child)).toBe(true);
    const [, node] = Object.entries(compiledOf(child))[0]!;
    (node as Record<string, unknown>)._meta = { title: "Node", extra: "x" };
    expect(admits(child)).toBe(false);
    (node as Record<string, unknown>)._meta = {
      title: "Node",
      cnr_id: "x".repeat(257),
    };
    expect(admits(child)).toBe(false);
  });
});
