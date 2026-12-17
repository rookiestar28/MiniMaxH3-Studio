/**
 * The closed wire form of the canvas values, the same in the authorize action and in a child's
 * prepared context. Both directions refuse what the backend would refuse.
 *
 * Floats cross as their exact binary64 bits (16 hex digits): the backend's fingerprint takes no
 * floating-point number, and a decimal spelling could differ between the two ends.
 */
import type { CanvasParameters } from "./canvasParameters";

export const CANVAS_PARAMETERS_SCHEMA = "h3.context.canvas_parameters.v1";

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
const TOKEN = /^[0-9a-f]{16}$/;
// Every character Python calls printable: no control, format, surrogate or separator but space.
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]|[^\P{Zs} ]/u;

export type CanvasParametersWire = Readonly<
  { schema: typeof CANVAS_PARAMETERS_SCHEMA } & Record<string, string | number>
>;

function floatToken(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return [0, 4]
    .map((offset) => view.getUint32(offset).toString(16).padStart(8, "0"))
    .join("");
}

function floatOf(token: unknown): number | undefined {
  if (typeof token !== "string" || !TOKEN.test(token)) return undefined;
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, Number.parseInt(token.slice(0, 8), 16));
  view.setUint32(4, Number.parseInt(token.slice(8), 16));
  return view.getFloat64(0);
}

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
  const set = Object.entries(values).filter(([, value]) => value !== undefined);
  if (set.length === 0) return undefined;
  if (!admissible(Object.fromEntries(set)))
    throw new Error("invalid_canvas_parameters");
  return Object.freeze({
    schema: CANVAS_PARAMETERS_SCHEMA,
    ...Object.fromEntries(
      set.map(([name, value]) => [
        name,
        name in FLOATS
          ? floatToken(value as number)
          : (value as string | number),
      ]),
    ),
  }) as CanvasParametersWire;
}

/** `undefined` for anything that is not exactly the closed record. */
export function decodeCanvasParameters(
  wire: unknown,
): CanvasParameters | undefined {
  if (wire === null || typeof wire !== "object" || Array.isArray(wire))
    return undefined;
  const { schema, ...members } = wire as Record<string, unknown>;
  if (schema !== CANVAS_PARAMETERS_SCHEMA) return undefined;
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(members))
    values[name] = name in FLOATS ? floatOf(value) : value;
  return admissible(values)
    ? (Object.freeze(values) as CanvasParameters)
    : undefined;
}
