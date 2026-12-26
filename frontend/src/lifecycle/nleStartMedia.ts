/**
 * /: what one longer-video Start reads besides the plan: the card's one picture, the
 * mode's frames or visual references, and the video the film continues. Everything read from the
 * canvas goes through the one capture of the snapshot the settings were read from.
 */
import type { SidebarWorkspaceProjection } from "../contracts/sidebarWorkspaceCodec";
import type { ManagedSerialSequenceStartIntent } from "../host/managedSequenceRunnerContract";
import {
  captureOpeningVideo,
  OpeningVideoSourceError,
} from "../host/openingVideoSource";
import { captureReferenceCardBindings } from "../host/referenceCardBinding";
import { SequenceMediaBindingError } from "../host/sequenceMediaBindings";
import { captureQualifiedSequenceMediaBindings } from "../host/sequenceMediaCapture";
import { CanvasNotRestoredError } from "../host/userCanvas";
import { withVisualStartMedia } from "../host/visualSequenceMediaCapture";
import type { NlePlanningState } from "../state/nleWorkspaceState";
import type { StartCanvasCapture } from "./nleStartCanvas";
import type { ShellDeps } from "./shellSession";

export async function withNleStartMedia(
  intent: ManagedSerialSequenceStartIntent,
  {
    context,
    cardFile,
    planning,
  }: Readonly<{
    context: SidebarWorkspaceProjection | undefined;
    cardFile: Readonly<{ locator: string }> | undefined;
    planning: NlePlanningState;
  }>,
  deps: Pick<ShellDeps, "inputGeometryClient" | "inputVideoIdentityClient">,
  captureOnCanvas: StartCanvasCapture,
  markCapturing: () => void,
): Promise<ManagedSerialSequenceStartIntent> {
  const mode = context?.task_mode;
  if (cardFile !== undefined) {
    // The film runs on its card: the one picture is bound from its own file, and nothing of
    // the canvas is read, because the card is not a loader on the user's canvas.
    markCapturing();
    intent = {
      ...intent,
      sequenceTaskMode: "ref2va" as const,
      mediaBindings: await captureReferenceCardBindings(cardFile, (request) =>
        deps.inputGeometryClient.observe(request),
      ),
    };
  } else if (
    context !== undefined &&
    (mode === "i2va" || mode === "l2va" || mode === "fl2va")
  ) {
    const roles =
      mode === "i2va"
        ? ["first_frame"]
        : mode === "l2va"
          ? ["last_frame"]
          : ["first_frame", "last_frame"];
    const assets = roles.map((role) => {
      const candidate = context.reference_candidates.find(
        (row) => row.asset_id === `${role}_1` && row.kind === "image",
      );
      if (candidate === undefined)
        throw new SequenceMediaBindingError("sequence_media_unavailable");
      return { asset_id: candidate.asset_id, kind: candidate.kind, role };
    });
    const bindings = await captureOnCanvas((visibleGraph, compiled) =>
      captureQualifiedSequenceMediaBindings(
        visibleGraph,
        compiled,
        context.correlation.execution_node_id,
        assets,
        (request) => deps.inputGeometryClient.observe(request),
      ),
    );
    intent = { ...intent, sequenceTaskMode: mode, mediaBindings: bindings };
  } else if (context !== undefined && mode === "ref2va") {
    // IMPORTANT: the backend answers every Ref2VA parent with a V2 result, so the intent always
    // names the mode. Only a closed visual recipe carries retained bindings. The browser never
    // forms another Ref2VA intent (readiness holds it); the backend refuses it at authorize.
    intent = await withVisualStartMedia(
      intent,
      context,
      deps,
      captureOnCanvas,
      markCapturing,
    );
  }
  // The plan was made with the video, so Start names it again with a fresh receipt. The
  // server refuses a file whose content is not the plan's.
  if (planning.projection?.opening_source !== undefined)
    intent = {
      ...intent,
      openingSource: await captureOnCanvas((visibleGraph, compiled) =>
        captureOpeningVideo(
          visibleGraph,
          compiled,
          planning.openingVideo ?? "",
          (request) => deps.inputVideoIdentityClient!.observe(request),
        ),
      ),
    };
  return intent;
}

/** What the sequence panel says when reading the Start's media failed. */
export function nleStartMediaFailure(
  error: unknown,
):
  | "canvas_not_restored"
  | "sequence_media_changed"
  | "sequence_media_unavailable" {
  if (error instanceof CanvasNotRestoredError) return error.code;
  return (error instanceof SequenceMediaBindingError &&
    error.category !== "sequence_media_unavailable") ||
    (error instanceof OpeningVideoSourceError && error.code === "input_changed")
    ? "sequence_media_changed"
    : "sequence_media_unavailable";
}
