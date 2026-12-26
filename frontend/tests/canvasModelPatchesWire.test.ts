import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  MAX_MODEL_PATCHES,
  MODEL_PATCHES_BUDGET_BYTES,
  decodeModelPatches,
  encodeModelPatches,
  isCarriablePatchName,
  modelPatchesBytes,
  type ModelPatch,
  type ModelPatchWire,
} from "../src/host/canvasModelPatchesWire";
import {
  CANVAS_PARAMETERS_SCHEMA,
  CANVAS_PARAMETERS_V2_SCHEMA,
  decodeCanvasParameters,
  encodeCanvasParameters,
} from "../src/host/canvasParametersWire";

/** Two fixtures shared with the backend's tests, so both ends hold one set of cases. */
const FIXTURES = join(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  "tests",
  "fixtures",
);
type Spec = Readonly<{
  head: string;
  unit: string;
  count: number;
  tail: string;
}>;
type NameCase = Readonly<{ label: string; name: string | Spec }>;
type Row = Readonly<Record<string, unknown>>;
const NAMES = JSON.parse(
  readFileSync(join(FIXTURES, "canvas_model_patch_names_v1.json"), "utf8"),
) as { accepted: NameCase[]; refused: NameCase[] };
const V2 = JSON.parse(
  readFileSync(join(FIXTURES, "canvas_parameters_v2.json"), "utf8"),
) as {
  records: Record<string, Record<string, unknown>>;
  refused_records: { label: string; wire: unknown }[];
  budget: Record<
    "accepted" | "refused",
    { bytes: number; model_patches: Row[]; scheduler_patches: number }
  >;
};

/** A name is a string, or `head + unit * count + tail` for the long ones. */
function expand(value: string | Spec): string {
  return typeof value === "string"
    ? value
    : value.head + value.unit.repeat(value.count) + value.tail;
}
const expandRows = (rows: readonly Row[]): ModelPatchWire[] =>
  rows.map((row) => ({
    ...row,
    lora_name: expand(row.lora_name as string | Spec),
  })) as ModelPatchWire[];

const LORA = (name: string, strength = 1): ModelPatch => ({
  kind: "lora",
  lora_name: name,
  strength_model: strength,
});
const SHIFT = (video: number, audio: number): ModelPatch => ({
  kind: "sigma_shift",
  shift_video: video,
  shift_audio: audio,
});

describe("a model patch name", () => {
  it.each(NAMES.accepted.map((entry) => [entry.label, entry] as const))(
    "carries %s unchanged",
    (_label, entry) => {
      expect(isCarriablePatchName(expand(entry.name))).toBe(true);
    },
  );

  it.each(NAMES.refused.map((entry) => [entry.label, entry] as const))(
    "refuses %s",
    (_label, entry) => {
      expect(isCarriablePatchName(expand(entry.name))).toBe(false);
    },
  );

  it("is measured in UTF-16 code units, the browser's own count", () => {
    const named = (needle: string, list: NameCase[]) =>
      expand(list.find((entry) => entry.label.includes(needle))!.name);

    expect(named("longest", NAMES.accepted).length).toBe(4096);
    expect(named("astral", NAMES.accepted).length).toBe(4096);
    expect(named("4,097", NAMES.refused).length).toBe(4097);
    expect(named("4,098", NAMES.refused).length).toBe(4098);
  });

  it.each([null, undefined, 7, ["style.safetensors"], {}])(
    "refuses a value that is not text: %j",
    (value) => {
      expect(isCarriablePatchName(value)).toBe(false);
    },
  );
});

