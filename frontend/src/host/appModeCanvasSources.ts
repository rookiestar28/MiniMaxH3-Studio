// What the visible canvas offers App Mode: its image and media sources and the anchors a connect
// designation can use. Every listing is read-only and answers with nothing, never an error, when the
// canvas cannot be read, so a render on a host in a transient state never throws.
import {
  listAppModeImageSources,
  listAppModeMediaSources,
} from "./appModeCensus";
import {
  record,
  type AppModeApp,
  type AppModeImageSource,
  type AppModeMediaSource,
} from "./appModeContract";
import type { AppModeTemplateLoader } from "./appModeTemplateSources";
import { readHostAssetChoices } from "./customAssetResolution";
import {
  readGenerationCanvas,
  type GenerationCanvasRequest,
} from "./generationCanvas";
import { readNodeDefinitionRegistry, serializeGraph } from "./hostSeams";
import {
  admitCanvasForConnect,
  type CanvasAdmission,
} from "./templateMaterialization";

export function createAppModeCanvasSources(
  app: AppModeApp,
  loadTemplate: AppModeTemplateLoader,
) {
  return {
    // what a longer video takes from the canvas, or why it cannot start.
    generationCanvas: (
      visible: Parameters<typeof readGenerationCanvas>[0],
      request: GenerationCanvasRequest,
    ) =>
      readGenerationCanvas(
        visible,
        {
          ...request,
          // Every turbo slot reads the one LoRA list; a list that cannot be read is left out.
          hostLoras:
            request.hostLoras ??
            readHostAssetChoices(
              readNodeDefinitionRegistry(),
              "image_turbo_lora",
            ),
        },
        loadTemplate,
      ),
    imageSources: (): AppModeImageSource[] => {
      const visible = serializeGraph(app);
      if (visible.status !== "ready") return [];
      try {
        return listAppModeImageSources(visible.value);
      } catch {
        return [];
      }
    },
    //  D13: report anchors for designation; an unreadable canvas is tier C.
    connectCandidates: (): CanvasAdmission => {
      const empty = { tier: "unavailable" as const, anchors: [] };
      const visible = serializeGraph(app);
      if (visible.status !== "ready") return empty;
      try {
        return admitCanvasForConnect(record(visible.value) ?? {});
      } catch {
        return empty;
      }
    },
    mediaSources: (): AppModeMediaSource[] => {
      const visible = serializeGraph(app);
      if (visible.status !== "ready") return [];
      try {
        return listAppModeMediaSources(visible.value);
      } catch {
        return [];
      }
    },
  };
}
