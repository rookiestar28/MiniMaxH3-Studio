import { describe, expect, it } from "vitest";

import {
  readCanvasParameters,
  type CanvasParameters,
} from "../src/host/canvasParameters";
import { applyCanvasParameters } from "../src/host/sequenceTemplateCanvas";
import {
  REFERENCE_TEMPLATE_SEED,
  frameTemplate,
  nodeOfType,
  referenceTemplate,
} from "./support/canvasTemplateFixture";

type Json = Record<string, unknown>;

const IMAGE = "image_to_video" as const;
const REFERENCE = "reference_to_video" as const;

const written = (graph: Json, family = IMAGE as never) =>
  readCanvasParameters(graph, family)!;

const USER: CanvasParameters = {
  sampler_name: "euler",
  scheduler: "beta",
  denoise: 0.8,
  noise_seed: 4242,
  weight_dtype: "fp8_e4m3fn",
  clip_device: "cpu",
};

describe("writing the run's values into the materialization template", () => {
  it("writes every sampling value through the subgraph, leaving the template", () => {
    const template = frameTemplate();
    const before = JSON.stringify(template);

    const result = applyCanvasParameters(template, IMAGE, USER, false);

    expect(JSON.stringify(template)).toBe(before);
    expect(written(result).values).toMatchObject(USER);
    expect(written(result).problems).toEqual([]);
  });

  it("gives an unset size 0.6 MP where no image gives the size", () => {
    const result = applyCanvasParameters(frameTemplate(), IMAGE, {}, false);

    expect(written(result).values).toMatchObject({
      aspect_ratio: "16:9 (Widescreen)",
      megapixels: 0.6,
      multiple: 32,
      sampler_name: "res_multistep",
      scheduler: "simple",
    });
  });

  it("writes the user's selector size", () => {
    const size = {
      aspect_ratio: "9:16 (Portrait Widescreen)",
      megapixels: 0.42,
      multiple: 16,
    };
    const result = applyCanvasParameters(frameTemplate(), IMAGE, size, false);

    expect(written(result).values).toMatchObject(size);
  });

  it("leaves the selector alone where the splice binds the frame", () => {
    const template = frameTemplate({ firstFrame: true });

    const result = applyCanvasParameters(
      template,
      IMAGE,
      { megapixels: 1.1, multiple: 16 },
      true,
    );

    expect(nodeOfType(result, "ResolutionSelector").widgets_values).toEqual(
      nodeOfType(template, "ResolutionSelector").widgets_values,
    );
  });

  it("keeps a frame mode on the selector when the user set an aspect", () => {
    const result = applyCanvasParameters(
      frameTemplate({ firstFrame: true }),
      IMAGE,
      { aspect_ratio: "16:9 (Widescreen)" },
      true,
    );

    expect(nodeOfType(result, "ResolutionSelector").widgets_values).toEqual([
      "16:9 (Widescreen)",
      0.8,
      32,
    ]);
  });

  it.each([
    ["frame", frameTemplate, IMAGE],
    ["reference", referenceTemplate, REFERENCE],
  ] as const)(
    "writes an explicit size on the %s anchor and drops its links",
    (_name, template, family) => {
      const result = applyCanvasParameters(
        template(),
        family,
        { width: 960, height: 544 },
        false,
      );
      const reading = readCanvasParameters(result, family)!;

      expect(reading.sizeSource).toBe("explicit");
      expect(reading.values).toMatchObject({ width: 960, height: 544 });
      expect(reading.problems).toEqual([]);
      const selector = nodeOfType(result, "ResolutionSelector").id;
      expect(
        (result.links as unknown[][]).filter((link) => link[1] === selector),
      ).toEqual([]);
    },
  );

  it("writes the reference values on the flat template", () => {
    const result = applyCanvasParameters(
      referenceTemplate(),
      REFERENCE,
      { ref_image_size: "max", noise_seed: REFERENCE_TEMPLATE_SEED + 1 },
      false,
    );

    expect(readCanvasParameters(result, REFERENCE)!.values).toMatchObject({
      ref_image_size: "max",
      noise_seed: REFERENCE_TEMPLATE_SEED + 1,
      megapixels: 0.6,
    });
  });

  it("skips a value the target template has no widget for", () => {
    const result = applyCanvasParameters(
      frameTemplate(),
      IMAGE,
      { ref_image_size: "max" },
      false,
    );

    expect(written(result).values).not.toHaveProperty("ref_image_size");
  });
});
