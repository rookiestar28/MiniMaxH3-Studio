// The controller's side of the user's chosen model files: the host's node registry they are checked
// against, what a route needs to apply them, and the readiness views the shell reads.
import type {
  AppModeAdmission,
  AppModeApi,
  AppModeProfileLoader,
} from "./appModeContract";
import { createAppModeProfileAdmission } from "./appModeProfileAdmission";
import type { AppModeTemplateLoader } from "./appModeTemplateSources";
import { readHostAssetLists } from "./customAssetResolution";
import { readNodeDefinitionRegistry } from "./hostSeams";
import { modelFileReadiness, modelFileTurboStatus } from "./modelFileReadiness";
import type { ModelFileChoices } from "./modelFileSettings";

export function createAppModeModelFiles(
  api: AppModeApi,
  options: {
    loadProfile?: AppModeProfileLoader;
    readNodeDefinitions?: () => unknown;
    nodeDefinitionReadinessReached?: () => boolean;
  },
  loadTemplate: AppModeTemplateLoader,
) {
  // IMPORTANT: read lazily. The extension module is evaluated before ComfyUI
  // finishes registering every LiteGraph node class on the supported host.
  const readNodeDefinitions =
    options.readNodeDefinitions ?? readNodeDefinitionRegistry;
  // Keep present-but-unready distinct from absent during extension setup.
  const nodeDefinitionReadinessReached =
    options.nodeDefinitionReadinessReached ?? (() => true);
  const readyNodeDefinitions = () =>
    nodeDefinitionReadinessReached() ? readNodeDefinitions() : undefined;
  const profile = createAppModeProfileAdmission(api, options);
  return {
    readNodeDefinitions,
    nodeDefinitionReadinessReached,
    /** What a route needs to apply the chosen files of one run. */
    assets: (modelFiles: ModelFileChoices | undefined) => ({
      modelFiles,
      readNodeDefinitions,
      nodeDefinitionReadinessReached,
      loadTemplate,
    }),
    /** The controller members that answer for the chosen files. */
    views: {
      admission: profile.admission,
      turboLora: (taskMode: string, modelFiles?: ModelFileChoices) =>
        modelFileTurboStatus(
          profile.turboLora(taskMode),
          modelFiles,
          taskMode,
          readyNodeDefinitions,
        ),
      modelFileLists: () => readHostAssetLists(readyNodeDefinitions()),
      modelFileReadiness: (
        current: AppModeAdmission | undefined,
        taskMode: string,
        modelFiles: ModelFileChoices,
      ) =>
        modelFileReadiness(current, modelFiles, taskMode, readyNodeDefinitions),
    },
  };
}
