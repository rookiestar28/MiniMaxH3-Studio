/**
 * The model patches a user put on the canvas, as they cross the wire inside the canvas record.
 *
 * The allowlist is closed: a LoRA that changes the model only, and the MiniMax sigma shift. The
 * backend never opens a file name; it checks the shape and holds the name as opaque text, and the
 * browser checks it against the host's own list. Both ends read one fixture of names and records,
 * so neither can change what it accepts or refuses alone.
 *
 * Floats cross as their exact binary64 bits (16 hex digits), as the other canvas values do.
 */
import { isSafeAssetEntry } from "./officialAssetResolution";

export const MAX_MODEL_PATCHES = 4;
/** The canonical UTF-8 size of the whole encoded list, the same bytes the backend measures. */
export const MODEL_PATCHES_BUDGET_BYTES = 5_000;
export const LORA_STRENGTH_BOUNDS = [-100, 100] as const;
export const SIGMA_SHIFT_BOUNDS = [0.01, 100] as const;

export type LoraPatch = Readonly<{
  kind: "lora";
  lora_name: string;
  strength_model: number;
}>;
export type SigmaShiftPatch = Readonly<{
  kind: "sigma_shift";
  shift_video: number;
  shift_audio: number;
}>;
export type ModelPatch = LoraPatch | SigmaShiftPatch;
export type ModelPatchWire = Readonly<Record<string, string>>;

const TOKEN = /^[0-9a-f]{16}$/;
const ENCODER = new TextEncoder();

export function binary64Token(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return [0, 4]
    .map((offset) => view.getUint32(offset).toString(16).padStart(8, "0"))
    .join("");
}

export function binary64Of(token: unknown): number | undefined {
  if (typeof token !== "string" || !TOKEN.test(token)) return undefined;
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, Number.parseInt(token.slice(0, 8), 16));
  view.setUint32(4, Number.parseInt(token.slice(8), 16));
  return view.getFloat64(0);
}

function within(
  value: unknown,
  [lowest, highest]: readonly [number, number],
): value is number {
  // A NaN fails both comparisons.
  return typeof value === "number" && value >= lowest && value <= highest;
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a host list entry can be carried unchanged: the host-name rule the browser already
 * applies to every entry it shows or writes, and the two shapes that rule leaves open.
 *
 * CRITICAL: the backend rewrites every string it holds into Unicode normalization form C and
 * cannot encode a lone surrogate. A name that is not in form C, or that holds one, would reach the
 * authorization's bytes and the size check as a different name than the one the host lists, so it
 * is refused here instead of changed. A host that lists names in another form is refused too.
 */
export function isCarriablePatchName(value: unknown): value is string {
  return (
    isSafeAssetEntry(value) &&
    !hasLoneSurrogate(value) &&
    value.normalize("NFC") === value
  );
}

export function modelPatchesBytes(rows: readonly ModelPatchWire[]): number {
  return ENCODER.encode(JSON.stringify(rows)).length;
}

export function admissibleModelPatches(
  patches: unknown,
  schedulerPatches: unknown,
): patches is readonly ModelPatch[] {
  if (
    !Array.isArray(patches) ||
    patches.length < 1 ||
    patches.length > MAX_MODEL_PATCHES ||
    !Number.isSafeInteger(schedulerPatches) ||
    (schedulerPatches as number) < 0 ||
    (schedulerPatches as number) > patches.length
  )
    return false;
  return (patches as readonly unknown[]).every((patch) => {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch))
      return false;
    const row = patch as Record<string, unknown>;
    if (row.kind === "lora")
      return (
        Object.keys(row).length === 3 &&
        isCarriablePatchName(row.lora_name) &&
        within(row.strength_model, LORA_STRENGTH_BOUNDS)
      );
    if (row.kind === "sigma_shift")
      return (
        Object.keys(row).length === 3 &&
        within(row.shift_video, SIGMA_SHIFT_BOUNDS) &&
        within(row.shift_audio, SIGMA_SHIFT_BOUNDS)
      );
    return false;
  });
}

function rowOf(patch: ModelPatch): ModelPatchWire {
  // IMPORTANT: members in sorted key order. The backend's canonical bytes sort the keys, and the
  // budget is measured on those bytes, so `JSON.stringify` here must produce the same ones.
  return patch.kind === "lora"
    ? {
        kind: "lora",
        lora_name: patch.lora_name,
        strength_model: binary64Token(patch.strength_model),
      }
    : {
        kind: "sigma_shift",
        shift_audio: binary64Token(patch.shift_audio),
        shift_video: binary64Token(patch.shift_video),
      };
}

/** The rows of a list the backend would accept; throws for any other, never sends a part. */
export function encodeModelPatches(
  patches: readonly ModelPatch[],
  schedulerPatches: number,
): readonly ModelPatchWire[] {
  if (!admissibleModelPatches(patches, schedulerPatches))
    throw new Error("invalid_canvas_parameters");
  const rows = patches.map(rowOf);
  if (modelPatchesBytes(rows) > MODEL_PATCHES_BUDGET_BYTES)
    throw new Error("invalid_canvas_parameters");
  return Object.freeze(rows.map((row) => Object.freeze(row)));
}

const LORA_MEMBERS = ["kind", "lora_name", "strength_model"] as const;
const SHIFT_MEMBERS = ["kind", "shift_audio", "shift_video"] as const;

function hasExactly(
  row: Record<string, unknown>,
  members: readonly string[],
): boolean {
  const names = Object.keys(row);
  return (
    names.length === members.length &&
    members.every((member) => Object.hasOwn(row, member))
  );
}

/** `undefined` for anything that is not exactly the closed list inside the budget. */
export function decodeModelPatches(
  wire: unknown,
): readonly ModelPatch[] | undefined {
  if (
    !Array.isArray(wire) ||
    wire.length < 1 ||
    wire.length > MAX_MODEL_PATCHES
  )
    return undefined;
  const patches: ModelPatch[] = [];
  for (const entry of wire as readonly unknown[]) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry))
      return undefined;
    const row = entry as Record<string, unknown>;
    if (row.kind === "lora" && hasExactly(row, LORA_MEMBERS)) {
      const strength = binary64Of(row.strength_model);
      if (strength === undefined || typeof row.lora_name !== "string")
        return undefined;
      patches.push({
        kind: "lora",
        lora_name: row.lora_name,
        strength_model: strength,
      });
    } else if (row.kind === "sigma_shift" && hasExactly(row, SHIFT_MEMBERS)) {
      const video = binary64Of(row.shift_video);
      const audio = binary64Of(row.shift_audio);
      if (video === undefined || audio === undefined) return undefined;
      patches.push({
        kind: "sigma_shift",
        shift_video: video,
        shift_audio: audio,
      });
    } else {
      return undefined;
    }
  }
  // The names and bounds are checked once, by the rule the encoder applies.
  if (!admissibleModelPatches(patches, 0)) return undefined;
  if (modelPatchesBytes(patches.map(rowOf)) > MODEL_PATCHES_BUDGET_BYTES)
    return undefined;
  return Object.freeze(patches.map((patch) => Object.freeze(patch)));
}
