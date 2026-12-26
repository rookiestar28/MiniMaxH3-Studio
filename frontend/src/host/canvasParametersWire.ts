/**
 * The closed wire form of the canvas values, the same in the authorize action and in a child's
 * prepared context. Both directions refuse what the backend would refuse.
 *
 * Floats cross as their exact binary64 bits (16 hex digits): the backend's fingerprint takes no
 * floating-point number, and a decimal spelling could differ between the two ends.
 *
 * The record is v1 when the user's canvas carries no model patches and v2 when it does, with the
 * patch list and the scheduler count as two more members. Each record has one spelling.
 */
import {
  binary64Of,
  binary64Token,
  decodeModelPatches,
  encodeModelPatches,
  admissibleModelPatches,
  type ModelPatchWire,
} from "./canvasModelPatchesWire";
import type { CanvasParameters } from "./canvasParameters";

export const CANVAS_PARAMETERS_SCHEMA = "h3.context.canvas_parameters.v1";
export const CANVAS_PARAMETERS_V2_SCHEMA = "h3.context.canvas_parameters.v2";

const TEXT = [
  "sampler_name",
  "scheduler",
  "aspect_ratio",
  "upscale_method",
  "weight_dtype",
  "clip_device",
  "ref_image_size",
] as const;
const INTEGERS = {
  noise_seed: [0, Number.MAX_SAFE_INTEGER],
  multiple: [1, 512],
  width: [16, 16_384],
  height: [16, 16_384],
} as const;
const FLOATS = {
  denoise: [0, 1],
  megapixels: [0.01, 16],
} as const;
const NAMES: readonly string[] = [
  ...TEXT,
  ...Object.keys(INTEGERS),
  ...Object.keys(FLOATS),
];
// Every character Python calls printable: no control, format, surrogate or separator but space.
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]|[^\P{Zs} ]/u;

export type CanvasParametersWire = Readonly<
  {
    schema:
      typeof CANVAS_PARAMETERS_SCHEMA | typeof CANVAS_PARAMETERS_V2_SCHEMA;
  } & Record<string, string | number | readonly ModelPatchWire[]>
>;

const within = (
  value: unknown,
  [lowest, highest]: readonly [number, number],
): boolean => typeof value === "number" && value >= lowest && value <= highest;

/** The one rule both directions apply, on the decoded values. */
function admissible(values: Record<string, unknown>): boolean {
  const names = Object.keys(values);
  if (names.length === 0 || names.some((name) => !NAMES.includes(name)))
    return false;
  if ("width" in values !== "height" in values) return false;
  return names.every((name) => {
    const value = values[name];
    if ((TEXT as readonly string[]).includes(name))
      return (
        typeof value === "string" &&
        value.length > 0 &&
        [...value].length <= 80 &&
        !UNPRINTABLE.test(value)
      );
    if (name in INTEGERS)
      return (
        Number.isSafeInteger(value) &&
        within(value, INTEGERS[name as keyof typeof INTEGERS])
      );
    return within(value, FLOATS[name as keyof typeof FLOATS]);
  });
}

/** `undefined` where the user set nothing: the member is then absent, never empty or null. */
export function encodeCanvasParameters(
  values: CanvasParameters,
): CanvasParametersWire | undefined {
  const {
    model_patches: patches,
    scheduler_patches: schedulerPatches,
    ...scalars
  } = values;
  const set = Object.entries(scalars).filter(
    ([, value]) => value !== undefined,
  );
  // The list and its scheduler count are present together or not at all.
  if ((patches === undefined) !== (schedulerPatches === undefined))
    throw new Error("invalid_canvas_parameters");
  if (set.length === 0 && patches === undefined) return undefined;
  if (set.length > 0 && !admissible(Object.fromEntries(set)))
    throw new Error("invalid_canvas_parameters");
  return Object.freeze({
    schema:
      patches === undefined
        ? CANVAS_PARAMETERS_SCHEMA
        : CANVAS_PARAMETERS_V2_SCHEMA,
    ...Object.fromEntries(
      set.map(([name, value]) => [
        name,
        name in FLOATS
          ? binary64Token(value as number)
          : (value as string | number),
      ]),
    ),
    ...(patches !== undefined && schedulerPatches !== undefined
      ? {
          model_patches: encodeModelPatches(patches, schedulerPatches),
          scheduler_patches: schedulerPatches,
        }
      : {}),
  }) as CanvasParametersWire;
}

/** `undefined` for anything that is not exactly the closed record. */
export function decodeCanvasParameters(
  wire: unknown,
): CanvasParameters | undefined {
  if (wire === null || typeof wire !== "object" || Array.isArray(wire))
    return undefined;
  const { schema, ...members } = wire as Record<string, unknown>;
  const patched = schema === CANVAS_PARAMETERS_V2_SCHEMA;
  if (schema !== CANVAS_PARAMETERS_SCHEMA && !patched) return undefined;
  const { model_patches: patchRows, scheduler_patches: schedulerPatches } =
    members;
  // IMPORTANT: v2 is the record with patches and v1 the record without. In v1 the two members are
  // unknown keys, so the closed-name check below refuses them.
  if (patched) {
    if (!("model_patches" in members) || !("scheduler_patches" in members))
      return undefined;
    delete members.model_patches;
    delete members.scheduler_patches;
  }
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(members))
    values[name] = name in FLOATS ? binary64Of(value) : value;
  if (!patched)
    return admissible(values)
      ? (Object.freeze(values) as CanvasParameters)
      : undefined;
  const patches = decodeModelPatches(patchRows);
  if (
    patches === undefined ||
    !admissibleModelPatches(patches, schedulerPatches) ||
    (Object.keys(values).length > 0 && !admissible(values))
  )
    return undefined;
  return Object.freeze({
    ...values,
    model_patches: patches,
    scheduler_patches: schedulerPatches as number,
  }) as CanvasParameters;
}
