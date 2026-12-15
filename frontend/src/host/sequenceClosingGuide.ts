import {
  CONTINUATION_PIN_GUIDE_NODE_TYPE,
  CONTINUATION_TAIL_NODE_TYPE,
} from "./sequenceContinuationMaterialization";

/**
 * A sequence child's closing-guide image, read from its compiled prompt's `MiniMaxH3AddGuide`
 * nodes. Three outcomes:
 * - the closing guide's `image` value, when there is exactly one closing guide;
 * - `undefined`, when there is no closing guide (a T2VA, I2VA or Ref2VA child);
 * - `null`, to refuse: more than one pin, more than one closing-guide candidate, or a closing guide
 *   with no `image`.
 *
 * CRITICAL: the continuation pin is the same class as the closing guide, so a sequence child's
 * guides are told apart by what they are, never by class order or count. The pin is the guide at
 * frame 0 whose `image` is a continuation Tail's slot 0; every other guide is a closing-guide
 * candidate. Taking the first guide as the closing one read a pinned T2VA child's Tail link as its
 * last frame, and the compiled admission refused it `compatibility` before it was queued.
 *
 * This predicate is the twin of the observation's pin filter (`preparedSequenceObservation.ts`,
 * `preparedSequenceExecutionSources`): a change to one must be made to the other. The parity test
 * in `preparedSequenceController.test.ts` keeps them in step. Keep this module pure, with type and
 * constant imports only, and the compatibility predicate (`appModeExistingRoute.ts`) its only
 * importer.
 */
export function sequenceClosingImage(
  byClass: ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>,
  typeById: ReadonlyMap<string, string>,
): unknown {
  let pins = 0;
  const closers: Record<string, unknown>[] = [];
  for (const guide of byClass.get(CONTINUATION_PIN_GUIDE_NODE_TYPE) ?? []) {
    const inputs = guide.inputs;
    const values =
      inputs !== null && typeof inputs === "object" && !Array.isArray(inputs)
        ? (inputs as Record<string, unknown>)
        : {};
    const image = values.image;
    if (
      values.frame_idx === 0 &&
      Array.isArray(image) &&
      image.length === 2 &&
      (typeof image[0] === "string" || typeof image[0] === "number") &&
      image[1] === 0 &&
      typeById.get(String(image[0])) === CONTINUATION_TAIL_NODE_TYPE
    )
      pins += 1;
    else closers.push(values);
  }
  if (pins > 1 || closers.length > 1) return null;
  if (closers.length === 0) return undefined;
  return closers[0]!.image ?? null;
}
