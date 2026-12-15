/**
 * The continuation constants the browser shares between its two readers of a joined segment: the
 * prepared-context resolver, which checks the shape of a value the backend computed, and the
 * workbench codec, which checks a complete joined segment's delivered geometry against its seconds.
 *
 * The backend (`core.sequence_continuation`, `core.length`) stays the authority. These restate only
 * the 39-frame pin, the `5 + 17k` generation lattice, its trained ceiling, the shortest join and
 * the frame rate. The duration's own frame count and its accepted range are never recomputed here.
 */

export const PIN_FRAMES = 39;
export const LATTICE_OFFSET = 5;
export const LATTICE_STEP = 17;
export const MAX_GENERATED_FRAMES = 362;
export const FRAMES_PER_SECOND = 24;
export const MIN_SHOWN_SECONDS = 4;

/**
 * The frames a continuous join that shows `seconds` whole seconds generates: its shown frames plus
 * the pin, aligned up to the lattice. `null` where the backend has no such join: `seconds` not a
 * whole number of at least `MIN_SHOWN_SECONDS`, or an aligned count past the trained ceiling.
 */
export function pinnedGenerationFrames(seconds: number): number | null {
  if (!Number.isSafeInteger(seconds) || seconds < MIN_SHOWN_SECONDS)
    return null;
  const target = FRAMES_PER_SECOND * seconds + PIN_FRAMES;
  const generated =
    LATTICE_OFFSET +
    LATTICE_STEP * Math.ceil((target - LATTICE_OFFSET) / LATTICE_STEP);
  return generated <= MAX_GENERATED_FRAMES ? generated : null;
}
