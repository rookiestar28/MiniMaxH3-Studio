/** Local source observations immediately before one managed preparation. */
import {
  AppModeError,
  throwIfCancelled,
  type AppModeCompiledPrompt,
  type AppModeInputs,
  type AppModeStartOptions,
} from "./appModeContract";
import { buildManagedSourceIdentityRequest } from "./appModeManagedPreparation";
import type { InputGeometryReceipt } from "./inputGeometry";
import {
  observePreparedSequenceMedia,
  observePreparedVisualSequenceMedia,
  type SequenceMediaSourceObservation,
  type VisualSequenceMediaSourceObservation,
} from "./preparedSequenceObservation";
import type { SpliceMediaIds } from "./templateGraphTopology";

type VideoObserver = NonNullable<
  AppModeStartOptions["observeVideoSourceIdentity"]
>;

/** The host's video identity client as a start's video observer; no client means no observer. */
export function videoObserverOf(
  client: { observe: VideoObserver } | undefined,
): VideoObserver | undefined {
  return client && ((request, signal) => client.observe(request, signal));
}

export async function observeManagedAppModeSources(
  inputs: AppModeInputs,
  options: AppModeStartOptions,
  route: "existing" | "replace" | "new",
  original: unknown,
  compiled: AppModeCompiledPrompt,
  ids: SpliceMediaIds | undefined,
  anchorNodeId: number,
  readGraph: () => unknown,
): Promise<
  Readonly<{
    sourceIdentity?: InputGeometryReceipt;
    sequenceSources?:
      SequenceMediaSourceObservation | VisualSequenceMediaSourceObservation;
  }>
> {
  const sequence = options.preparedSequenceMedia,
    observe = options.observeSourceIdentity,
    signal = options.signal;
  if (sequence !== undefined && sequence.sequenceTaskMode === "ref2va") {
    const observeVideo = options.observeVideoSourceIdentity;
    // IMPORTANT: refuse before any receipt when an observer the retained set needs is absent.
    // Receipts are one-shot, so a half-observed child would burn the images it did observe.
    if (
      ids === undefined ||
      (sequence.bindings.entries.some((row) => row.kind === "image") &&
        observe === undefined) ||
      (sequence.bindings.entries.some((row) => row.kind === "video") &&
        observeVideo === undefined)
    )
      throw new AppModeError(
        "sequence_media_changed",
        "reselect the declared reference media and retry the sequence",
      );
    const sequenceSources = await observePreparedVisualSequenceMedia(
      readGraph(),
      compiled,
      ids,
      inputs,
      sequence,
      {
        image: (request) => observe!(request, signal),
        video: (request) => observeVideo!(request, signal),
      },
      { anchorNodeId, readGraph },
    );
    throwIfCancelled(signal);
    return { sequenceSources };
  }
  if (sequence !== undefined) {
    if (
      ids === undefined ||
      (sequence.bindings !== null && observe === undefined)
    )
      throw new AppModeError(
        "sequence_media_changed",
        "reselect the declared source and retry the sequence",
      );
    const sequenceSources = await observePreparedSequenceMedia(
      readGraph(),
      compiled,
      ids,
      inputs,
      sequence,
      (request) => observe!(request, signal),
      { anchorNodeId, readGraph },
      options.preparedContinuation?.join_policy === "continuation_v1",
    );
    throwIfCancelled(signal);
    return { sequenceSources };
  }
  if (inputs.task_mode !== "i2va" || route === "existing") return {};
  try {
    if (observe === undefined || inputs.first_frame_source === undefined)
      throw new AppModeError(
        "incompatible_seam",
        "source identity observation is unavailable; keep the canvas and use native nodes",
      );
    const sourceIdentity = await observe(
      buildManagedSourceIdentityRequest(original, inputs.first_frame_source),
      signal,
    );
    throwIfCancelled(signal);
    return { sourceIdentity };
  } catch (error) {
    if (signal?.aborted)
      throw new AppModeError(
        "cancelled",
        "App Mode was cancelled before source identity was accepted",
      );
    if (error instanceof AppModeError) throw error;
    throw new AppModeError(
      "incompatible_seam",
      "source identity could not be observed safely; reselect the image or use native nodes",
    );
  }
}
