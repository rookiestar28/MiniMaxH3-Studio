import { describe, expect, it } from "vitest";

import { AppModeError } from "../src/host/appModeError";
import {
  MAX_SEGMENT_SEED_INDEX,
  SEGMENT_SEED_MODULUS,
  SEGMENT_SEED_STEP,
  segmentSeed,
  segmentSeedRouteOf,
  writeSegmentSeed,
} from "../src/host/segmentSeed";

const RANGE_TOP = 2 ** 52 - 1;
const BASES = [0, 1, 261662374822964, RANGE_TOP] as const;

describe("segmentSeed", () => {
  it("pins the formula's two constants", () => {
    expect(SEGMENT_SEED_MODULUS).toBe(2n ** 52n);
    expect(SEGMENT_SEED_STEP).toBe(0x779b97f4a7c15n);
    expect(SEGMENT_SEED_STEP % 2n).toBe(1n);
    expect(MAX_SEGMENT_SEED_INDEX).toBe(63);
  });

  it.each(BASES)(
    "gives every position of the workspace cap its own safe seed in range (base %s)",
    (base) => {
      const seeds = Array.from({ length: MAX_SEGMENT_SEED_INDEX + 1 }, (_, i) =>
        segmentSeed(base, i),
      );
      expect(new Set(seeds).size).toBe(seeds.length);
      for (const seed of seeds) {
        expect(Number.isSafeInteger(seed)).toBe(true);
        expect(seed).toBeGreaterThanOrEqual(0);
        expect(seed).toBeLessThanOrEqual(RANGE_TOP);
      }
    },
  );

  it.each(BASES)("keeps the base for the first position (base %s)", (base) => {
    expect(segmentSeed(base, 0)).toBe(base);
  });

  it("is a pure function of the base and the position, so a retry or a resume reproduces it", () => {
    expect(segmentSeed(261662374822964, 3)).toBe(
      segmentSeed(261662374822964, 3),
    );
    expect(segmentSeed(261662374822964, 3)).not.toBe(
      segmentSeed(261662374822965, 3),
    );
  });

  it("matches the written values of the plan, computed independently", () => {
    expect([0, 1, 2, 3].map((i) => segmentSeed(261662374822964, i))).toEqual([
      261662374822964, 2365824823296073, 4469987271769182, 2070550092871795,
    ]);
  });

  // The session reads the route once, when it builds the resolver (plan revision 14, F1).
  it("reads the route from the proposal the session holds", () => {
    const execution = { schema: "h3.context.sequence_execution_descriptor.v1" };
    expect(segmentSeedRouteOf({ execution })).toBe("reference");
    expect(segmentSeedRouteOf({})).toBe("other");
    expect(segmentSeedRouteOf(null)).toBe("unknown");
    expect(segmentSeedRouteOf(undefined)).toBe("unknown");
  });

  it("wraps modulo 2^52 instead of leaving the range", () => {
    // 2^52 - 1 plus the step is the step minus one after the wrap.
    expect(segmentSeed(RANGE_TOP, 1)).toBe(Number(SEGMENT_SEED_STEP) - 1);
  });

  // F3 (plan revision 14): only a later position needs a safe non-negative integer base, and the
  // refusal is the graph refusal. The modulus keeps the result in range, so a base of 2^52 or more
  // is fine, and a first position returns the template's own value, whatever it is.
  it.each([-1, 0.5, Number.NaN, 2 ** 53, Number.MAX_SAFE_INTEGER + 2])(
    "refuses the base %s from the second position on, as an incompatible graph",
    (base) => {
      expect(() => segmentSeed(base, 1)).toThrowError(AppModeError);
      expect(() => segmentSeed(base, 1)).toThrowError(
        expect.objectContaining({ code: "incompatible_graph" }),
      );
    },
  );

  it.each([-1, 0.5, 2 ** 52, 2 ** 53, Number.MAX_SAFE_INTEGER])(
    "returns the template's value %s at the first position",
    (base) => {
      expect(segmentSeed(base, 0)).toBe(base);
    },
  );

  it.each([2 ** 52, 2 ** 52 + 5, Number.MAX_SAFE_INTEGER])(
    "reduces the base %s into range from the second position on",
    (base) => {
      for (let index = 1; index < 8; index += 1) {
        const seed = segmentSeed(base, index);
        expect(Number.isSafeInteger(seed)).toBe(true);
        expect(seed).toBeGreaterThanOrEqual(0);
        expect(seed).toBeLessThan(2 ** 52);
      }
    },
  );

  it.each([-1, 1.5, Number.NaN, 64, 1000])("refuses the position %s", (i) => {
    expect(() => segmentSeed(5, i)).toThrowError(AppModeError);
  });
});

const noise = (seed: unknown = 157368968253448, named = true) => ({
  id: 129,
  type: "RandomNoise",
  widgets_values: [seed, "randomize"],
  ...(named
    ? {
        widgets_values_named: {
          noise_seed: seed,
          control_after_generate: "randomize",
        },
      }
    : {}),
});

describe("writeSegmentSeed", () => {
  it("writes both copies of the seed and leaves the control widget alone", () => {
    const node = noise();
    const sharedValues = node.widgets_values;
    const workflow = { nodes: [{ id: 1, type: "Other" }, node] };
    const written = writeSegmentSeed(workflow, 2);
    const expected = segmentSeed(157368968253448, 2);
    expect(written).toEqual({ nodeId: "129", seed: expected });
    expect(node.widgets_values).toEqual([expected, "randomize"]);
    expect(node.widgets_values_named).toEqual({
      noise_seed: expected,
      control_after_generate: "randomize",
    });
    // The template's own array may be shared: it is copied, never edited.
    expect(sharedValues).toEqual([157368968253448, "randomize"]);
  });

  it("writes the base back for the first position", () => {
    const node = noise();
    expect(writeSegmentSeed({ nodes: [node] }, 0).seed).toBe(157368968253448);
    expect(node.widgets_values[0]).toBe(157368968253448);
  });

  it("keeps a template seed of 2^52 or more for the first position", () => {
    const node = noise(2 ** 52 + 7);
    expect(writeSegmentSeed({ nodes: [node] }, 0).seed).toBe(2 ** 52 + 7);
    expect(node.widgets_values[0]).toBe(2 ** 52 + 7);
  });

  it("does not add a named map the template lacks", () => {
    const node = noise(157368968253448, false);
    writeSegmentSeed({ nodes: [node] }, 1);
    expect(node).not.toHaveProperty("widgets_values_named");
    expect(node.widgets_values[0]).toBe(segmentSeed(157368968253448, 1));
  });

  it.each([
    ["no noise node", { nodes: [{ id: 1, type: "Other" }] }],
    ["two noise nodes", { nodes: [noise(), { ...noise(), id: 130 }] }],
    ["a non-numeric seed", { nodes: [noise("1")] }],
    ["a negative seed", { nodes: [noise(-1)] }],
    ["a fractional seed", { nodes: [noise(0.5)] }],
    [
      "a named map without the seed key",
      {
        nodes: [
          {
            ...noise(157368968253448, false),
            widgets_values_named: { control_after_generate: "randomize" },
          },
        ],
      },
    ],
    ["no node list", {}],
  ])("refuses %s before anything is written", (_name, workflow) => {
    expect(() => writeSegmentSeed(workflow as never, 1)).toThrowError(
      AppModeError,
    );
  });
});
