import type { AppModeInputs } from "../host/appMode";
import { unchosenPreparationRoles } from "../host/appModeCanvasPreparation";
import type { GraphInspection } from "../host/graphAdapter";
import type { ShellState } from "./shellState";

type PreparedGuidance = Pick<
  Extract<ShellState, { status: "interactive" }>,
  "preparedGraphFingerprint" | "unchosenSourceRoles"
>;

/**
 * Sample the committed host identity and publish readiness without an event-loop yield.
 *
 * The identity is the canvas structure identity (the serialized graph without the host's
 * camera), sampled for every preparation: the readiness itself lives until it changes
 * (`reduceShellState`). The source reminder is the part that exists only while source roles
 * remain unchosen.
 */
export function preparedCanvasState(
  inputs: AppModeInputs,
  readIdentity: () => { structureFingerprint: string } | undefined,
): ShellState {
  const roles = unchosenPreparationRoles(inputs);
  const structureFingerprint = readIdentity()?.structureFingerprint;
  return {
    status: "interactive",
    reason: "canvas_ready",
    existingGraph: true,
    ...(structureFingerprint
      ? {
          preparedGraphFingerprint: structureFingerprint,
          ...(roles.length ? { unchosenSourceRoles: roles } : {}),
        }
      : {}),
  };
}

/**
 * The reminder of a state that already left `canvas_ready` with it. A rescan of an unchanged
 * `canvas_ready` state never reaches this: it keeps the whole state first (`reduceShellState`).
 */
export function retainPreparedCanvasGuidance(
  state: ShellState,
  inspection: GraphInspection,
  graphFingerprint: string | undefined,
): PreparedGuidance {
  // CRITICAL: same-write rescans must retain the source reminder. Keeping it for
  // every compatible graph would attach stale instructions to a foreign canvas.
  if (
    state.status !== "interactive" ||
    !state.unchosenSourceRoles?.length ||
    !state.preparedGraphFingerprint ||
    graphFingerprint !== state.preparedGraphFingerprint ||
    inspection.status !== "ready" ||
    inspection.existingGraphCompatible !== true
  )
    return {};
  return {
    preparedGraphFingerprint: state.preparedGraphFingerprint,
    unchosenSourceRoles: state.unchosenSourceRoles,
  };
}
