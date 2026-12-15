// What one task mode can say about fast generation, for a managed Start that decides it once for
// every family its plan uses: the host's Lightning LoRA status for the mode's basis, and whether the
// template the mode runs has the Lightning switch structure.
//
// This is a question about the host, so it never throws and never blocks: a profile that cannot be
// read is no verdict (`turbo` is undefined), and a template that cannot be loaded or has no switch
// structure is `hasSwitch: false`. Start turns either into a standard-path fallback with a notice.
import type { GenerationTurboLoraStatus } from "../contracts/generationProfileCodec";
import { record } from "./appModeContract";
import type { ModelFileChoices } from "./modelFileSettings";
import type { AppModeTemplateLoader } from "./appModeTemplateSources";
import {
  locateLightningSwitch,
  type ManagedFamilyAvailability,
} from "./templateAcceleration";
import { MODE_TEMPLATE } from "./templateGraphTopology";

export function createFastGenerationFamilyProbe(deps: {
  admission: (taskMode: string) => Promise<unknown>;
  turboLora: (
    taskMode: string,
    modelFiles?: ModelFileChoices,
  ) => GenerationTurboLoraStatus | undefined;
  loadTemplate: AppModeTemplateLoader;
}): (
  taskMode: string,
  modelFiles?: ModelFileChoices,
) => Promise<ManagedFamilyAvailability> {
  return async (taskMode, modelFiles) => {
    // The admission is what reads the host's profile: `turboLora` answers only after one, and the
    // controller never fetches the profile on its own. It fails closed without throwing.
    try {
      await deps.admission(taskMode);
    } catch {
      // No verdict; `turboLora` below then answers undefined.
    }
    const templateName = MODE_TEMPLATE[taskMode];
    let hasSwitch = false;
    if (templateName !== undefined) {
      try {
        const template = record(await deps.loadTemplate(templateName));
        // Read-only: the loader may hand back the object it caches.
        hasSwitch =
          template !== undefined &&
          locateLightningSwitch(template) !== undefined;
      } catch {
        hasSwitch = false;
      }
    }
    return {
      turbo:
        modelFiles === undefined
          ? deps.turboLora(taskMode)
          : deps.turboLora(taskMode, modelFiles),
      hasSwitch,
    };
  };
}
