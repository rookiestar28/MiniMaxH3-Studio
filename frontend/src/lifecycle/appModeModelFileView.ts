// The parts of the App Mode view that the user's chosen model files change: the profile's verdict,
// the chosen files the host no longer lists, and the fast generation line's file and steps.

import type { ModelFilesBinding } from "../components/ModelFilesSection";
import {
  loraStepFamily,
  type GenerationStepsWrite,
} from "../host/generationSteps";
import { TASK_MODE_FAMILY } from "../host/templateGraphTopology";
import type { AppModeStartOptions } from "../host/appMode";
import { chosenModelFiles } from "../host/modelFileSettings";
import type { FastGenerationRequest } from "../host/templateAcceleration";
import type { ShellRuntime } from "./shellSession";

/** The Settings page's Models group; absent until the host settings seam answers. */
export function modelFilesBinding(
  ctx: ShellRuntime,
): ModelFilesBinding | undefined {
  const { session, deps } = ctx;
  const adapter = session.modelFileSettingsAdapter;
  if (adapter === undefined) return undefined;
  return {
    snapshot: session.modelFileSettingsSnapshot,
    lists: () => deps.appModeController.modelFileLists(),
    onWrite: (slot, choice) => {
      const family = loraStepFamily(slot);
      const steps = session.fastGenerationSettingsAdapter;
      if (family === undefined || steps === undefined)
        return adapter.write(slot, choice);
      // IMPORTANT: store the count in effect before the LoRA file changes. Without a stored group
      // count it can come from the chosen LoRA, and the number would move with the file.
      return steps
        .pinLightningSteps(family)
        .then((kept) => (kept ? adapter.write(slot, choice) : false));
    },
  };
}

/** The options of a retry. A single clip reads the chosen files again; a managed child keeps its parent's. */
export function retriedOptions(
  options: AppModeStartOptions,
  fastGeneration: FastGenerationRequest,
  session: ShellRuntime["session"],
): AppModeStartOptions {
  if (fastGeneration.source !== "setting")
    return { ...options, fastGeneration };
  return {
    ...options,
    fastGeneration,
    modelFiles: chosenModelFiles(session.modelFileSettingsAdapter?.read()),
  };
}

export function appModeModelFileView(ctx: ShellRuntime, taskMode: string) {
  const { session, deps, actions } = ctx;
  const modelFiles = chosenModelFiles(
    session.modelFileSettingsSnapshot.choices,
  );
  const profileAdmission = actions.currentAppModeAdmission(taskMode);
  const readiness =
    modelFiles === undefined
      ? { admission: profileAdmission, unlisted: [] }
      : deps.appModeController.modelFileReadiness(
          profileAdmission,
          taskMode,
          modelFiles,
        );
  const stored = session.fastGenerationSettingsSnapshot;
  const family = TASK_MODE_FAMILY[taskMode];
  return {
    admission: readiness.admission,
    unlistedModelFiles: readiness.unlisted,
    // the status line states the stored mode and the host's LoRA status for the selected
    // mode; it is information only and gates nothing.
    fastGeneration: {
      enabled: stored.enabled,
      steps:
        family === undefined
          ? stored.steps
          : stored.stepSettings.lightningSteps[family],
      turboLora:
        modelFiles === undefined
          ? deps.appModeController.turboLora(taskMode)
          : deps.appModeController.turboLora(taskMode, modelFiles),
      run: session.fastGenerationRun,
      normalSteps: stored.stepSettings.normalSteps,
      lightningSteps: stored.stepSettings.lightningSteps,
      pending: stored.pending,
      available: stored.status !== "setting_storage_unavailable",
      writeSteps: (change: GenerationStepsWrite) =>
        session.fastGenerationSettingsAdapter?.write(change) ??
        Promise.resolve(false),
    },
  };
}
