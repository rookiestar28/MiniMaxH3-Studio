import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { CanvasParameters } from "../src/host/canvasParameters";
import {
  decodeCanvasParameters,
  encodeCanvasParameters,
} from "../src/host/canvasParametersWire";

/** Emitted by the Python record, so both ends are read against one file. */
const FIXTURE = JSON.parse(
  readFileSync(
    join(
      resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
      "tests",
      "fixtures",
      "canvas_parameters_v1.json",
    ),
    "utf8",
  ),
) as Record<string, Record<string, unknown>>;

const EVERY_SETTING: CanvasParameters = {
  sampler_name: "euler",
  scheduler: "beta",
  denoise: 0.8,
  noise_seed: Number.MAX_SAFE_INTEGER,
  aspect_ratio: "16:9 (Widescreen)",
  megapixels: 0.42,
  multiple: 16,
  upscale_method: "lanczos",
  weight_dtype: "fp8_e4m3fn",
  clip_device: "cpu",
  ref_image_size: "max",
};

describe("the canvas parameters on the wire", () => {
  it.each([
    ["every_setting", EVERY_SETTING],
    ["explicit_size", { width: 960, height: 544 }],
  ] as const)("reads and writes the backend's %s", (name, values) => {
    expect(decodeCanvasParameters(FIXTURE[name])).toEqual(values);
    expect(encodeCanvasParameters(values)).toEqual(FIXTURE[name]);
  });

  it("sends nothing at all when the user set nothing", () => {
    expect(encodeCanvasParameters({})).toBeUndefined();
  });

  const wire = (values: Record<string, unknown>) => ({
    schema: "h3.context.canvas_parameters.v1",
    ...values,
  });

  it.each([
    ["not an object", null],
    ["an empty record", wire({})],
    ["another schema", { schema: "v2", sampler_name: "euler" }],
    ["an unknown key", wire({ steps: 20 })],
    ["a null member", wire({ sampler_name: null })],
    ["an empty name", wire({ sampler_name: "" })],
    ["a long name", wire({ sampler_name: "e".repeat(81) })],
    ["a control character", wire({ sampler_name: "eu\nler" })],
    ["a fractional seed", wire({ noise_seed: 1.5 })],
    ["an unsafe seed", wire({ noise_seed: 2 ** 53 })],
    ["a plain number for megapixels", wire({ megapixels: 0.42 })],
    ["zero megapixels", wire({ megapixels: "0000000000000000" })],
    ["a NaN", wire({ denoise: "7ff8000000000000" })],
    ["a multiple of zero", wire({ multiple: 0 })],
    ["one side of a size", wire({ width: 960 })],
    ["a size below the floor", wire({ width: 8, height: 544 })],
  ])("refuses %s", (_name, value) => {
    expect(decodeCanvasParameters(value)).toBeUndefined();
  });

  it("never encodes a value the backend would refuse", () => {
    expect(() =>
      encodeCanvasParameters({ sampler_name: "e".repeat(81) }),
    ).toThrow();
  });
});