describe("the canvas record with model patches", () => {
  it.each(Object.keys(V2.records))(
    "reads and writes the backend's %s",
    (label) => {
      const wire = V2.records[label];
      const values = decodeCanvasParameters(wire);

      expect(values).toBeDefined();
      expect(wire.schema).toBe(CANVAS_PARAMETERS_V2_SCHEMA);
      expect(encodeCanvasParameters(values!)).toEqual(wire);
      expect(values!.model_patches!.length).toBe(
        (wire.model_patches as unknown[]).length,
      );
      expect(values!.scheduler_patches).toBe(wire.scheduler_patches);
    },
  );

  it("holds the patches in order with the values the backend holds", () => {
    expect(
      decodeCanvasParameters(V2.records.lora_then_shift_with_values),
    ).toEqual({
      sampler_name: "euler",
      scheduler: "beta",
      denoise: 0.8,
      width: 960,
      height: 544,
      model_patches: [LORA("video\\style.safetensors", -1.25), SHIFT(0.5, 100)],
      scheduler_patches: 2,
    });
  });

  it("takes zero and the list length as the scheduler count", () => {
    expect(
      decodeCanvasParameters(V2.records.the_scheduler_passes_none)!
        .scheduler_patches,
    ).toBe(0);
    expect(
      decodeCanvasParameters(V2.records.lora_then_shift_with_values)!
        .scheduler_patches,
    ).toBe(2);
  });

  it("is still v1, with no patch member, when the canvas holds no patches", () => {
    expect(encodeCanvasParameters({ sampler_name: "euler" })).toEqual({
      schema: CANVAS_PARAMETERS_SCHEMA,
      sampler_name: "euler",
    });
  });

  it("writes a record of patches alone as v2", () => {
    const wire = encodeCanvasParameters({
      model_patches: [LORA("style.safetensors", 0.75)],
      scheduler_patches: 0,
    });

    expect(wire?.schema).toBe(CANVAS_PARAMETERS_V2_SCHEMA);
    expect(decodeCanvasParameters(wire)).toEqual({
      model_patches: [LORA("style.safetensors", 0.75)],
      scheduler_patches: 0,
    });
  });

  it.each(
    V2.refused_records.map((entry) => [entry.label, entry.wire] as const),
  )("refuses %s", (_label, wire) => {
    expect(decodeCanvasParameters(wire)).toBeUndefined();
  });

  it("never encodes what the backend would refuse", () => {
    const one = [LORA("style.safetensors")];
    const bad: Record<string, Parameters<typeof encodeCanvasParameters>[0]> = {
      "patches without a count": { model_patches: one },
      "a count without patches": { scheduler_patches: 0 },
      "an empty list": { model_patches: [], scheduler_patches: 0 },
      "five patches": {
        model_patches: Array.from({ length: 5 }, () => one[0]),
        scheduler_patches: 0,
      },
      "a count above the list": { model_patches: one, scheduler_patches: 2 },
      "a negative count": { model_patches: one, scheduler_patches: -1 },
      "a fractional count": { model_patches: one, scheduler_patches: 0.5 },
      "a name outside form C": {
        model_patches: [LORA("cafe\u0301.safetensors")],
        scheduler_patches: 0,
      },
      "a name with a lone surrogate": {
        model_patches: [LORA("a\ud800b")],
        scheduler_patches: 0,
      },
      "a name with a leading slash": {
        model_patches: [LORA("/style.safetensors")],
        scheduler_patches: 0,
      },
      "a strength above 100": {
        model_patches: [LORA("style.safetensors", 100.0001)],
        scheduler_patches: 0,
      },
      "a NaN strength": {
        model_patches: [LORA("style.safetensors", Number.NaN)],
        scheduler_patches: 0,
      },
      "a shift below 0.01": {
        model_patches: [SHIFT(0.0099, 1)],
        scheduler_patches: 0,
      },
      "a shift above 100": {
        model_patches: [SHIFT(1, 100.5)],
        scheduler_patches: 0,
      },
    };

    for (const [label, values] of Object.entries(bad))
      expect(() => encodeCanvasParameters(values), label).toThrow(
        "invalid_canvas_parameters",
      );
  });

  it("accepts the edges of every bound", () => {
    for (const strength of [-100, 0, 100, -0])
      expect(() =>
        encodeModelPatches([LORA("style.safetensors", strength)], 0),
      ).not.toThrow();
    for (const edge of [0.01, 100])
      expect(() => encodeModelPatches([SHIFT(edge, edge)], 1)).not.toThrow();
    expect(() =>
      encodeModelPatches(
        Array.from({ length: MAX_MODEL_PATCHES }, () => SHIFT(1, 1)),
        MAX_MODEL_PATCHES,
      ),
    ).not.toThrow();
  });
});

describe("the byte budget of the list", () => {
  it("is the canonical UTF-8 size of the whole encoded list", () => {
    expect(MODEL_PATCHES_BUDGET_BYTES).toBe(5000);
    for (const key of ["accepted", "refused"] as const) {
      const rows = expandRows(V2.budget[key].model_patches);

      expect(modelPatchesBytes(rows)).toBe(V2.budget[key].bytes);
      // No single name is the cause: every name fits the 4,096-unit bound.
      for (const row of rows)
        expect((row.lora_name as string).length).toBeLessThanOrEqual(4096);
    }
  });

  it("accepts a list of exactly the budget and refuses one byte more", () => {
    const wire = (key: "accepted" | "refused") => ({
      schema: CANVAS_PARAMETERS_V2_SCHEMA,
      model_patches: expandRows(V2.budget[key].model_patches),
      scheduler_patches: V2.budget[key].scheduler_patches,
    });
    const accepted = decodeCanvasParameters(wire("accepted"));

    expect(accepted).toBeDefined();
    expect(encodeCanvasParameters(accepted!)).toEqual(wire("accepted"));
    expect(decodeCanvasParameters(wire("refused"))).toBeUndefined();
    expect(decodeModelPatches(wire("refused").model_patches)).toBeUndefined();
    // The same rows as typed patches are refused on the way out, as the backend refuses them.
    const refusedPatches = expandRows(V2.budget.refused.model_patches).map(
      (row) => LORA(row.lora_name as string, 0.5),
    );
    expect(() => encodeModelPatches(refusedPatches, 0)).toThrow(
      "invalid_canvas_parameters",
    );
  });

  it("accepts the longest single name alone", () => {
    const longest = expand(
      NAMES.accepted.find((entry) => entry.label.includes("longest"))!.name,
    );
    const wire = encodeCanvasParameters({
      model_patches: [LORA(longest)],
      scheduler_patches: 0,
    });

    expect(decodeCanvasParameters(wire)?.model_patches).toEqual([
      LORA(longest),
    ]);
  });

  it("refuses the longest astral name by the budget, not by the name rule", () => {
    const astral = expand(
      NAMES.accepted.find((entry) => entry.label.includes("astral"))!.name,
    );

    expect(isCarriablePatchName(astral)).toBe(true);
    expect(() =>
      encodeCanvasParameters({
        model_patches: [LORA(astral)],
        scheduler_patches: 0,
      }),
    ).toThrow("invalid_canvas_parameters");
  });
});
