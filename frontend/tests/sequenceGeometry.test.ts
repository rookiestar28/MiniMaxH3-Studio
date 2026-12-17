import { describe, expect, it } from "vitest";
import {
  spliceContextPipeline,
  type Json,
} from "../src/host/templateMaterialization";
import { validateSerializedLinks } from "../src/host/graphAdapter";
import { syntheticTemplate } from "./support/templateFixture";

const source = {
  type: "LoadImage",
  widgetValues: ["synthetic/sequence-donor.png", "image"],
};
const base = { userIntent: "synthetic sequence shot", durationSeconds: 6 };
const graphNodes = (graph: Json) => graph.nodes as Json[];
const origin = (graph: Json, target: Json, name: string) => {
  const port = (target.inputs as Json[]).find((row) => row.name === name)!;
  return (graph.links as unknown[][])
    .find((edge) => edge[0] === port.link)
    ?.slice(1, 3);
};

describe("global sequence geometry follows single-clip mode", () => {
  it("gives an I2VA middle T2VA child an owned geometry-only donor", () => {
    const template = syntheticTemplate("video_minimax_h3_t2v");
    const before = structuredClone(template);
    const result = spliceContextPipeline(template, {
      ...base,
      taskMode: "t2va",
      sequenceTaskMode: "i2va",
      media: { geometryDonor: source },
    });
    const nodes = graphNodes(result.workflow);
    const anchor = nodes.find((node) => node.id === result.anchorNodeId)!;
    const loader = nodes.find((node) => node.type === "LoadImage")!;
    const scale = nodes.find(
      (node) => node.type === "ImageScaleToTotalPixels",
    )!;
    const size = nodes.find((node) => node.type === "GetImageSize")!;
    expect(loader).toBeDefined();
    expect(result.mediaNodeIds.geometryDonor).toBe(loader.id);
    expect(loader.widgets_values).toEqual(source.widgetValues);
    expect(origin(result.workflow, anchor, "first_frame")).toBeUndefined();
    expect(origin(result.workflow, anchor, "last_frame")).toBeUndefined();
    expect(
      nodes.some((node) => String(node.type).endsWith(".ReferenceRegistry")),
    ).toBe(false);
    expect(origin(result.workflow, scale, "image")).toEqual([loader.id, 0]);
    expect(origin(result.workflow, size, "image")).toEqual([scale.id, 0]);
    expect(origin(result.workflow, anchor, "width")).toEqual([size.id, 0]);
    expect(origin(result.workflow, anchor, "height")).toEqual([size.id, 1]);
    expect(scale.widgets_values).toEqual(["nearest-exact", 0.8, 32]);
    expect(validateSerializedLinks(result.workflow, nodes)).toBeUndefined();
    expect(template).toEqual(before);
  });

  const tail = {
    type: "LoadImage",
    widgetValues: ["synthetic/sequence-tail.png", "image"],
  };
  /** Every chain sizes from one image: the first frame, or the last where it only ends on one. */
  const CHILDREN = [
    ["fl2va", "i2va", { firstFrame: source }, "firstFrame"],
    ["fl2va", "t2va", { geometryDonor: source }, "geometryDonor"],
    [
      "fl2va",
      "l2va",
      { lastFrame: tail, geometryDonor: source },
      "geometryDonor",
    ],
    ["fl2va", "fl2va", { firstFrame: source, lastFrame: tail }, "firstFrame"],
    ["l2va", "l2va", { lastFrame: tail }, "lastFrame"],
    ["l2va", "t2va", { geometryDonor: tail }, "geometryDonor"],
    ["i2va", "i2va", { firstFrame: source }, "firstFrame"],
  ] as const;

  const splice = (
    sequenceTaskMode: "i2va" | "l2va" | "fl2va",
    taskMode: string,
    media: object,
    extra: object = {},
  ) =>
    spliceContextPipeline(
      syntheticTemplate(
        taskMode === "t2va" ? "video_minimax_h3_t2v" : "video_minimax_h3_i2v",
      ),
      { ...base, taskMode, sequenceTaskMode, media, ...extra },
    );

  it.each(CHILDREN)(
    "binds the chain's one size image on a %s sequence's %s child",
    (sequenceTaskMode, taskMode, media, sizedBy) => {
      const result = splice(sequenceTaskMode, taskMode, media);
      const nodes = graphNodes(result.workflow);
      const anchor = nodes.find((node) => node.id === result.anchorNodeId)!;
      const scale = nodes.find(
        (node) => node.type === "ImageScaleToTotalPixels",
      )!;
      const size = nodes.find((node) => node.type === "GetImageSize")!;
      expect(origin(result.workflow, scale, "image")).toEqual([
        result.mediaNodeIds[sizedBy],
        0,
      ]);
      expect(origin(result.workflow, size, "image")).toEqual([scale.id, 0]);
      expect(origin(result.workflow, anchor, "width")).toEqual([size.id, 0]);
      expect(origin(result.workflow, anchor, "height")).toEqual([size.id, 1]);
      expect(scale.widgets_values).toEqual(["nearest-exact", 0.8, 32]);
      expect(validateSerializedLinks(result.workflow, nodes)).toBeUndefined();
    },
  );

  it("binds with the megapixels and multiple the user set", () => {
    const result = splice(
      "fl2va",
      "i2va",
      { firstFrame: source },
      {
        canvasParameters: {
          megapixels: 1.1,
          multiple: 16,
          upscale_method: "lanczos",
        },
      },
    );
    const scale = graphNodes(result.workflow).find(
      (node) => node.type === "ImageScaleToTotalPixels",
    )!;
    expect(scale.widgets_values).toEqual(["lanczos", 1.1, 16]);
  });

  it.each([{ aspect_ratio: "16:9 (Widescreen)" }, { width: 960, height: 544 }])(
    "leaves the size to the canvas when the user set %o",
    (size) => {
      const result = splice(
        "fl2va",
        "i2va",
        { firstFrame: source },
        { canvasParameters: size },
      );
      expect(
        graphNodes(result.workflow).some(
          (node) =>
            node.type === "ImageScaleToTotalPixels" ||
            node.type === "GetImageSize",
        ),
      ).toBe(false);
      expect(() =>
        splice(
          "fl2va",
          "t2va",
          { geometryDonor: source },
          { canvasParameters: size },
        ),
      ).toThrow(/geometry/);
    },
  );

  it.each([
    ["fl2va", "i2va", { firstFrame: source, geometryDonor: source }],
    ["l2va", "l2va", { lastFrame: tail, geometryDonor: tail }],
    ["fl2va", "t2va", {}],
    ["l2va", "t2va", {}],
    ["t2va", "t2va", { geometryDonor: source }],
  ] as const)(
    "refuses a %s sequence's %s child with a wrong or missing donor",
    (sequenceTaskMode, taskMode, media) => {
      expect(() => splice(sequenceTaskMode as never, taskMode, media)).toThrow(
        /geometry/,
      );
    },
  );
});
