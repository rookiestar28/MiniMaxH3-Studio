// What a managed Start decides about fast generation, once, before it authorizes a sequence.
//
// The decision is made here, from the stored setting and what the host says about each task-mode
// family the approved plan uses, and it is the only place a managed sequence's acceleration is chosen:
// the authorization carries it, the backend echoes it, and every child runs on that echo.
import { GENERATION_STEPS_DEFAULT } from "../host/generationSteps";
import type { ModelFileChoices } from "../host/modelFileSettings";
import {
  decideManagedGenerationAcceleration,
  type ManagedFamilyAvailability,
  type ManagedGenerationDecision,
} from "../host/templateAcceleration";
import {
  TASK_MODE_FAMILY,
  type ModeFamily,
} from "../host/templateGraphTopology";
import type { ShellRuntime } from "./shellSession";

type ProposalModes = Readonly<{
  segments: readonly Readonly<{ task_mode: string }>[];
  execution?: Readonly<{
    card: Readonly<{ state: string }> | null;
  }>;
}>;

/** A host that cannot be asked about a mode is a mode that cannot run fast, never an error. */
const UNKNOWN_FAMILY: ManagedFamilyAvailability = Object.freeze({
  turbo: undefined,
  hasSwitch: false,
});

/**
 * The task modes the plan's children will run.
 *
 * CRITICAL: a text-only film whose still has been adopted keeps `t2va` segments in its proposal and
 * runs every one of them as `ref2va` (the backend derives it, `reference_segment_execution`). Asking
 * about the proposal's modes would decide the wrong group, and the backend refuses a record whose
 * groups are not the ones it authorizes.
 */
function plannedModes(
  proposal: ProposalModes | null | undefined,
  contextMode: string | undefined,
): readonly string[] {
  if (proposal?.execution?.card?.state === "ready") return ["ref2va"];
  const modes = [
    ...new Set(proposal?.segments.map((segment) => segment.task_mode) ?? []),
  ];
  if (modes.length > 0) return modes;
  return contextMode === undefined ? [] : [contextMode];
}

export function createNleFastGenerationStart(ctx: ShellRuntime) {
  const { session, deps } = ctx;
  // IMPORTANT: the guard spans the host questions, which are asynchronous. Start's own "starting"
  // state is only written after them, so without this a second click would pass the startable check
  // while the first is still waiting and authorize a second parent.
  let deciding = false;

  /**
   * The decision, or `undefined` when this Start must not go on: another Start is already deciding,
   * or `stillCurrent` no longer holds because the plan or its readiness changed while the host was
   * being asked. The stored settings are read once, here, so the decision cannot disagree with itself.
   * The chosen model files are read once by the caller, which also authorizes them.
   */
  return async function decideFastGenerationAtStart(
    proposal: ProposalModes | null | undefined,
    contextMode: string | undefined,
    stillCurrent: () => boolean,
    modelFiles?: ModelFileChoices,
  ): Promise<ManagedGenerationDecision | undefined> {
    if (deciding) return undefined;
    deciding = true;
    let decision: ManagedGenerationDecision;
    try {
      const settings =
        session.fastGenerationSettingsAdapter?.readSteps() ??
        GENERATION_STEPS_DEFAULT;
      const groups: Partial<Record<ModeFamily, string[]>> = {};
      for (const mode of plannedModes(proposal, contextMode)) {
        const group = TASK_MODE_FAMILY[mode];
        if (group !== undefined) (groups[group] ??= []).push(mode);
      }
      const ask = async (mode: string): Promise<ManagedFamilyAvailability> => {
        try {
          return await (modelFiles === undefined
            ? deps.appModeController.fastGenerationFamily(mode)
            : deps.appModeController.fastGenerationFamily(mode, modelFiles));
        } catch {
          return UNKNOWN_FAMILY;
        }
      };
      // Off asks the host nothing: every group then runs the normal-mode count.
      const asked = await Promise.all(
        Object.entries(groups).map(async ([group, modes]) => [
          group,
          settings.fastGeneration ? await Promise.all(modes.map(ask)) : [],
        ]),
      );
      decision = decideManagedGenerationAcceleration(
        settings,
        Object.fromEntries(asked),
      );
    } finally {
      deciding = false;
    }
    return stillCurrent() ? decision : undefined;
  };
}
