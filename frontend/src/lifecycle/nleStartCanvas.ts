/**
 * the one canvas snapshot a longer-video Start works from. Its settings are read from that
 * snapshot, and the frame or reference media are read and proven against the same one.
 */
import type { AppModeCompiledPrompt } from "../host/appMode";
import {
  graphFingerprint,
  isSafeCompiledPromptEnvelope,
} from "../host/appModeContract";
import type { CanvasParameters } from "../host/canvasParameters";
import type { GenerationCanvasRequest } from "../host/generationCanvas";
import { probeGraphToPrompt, serializeGraph } from "../host/hostSeams";
import { SequenceMediaBindingError } from "../host/sequenceMediaBindings";
import type { ShellDeps } from "./shellSession";

export type StartCanvasCapture = <T>(
  read: (visibleGraph: unknown, compiled: AppModeCompiledPrompt) => Promise<T>,
) => Promise<T>;

export type NleStartCanvas =
  | Readonly<{
      status: "ready";
      values: CanvasParameters;
      capture: StartCanvasCapture;
    }>
  | Readonly<{
      status: "refused";
      failure: string;
      failureNode: string | null;
    }>;

/** `stillCurrent` says whether the Context, plan and readiness are the ones Start was pressed on. */
export async function readNleStartCanvas(
  deps: Pick<ShellDeps, "app" | "appModeController">,
  hostGraph: () => unknown,
  request: GenerationCanvasRequest,
  stillCurrent: () => boolean,
): Promise<NleStartCanvas> {
  const graph = hostGraph();
  const visible = serializeGraph(deps.app);
  const canvas = await deps.appModeController.generationCanvas(
    visible,
    request,
  );
  if (canvas.status === "refused") return canvas;
  if (!stillCurrent())
    return { status: "refused", failure: "canvas_changed", failureNode: null };
  // CRITICAL: Generate captures the imported Context's concrete sources exactly once.
  // Readiness and polling cannot consume receipts, and edits during observation cannot
  // authorize a stale canvas or silently switch to a different Context/plan. The frame and
  // the visual parent share this one read, capture and unchanged-canvas proof, so neither
  // can skip the proof that the other relies on. The proof starts at the snapshot the
  // settings were read from: re-serializing here would let media and settings differ.
  const capture: StartCanvasCapture = async (read) => {
    const compile = probeGraphToPrompt(deps.app);
    if (visible.status !== "ready" || compile.status !== "ready")
      throw new SequenceMediaBindingError("sequence_media_unavailable");
    const fingerprint = graphFingerprint(visible.value);
    const compiled = await compile.value();
    if (!isSafeCompiledPromptEnvelope(compiled))
      throw new SequenceMediaBindingError("sequence_media_unavailable");
    const captured = await read(visible.value, compiled);
    const after = serializeGraph(deps.app);
    if (
      hostGraph() !== graph ||
      after.status !== "ready" ||
      graphFingerprint(after.value) !== fingerprint ||
      !stillCurrent()
    )
      throw new SequenceMediaBindingError("sequence_media_changed");
    return captured;
  };
  return { status: "ready", values: canvas.values, capture };
}
