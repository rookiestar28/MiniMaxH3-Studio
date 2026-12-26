/**
 * One longer-video Start and the canvas it works from. See `host/userCanvas.ts`.
 */
import { snapshotGraph } from "../host/appModeContract";
import { readActiveWorkflow } from "../host/canvasOwnedWrite";
import { readVisibleGraph, serializeGraph } from "../host/hostSeams";
import { CanvasNotRestoredError, putBackCanvas } from "../host/userCanvas";
import type { ShellRuntime } from "./shellSession";

/**
 * Whether the visible canvas is one a film left on this tab. A Context run from it is that film's
 * last segment, not the user's own text and length.
 */
export function showsFilmCanvas({
  session,
  deps,
}: Pick<ShellRuntime, "session" | "deps">): boolean {
  // A record kept for this must never stop a Context from being shown.
  try {
    const workflow = readActiveWorkflow(deps.app);
    return (
      workflow !== undefined &&
      session.userCanvas.leftByFilm(workflow, () => readVisibleGraph(deps.app))
    );
  } catch {
    return false;
  }
}

/**
 * Called before the Start reads the canvas. Where the canvas is still what a film left and this film
 * reads it, the user's workflow is put back first; a canvas the user changed is never written.
 *
 * Answers what a child calls when its prompt is about to be queued, or `undefined` where there is no
 * open workflow or no canvas to keep.
 */
export async function keepStartCanvas(
  { session, deps }: Pick<ShellRuntime, "session" | "deps">,
  workflow: object | undefined,
  readsCanvas: boolean,
): Promise<(() => void) | undefined> {
  // CRITICAL: everything before this can wait on the user. Another tab's graph, read here, would be
  // recorded as this workflow's own and written over it at a later Start.
  if (workflow === undefined || readActiveWorkflow(deps.app) !== workflow)
    return undefined;
  const shown = serializeGraph(deps.app);
  if (shown.status !== "ready") return undefined;
  const held = session.userCanvas.sourceFor(workflow, shown.value);
  if (held !== undefined && readsCanvas) {
    try {
      // IMPORTANT: a declared write, so the configure hook keeps the Context the film is made from.
      await putBackCanvas(deps.app, held, workflow, () => {
        session.ownedGraphConfigureDepth += 1;
        return () => {
          session.ownedGraphConfigureDepth -= 1;
        };
      });
    } catch {
      // Nothing is authorized on a canvas of unknown content.
      throw new CanvasNotRestoredError();
    }
  }
  // The film made from a canvas an earlier film left still replaces the user's own workflow.
  // CRITICAL: a film's canvas run since (a new seed) is still the film's. Taking it for the user's
  // own would replace the only kept copy of their workflow with one segment's graph.
  const source =
    held ??
    session.userCanvas.replacedBy(workflow, shown.value) ??
    snapshotGraph(shown.value);
  if (source === undefined) return undefined;
  const left = session.userCanvas.film(workflow, source);
  return () => {
    // CRITICAL: this runs at the last point before the host gets the prompt, and a record kept for
    // a later convenience must never stop a generation. A canvas that cannot be read is not kept.
    try {
      // Only the tab the film writes into has a record.
      if (readActiveWorkflow(deps.app) === workflow)
        left(readVisibleGraph(deps.app));
    } catch {
      return;
    }
  };
}
