/**
 * The noise seed of one segment of a long film (, Amendment A1).
 *
 * Every managed child of a reference-mode film is built from the same template, and the product
 * writes no seed, so before this module each segment ran on the template's own seed. With the same
 * seed, and a card and a text that barely move between segments, the later segments of a long film
 * came out as near copies of each other (the blind review of A11, 2026-12-13).
 *
 * CRITICAL: the seed of segment `k` is a pure function of the template's seed `S` and the segment's
 * position: `seed = (S + index * STEP) mod 2^52`. Do not draw it from a clock, a random source, the
 * queue or a counter that lives in memory. A retry or a resume of segment N rebuilds the child from
 * the same template and the same position and must queue the very seed it queued before; a random
 * draw would make a retried segment differ from the one it replaces.
 * - Position 0 keeps `S` whatever its value, so a first segment's graph is byte-equal to what it was
 *   before this module. Later positions need `S` to be a safe non-negative integer; the modulus keeps
 *   the result in range.
 * - `STEP` is odd, so it is coprime to 2^52: no two positions below 2^52 share a seed, whatever `S` is.
 *   An even step (or a modulus that is not a power of two with a step that divides it) would repeat
 *   seeds inside the 64 positions of a workspace.
 * - The range `[0, 2^52 - 1]` is the one the planning codec admits and a JS number holds exactly. A
 *   modulus of 2^53 or 2^64 would leave the range, and the host's widget would round the value.
 * - The product leaves the template's `randomize` control alone: rewriting it would change the first
 *   segment's bytes. The host proof reads the queued seeds.
 */
import { AppModeError } from "./appModeError";
import { writeWidgetValue } from "./widgetValueWrite";

export const SEGMENT_SEED_MODULUS = 2n ** 52n;
/** The low 52 bits of the golden-ratio constant 0x9E3779B97F4A7C15. It is odd. */
export const SEGMENT_SEED_STEP = 0x779b97f4a7c15n;
/** The segment workspace cap (`MAX_WORKSPACE_SEGMENTS` is 64) as the largest zero-based position. */
export const MAX_SEGMENT_SEED_INDEX = 63;

/**
 * What the session knows of the plan's route when it builds the resolver: the proposal's execution
 * descriptor is there (`reference`), the proposal is there without one (`other`), or no proposal is
 * loaded (`unknown`, as after a page reload that recovers a sequence).
 */
export type SegmentSeedRoute = "reference" | "other" | "unknown";

/** The route of the proposal the session holds when it builds the resolver (`null` and `undefined`: none). */
export const segmentSeedRouteOf = (
  proposal: Readonly<{ execution?: unknown }> | null | undefined,
): SegmentSeedRoute =>
  proposal === undefined || proposal === null
    ? "unknown"
    : proposal.execution === undefined
      ? "other"
      : "reference";

/**
 * The start option for the child `prepared` at `index` of a plan on route `route`. Every Ref2VA child
 * of a reference-route plan gets its own seed, whether its context is V2 or V3: a cut slot with a
 * cut successor is a V2, and a film cut at every boundary is all V2. A plan known to be off the
 * route, and any text-only child, keep the template's seed, byte for byte.
 *
 * CRITICAL: an `unknown` route (a recovered sequence after a page reload has no proposal to read)
 * seeds a Ref2VA child exactly like `reference`. Refusing it would stop every recovered long film,
 * and leaving it on the template seed would bring back the repeated segments this module exists to
 * remove. The cost is a known limit: a recovered Cuts-only sequence (a plan off the route) takes
 * positional seeds for its later Ref2VA children. Do not turn `unknown` into a refusal or into
 * `other` without a route that survives a reload (a recovery pointer version).
 */
export function segmentSeedOption(
  prepared: object,
  index: number,
  route: SegmentSeedRoute,
): Readonly<{ segmentSeedIndex?: number }> {
  const mode = (prepared as { sequence_task_mode?: unknown })
    .sequence_task_mode;
  return mode === "ref2va" && route !== "other"
    ? { segmentSeedIndex: index }
    : {};
}

/** The seed of the segment at the zero-based `index`, derived from the template's seed `base`. */
export function segmentSeed(base: number, index: number): number {
  if (!Number.isInteger(index) || index < 0 || index > MAX_SEGMENT_SEED_INDEX)
    throw new AppModeError(
      "invalid_request",
      "the segment position is outside the workspace range",
    );
  if (index === 0) return base;
  if (!Number.isSafeInteger(base) || base < 0)
    throw new AppModeError(
      "incompatible_graph",
      "the template's noise seed is not a safe non-negative integer",
    );
  return Number(
    (BigInt(base) + BigInt(index) * SEGMENT_SEED_STEP) % SEGMENT_SEED_MODULUS,
  );
}

/**
 * Write the seed of the segment at `index` into the one `RandomNoise` node of a materialized root
 * workflow, both widget copies together, and say which node it was. The template's value is the
 * base. A graph with no such node, with more than one, or whose first widget is not a number (or,
 * after position 0, not a safe non-negative integer) is refused before anything is written.
 */
export function writeSegmentSeed(
  workflow: Readonly<Record<string, unknown>>,
  index: number,
): Readonly<{ nodeId: string; seed: number }> {
  const nodes = workflow.nodes;
  const noise = (Array.isArray(nodes) ? nodes : []).filter(
    (node): node is Record<string, unknown> =>
      typeof node === "object" &&
      node !== null &&
      (node as Record<string, unknown>).type === "RandomNoise",
  );
  if (noise.length !== 1)
    throw new AppModeError(
      "incompatible_graph",
      "the reference template must hold exactly one noise node for a segment seed",
    );
  const node = noise[0]!;
  const widgets = node.widgets_values;
  const base = Array.isArray(widgets) ? widgets[0] : undefined;
  if (typeof base !== "number")
    throw new AppModeError(
      "incompatible_graph",
      "the reference template's noise node carries no numeric seed",
    );
  const seed = segmentSeed(base, index);
  const written = writeWidgetValue(node, 0, "noise_seed", seed);
  // A named map that lacks `noise_seed` would be restored over the positional write by newer host
  // frontends, so the seed would silently stay the template's: refuse instead of queueing it.
  if (written === undefined || written.state === "partial")
    throw new AppModeError(
      "incompatible_graph",
      "the reference template's noise seed could not be written",
    );
  return Object.freeze({ nodeId: String(node.id), seed });
}
