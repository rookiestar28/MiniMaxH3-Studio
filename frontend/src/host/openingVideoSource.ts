/** The video a longer video continues. Its locator goes only into the two requests that need it. */
import {
  OPENING_VIDEO_REFUSALS,
  type OpeningVideoRefusal,
} from "../contracts/productionPlanningCodec";
import {
  compiledOutputNodes,
  graphNodes,
  isSafeCompiledPromptEnvelope,
  record,
  type AppModeCompiledPrompt,
} from "./appModeContract";
import { H3_NODE_TYPES } from "./graphAdapter";
import { probeGraphToPrompt, serializeGraph } from "./hostSeams";
import {
  INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA,
  InputGeometryClientError,
  isSafeInputLocator,
  type InputVideoIdentityReceipt,
  type InputVideoIdentityRequest,
  type OpeningSourceSelection,
} from "./inputGeometry";

export type OpeningVideoObserver = (
  request: InputVideoIdentityRequest,
) => Promise<InputVideoIdentityReceipt>;

/** The selected video could not be read here; `code` is one the server also refuses with. */
export class OpeningVideoSourceError extends Error {
  constructor(readonly code: OpeningVideoRefusal) {
    super(code);
    this.name = "OpeningVideoSourceError";
  }
}

/** The chosen node no longer holds the file it held when the user chose it. */
export class OpeningVideoChoiceError extends Error {
  readonly code = "opening_video_changed";
  constructor() {
    super("opening_video_changed");
    this.name = "OpeningVideoChoiceError";
  }
}

/** The file the visible Load Video node names, or undefined when the node names none. */
function visibleLocator(
  visibleGraph: unknown,
  nodeId: string,
): string | undefined {
  const seen = graphNodes(visibleGraph)
    .map(record)
    .find((row) => String(row?.id) === nodeId);
  const widgets = seen?.widgets_values;
  const locator = Array.isArray(widgets) ? widgets[0] : undefined;
  return seen?.type === H3_NODE_TYPES.loadVideo && isSafeInputLocator(locator)
    ? locator
    : undefined;
}

/**
 * The file a node holds at the moment the user chooses it, or "" when it cannot be read. It is
 * page memory only: never shown, stored, logged or exported.
 */
export function readOpeningVideoFile(
  app: Parameters<typeof serializeGraph>[0],
  nodeId: string,
): string {
  const visible = serializeGraph(app);
  return visible.status === "ready"
    ? (visibleLocator(visible.value, nodeId) ?? "")
    : "";
}

/** The selection read from the canvas as it is now: for a request made outside a Start. */
export async function readOpeningVideo(
  app: Parameters<typeof serializeGraph>[0] &
    Parameters<typeof probeGraphToPrompt>[0],
  nodeId: string,
  observe: OpeningVideoObserver | undefined,
  chosenFile?: string,
): Promise<OpeningSourceSelection> {
  const visible = serializeGraph(app);
  const compile = probeGraphToPrompt(app);
  if (
    visible.status !== "ready" ||
    compile.status !== "ready" ||
    observe === undefined
  )
    throw new OpeningVideoSourceError("input_unavailable");
  const compiled = await compile.value();
  if (!isSafeCompiledPromptEnvelope(compiled))
    throw new OpeningVideoSourceError("input_unavailable");
  return captureOpeningVideo(
    visible.value,
    compiled,
    nodeId,
    observe,
    chosenFile,
  );
}

/**
 * The selected Load Video node's file and a fresh identity receipt for it. A receipt is one-shot,
 * so every request that names the video asks again.
 */
export async function captureOpeningVideo(
  visibleGraph: unknown,
  compiled: AppModeCompiledPrompt,
  nodeId: string,
  observe: OpeningVideoObserver,
  chosenFile?: string,
): Promise<OpeningSourceSelection> {
  const locator = visibleLocator(visibleGraph, nodeId);
  // CRITICAL: a node id is not a video. A rebuilt or reloaded canvas can give the chosen id to
  // another Load Video, so a caller that knows the chosen file refuses any other before the
  // identity request. Dropping this continues the wrong video and says nothing.
  if (chosenFile !== undefined && locator !== chosenFile)
    throw new OpeningVideoChoiceError();
  const output = compiledOutputNodes(compiled).find(
    (row) => row.id === nodeId,
  )?.node;
  if (locator === undefined || output?.class_type !== H3_NODE_TYPES.loadVideo)
    throw new OpeningVideoSourceError("input_unavailable");
  // CRITICAL: only the visible loader authorizes a private locator, and the compile must name the
  // same file: a widget turned into an input keeps its old value on the canvas.
  if (record(output.inputs)?.file !== locator)
    throw new OpeningVideoSourceError("input_changed");
  try {
    return Object.freeze({
      locator,
      source_identity: await observe({
        schema: INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA,
        kind: "video",
        locator,
      }),
    });
  } catch (error) {
    const category =
      error instanceof InputGeometryClientError ? error.category : undefined;
    throw new OpeningVideoSourceError(
      OPENING_VIDEO_REFUSALS.find((code) => code === category) ??
        "input_unavailable",
    );
  }
}
