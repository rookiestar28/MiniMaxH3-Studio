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
import {
  readGenerationCanvas,
  type GenerationCanvasRequest,
} from "./generationCanvas";
import { serializeGraph } from "./hostSeams";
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
    ) => readGenerationCanvas(visible, request, loadTemplate),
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
