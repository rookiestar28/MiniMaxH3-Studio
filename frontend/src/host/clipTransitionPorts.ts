// The runner's ports against the real route, ComfyUI's queue and its history.
import type {
  ClipTransitionRun,
  ClipTransitionWireAnswer,
} from "../contracts/clipTransitionCodec";
import type { ClipTransitionAssetSelection } from "./clipTransitionAssets";
import type { ClipTransitionSend } from "./clipTransitionClient";
import {
  buildClipTransitionPrompt,
  CLIP_TRANSITION_SAVE_NODE,
  clipTransitionPromptAdmitted,
  type ClipTransitionPrompt,
} from "./clipTransitionGraph";
import type {
  ClipTransitionCompletion,
  ClipTransitionPorts,
} from "./clipTransitionRunner";
import type { ComfyPromptHistorySavedVideos } from "./comfyPromptHistory";

export type ClipTransitionPortDeps = Readonly<{
  editorHandle: string;
  send: ClipTransitionSend;
  // The files as the host lists them now, and the print of the files `begin` was asked with.
  selectAssets(fastGeneration: boolean): Promise<ClipTransitionAssetSelection>;
  boundFingerprint: string;
  queue: ClipTransitionPorts<ClipTransitionRun, ClipTransitionPrompt>["queue"];
  readSavedVideos(
    promptId: string,
    signal: AbortSignal,
  ): Promise<ComfyPromptHistorySavedVideos>;
  inQueue(promptId: string, signal: AbortSignal): Promise<boolean>;
  wait(signal: AbortSignal): Promise<void>;
  now(): number;
}>;

const UNKNOWN = { ok: false, refusal: "internal_invariant" } as const;

/** What an answer to `complete` means; an answer about another operation or try means nothing. */
function completionOf(
  answer: ClipTransitionWireAnswer,
  run: ClipTransitionRun,
): ClipTransitionCompletion<ClipTransitionRun> {
  switch (answer.outcome) {
    case "refused":
      return { ok: false, refusal: answer.code };
    case "run":
      return answer.run.operationId === run.operationId &&
        answer.run.attempt === 2
        ? { ok: true, answer: { status: "again", run: answer.run } }
        : UNKNOWN;
    case "placed":
    case "not_placed":
    case "ended":
      if (answer.operationId !== run.operationId) return UNKNOWN;
      if (answer.outcome === "placed")
        return {
          ok: true,
          answer: {
            status: "placed",
            connects: answer.connects,
            retained: answer.retained,
          },
        };
      return {
        ok: true,
        answer:
          answer.outcome === "not_placed"
            ? {
                status: "not_placed",
                reason: answer.reason,
                retained: answer.retained,
              }
            : { status: "nothing" },
      };
    default:
      return UNKNOWN;
  }
}

export function createClipTransitionPorts(
  deps: ClipTransitionPortDeps,
): ClipTransitionPorts<ClipTransitionRun, ClipTransitionPrompt> {
  return Object.freeze({
    async prepare(run: ClipTransitionRun) {
      const selection = await deps.selectAssets(run.fastGeneration);
      // IMPORTANT: probed again right before queueing. A file changed since `begin` ends the run;
      // queueing it would generate with a model the user did not see when starting.
      if (
        "missing" in selection ||
        selection.bindingFingerprint !== deps.boundFingerprint
      )
        return { ok: false, reason: "files_changed" } as const;
      try {
        const prompt = buildClipTransitionPrompt(run, selection.assets);
        if (clipTransitionPromptAdmitted(prompt, run, selection.assets))
          return { ok: true, prompt } as const;
      } catch {
        // Fall through: a graph that cannot be built is not queued.
      }
      return { ok: false, reason: "prompt_refused" } as const;
    },
    queue: deps.queue,
    async readOutput(promptId: string, signal: AbortSignal) {
      const read = await deps.readSavedVideos(promptId, signal);
      const saved = read.artifacts.find(
        (artifact) => artifact.outputNodeId === CLIP_TRANSITION_SAVE_NODE,
      );
      return {
        disposition: read.disposition,
        video:
          saved === undefined
            ? null
            : {
                filename: saved.locator.filename,
                subfolder: saved.locator.subfolder,
              },
      };
    },
    inQueue: deps.inQueue,
    async complete(run: ClipTransitionRun, output) {
      return completionOf(
        await deps.send(deps.editorHandle, {
          action: "complete",
          operationId: run.operationId,
          attempt: run.attempt,
          output,
        }),
        run,
      );
    },
    async cancel(run: ClipTransitionRun) {
      await deps.send(deps.editorHandle, {
        action: "cancel",
        operationId: run.operationId,
      });
    },
    wait: deps.wait,
    now: deps.now,
  });
}
