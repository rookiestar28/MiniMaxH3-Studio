// One run of a generated transition after `begin` has opened it: queue the try, wait for its saved
// video, report it with `complete`, and make the second try when the server asks for one. It reaches
// the host and the route only through the ports given here.
import type { ClipTransitionRetained } from "../contracts/clipTransitionCodec";
import type {
  ClipTransitionEnding,
  ClipTransitionNotPlaced,
  ClipTransitionPhase,
} from "../state/clipTransitionState";
import type { ComfyPromptHistoryDisposition } from "./comfyPromptHistory";

// How long a try lives, on the server and here: the hour a queued generation has, and 300 seconds.
export const CLIP_TRANSITION_TRY_LIFE_MS = 3_900_000;
// Consecutive unreadable answers, of the history or of the queue, before a try is given up.
const MAX_UNREADABLE = 5;
// Consecutive looks that find the prompt in neither the history nor the queue.
const MAX_ABSENT = 2;
// The editor is busy with a command of its own; nothing was decided.
const BUSY_REFUSAL = "workspace_busy";
// The server would not take the reported video.
const OUTPUT_REFUSAL = "transition_output_refused";

export type SavedVideo = Readonly<{ filename: string; subfolder: string }>;

/** The part of `begin`'s closed `run` the runner itself reads. */
export type ClipTransitionRunHead = Readonly<{
  operationId: string;
  attempt: 1 | 2;
}>;

export type ClipTransitionAnswer<Run> =
  | Readonly<{
      status: "placed";
      connects: boolean;
      retained: ClipTransitionRetained;
    }>
  | Readonly<{ status: "again"; run: Run }>
  | Readonly<{
      status: "not_placed";
      reason: ClipTransitionNotPlaced;
      retained: ClipTransitionRetained;
    }>
  // The first try ended without a video: the operation ends with nothing placed.
  | Readonly<{ status: "nothing" }>;

export type ClipTransitionCompletion<Run> =
  | Readonly<{ ok: true; answer: ClipTransitionAnswer<Run> }>
  // A refusal of the route. A lost answer is not one: the port throws and is asked again.
  | Readonly<{ ok: false; refusal: string }>;

export type ClipTransitionPorts<Run, Prompt> = Readonly<{
  // Builds and admits the graph of this try with the files as they are now.
  prepare(
    run: Run,
  ): Promise<
    | Readonly<{ ok: true; prompt: Prompt }>
    | Readonly<{ ok: false; reason: "files_changed" | "prompt_refused" }>
  >;
  queue(
    prompt: Prompt,
  ): Promise<
    | Readonly<{ status: "accepted"; promptId: string }>
    | Readonly<{ status: "rejected" }>
    | Readonly<{ status: "unknown" }>
  >;
  readOutput(
    promptId: string,
    signal: AbortSignal,
  ): Promise<
    Readonly<{
      disposition: ComfyPromptHistoryDisposition;
      video: SavedVideo | null;
    }>
  >;
  // Whether ComfyUI's queue holds the prompt, pending or running.
  inQueue(promptId: string, signal: AbortSignal): Promise<boolean>;
  complete(
    run: Run,
    output: SavedVideo | null,
  ): Promise<ClipTransitionCompletion<Run>>;
  cancel(run: Run): Promise<void>;
  // The pause between two looks; it returns early when the signal aborts.
  wait(signal: AbortSignal): Promise<void>;
  now(): number;
}>;

export type ClipTransitionControl = Readonly<{
  // The user's Cancel. It counts only until the first prompt is offered to the queue.
  cancel: AbortSignal;
  // The page is going away: stop looking and report nothing.
  dispose: AbortSignal;
}>;

/** A finished try that waits for room in the list of videos. */
export type ClipTransitionHeld<Run> = Readonly<{
  run: Run;
  output: SavedVideo | null;
}>;

export type ClipTransitionResult<Run> = Readonly<{
  phase: ClipTransitionPhase;
  held: ClipTransitionHeld<Run> | null;
}>;

type Made = SavedVideo | ClipTransitionEnding | "disposed";

async function generate<Run extends ClipTransitionRunHead, Prompt>(
  run: Run,
  ports: ClipTransitionPorts<Run, Prompt>,
  control: ClipTransitionControl,
  report: (phase: ClipTransitionPhase) => void,
  deadline: number,
): Promise<Made> {
  const prepared = await ports.prepare(run);
  if (control.dispose.aborted) return "disposed";
  if (!prepared.ok) return prepared.reason;
  if (run.attempt === 1 && control.cancel.aborted) return "cancelled";
  // IMPORTANT: the phase changes before the queue is asked. Cancel is offered while preparing only,
  // so a press cannot land while ComfyUI is already taking the prompt and be silently lost.
  report({ kind: "running", attempt: run.attempt });
  const queued = await ports.queue(prepared.prompt);
  if (queued.status === "rejected") return "queue_rejected";
  if (queued.status === "unknown") return "submission_unknown";
  let unreadable = 0;
  let absent = 0;
  while (!control.dispose.aborted) {
    // No shorter deadline: other work may be queued ahead, and a model can take minutes to load.
    if (ports.now() >= deadline) return "life_over";
    try {
      const seen = await ports.readOutput(queued.promptId, control.dispose);
      if (seen.disposition === "succeeded")
        return seen.video ?? "output_missing";
      if (seen.disposition !== "not_yet_observed") return "generation_failed";
      // IMPORTANT: the history never lists a prompt that was deleted from the queue, so only the
      // queue can say it is gone. Twice in a row, because a prompt moves from the queue to the
      // history between two looks.
      if (await ports.inQueue(queued.promptId, control.dispose)) absent = 0;
      else {
        absent += 1;
        if (absent >= MAX_ABSENT) return "generation_failed";
      }
      unreadable = 0;
    } catch {
      unreadable += 1;
      if (unreadable >= MAX_UNREADABLE) return "history_unavailable";
    }
    await ports.wait(control.dispose);
  }
  return "disposed";
}

async function completeUntilAnswered<Run, Prompt>(
  held: ClipTransitionHeld<Run>,
  ports: ClipTransitionPorts<Run, Prompt>,
  control: ClipTransitionControl,
  deadline: number,
): Promise<ClipTransitionCompletion<Run> | "disposed"> {
  while (!control.dispose.aborted) {
    try {
      const completion = await ports.complete(held.run, held.output);
      // IMPORTANT: busy means an import or an initialize of this editor is in flight. The server
      // kept nothing, so it is asked again; ending here would drop a finished generation.
      if (completion.ok || completion.refusal !== BUSY_REFUSAL)
        return completion;
    } catch {
      // A lost answer costs nothing to ask again: the server answers the same request alike.
    }
    if (ports.now() >= deadline)
      return { ok: false, refusal: "transition_over" };
    await ports.wait(control.dispose);
  }
  return "disposed";
}

const IDLE: ClipTransitionPhase = Object.freeze({ kind: "idle" });

function ended<Run>(
  reason: ClipTransitionEnding,
  refusal: string | null = null,
): ClipTransitionResult<Run> {
  return { phase: { kind: "ended", reason, refusal }, held: null };
}

/** The end a refusal stands for, or the second try the server asks for. */
function settle<Run>(
  completion: ClipTransitionCompletion<Run>,
  held: ClipTransitionHeld<Run>,
  withoutVideo: ClipTransitionEnding,
): ClipTransitionResult<Run> | Readonly<{ again: Run }> {
  if (!completion.ok) {
    const { refusal } = completion;
    // The list has no room: the operation stays open and the user can place the video later.
    if (refusal === "transition_source_limit")
      return { phase: { kind: "no_room" }, held };
    if (refusal === "transition_superseded")
      return ended("superseded", refusal);
    if (refusal === "transition_over") return ended("life_over", refusal);
    return ended("refused", refusal);
  }
  const { answer } = completion;
  if (answer.status === "again") return { again: answer.run };
  if (answer.status === "placed")
    return {
      phase: {
        kind: "placed",
        connects: answer.connects,
        retained: answer.retained,
      },
      held: null,
    };
  if (answer.status === "not_placed")
    return {
      phase: {
        kind: "not_placed",
        reason: answer.reason,
        retained: answer.retained,
      },
      held: null,
    };
  return ended(withoutVideo);
}

/** Report one try and say what its answer means. */
async function reportTry<Run, Prompt>(
  held: ClipTransitionHeld<Run>,
  ports: ClipTransitionPorts<Run, Prompt>,
  control: ClipTransitionControl,
  deadline: number,
  withoutVideo: ClipTransitionEnding,
): Promise<ClipTransitionResult<Run> | Readonly<{ again: Run }> | "disposed"> {
  const completion = await completeUntilAnswered(
    held,
    ports,
    control,
    deadline,
  );
  if (completion === "disposed") return completion;
  if (
    completion.ok ||
    completion.refusal !== OUTPUT_REFUSAL ||
    held.output === null
  )
    return settle(completion, held, withoutVideo);
  // IMPORTANT: a refused video is no video, so the try is reported once more without one. Ending
  // here instead loses the first video when the second is refused, and keeps the operation open.
  const without = { run: held.run, output: null };
  const second = await completeUntilAnswered(without, ports, control, deadline);
  if (second === "disposed") return second;
  // Nothing is placed: the user is told what was refused, not that the job saved no video.
  if (second.ok && second.answer.status === "nothing")
    return ended("refused", OUTPUT_REFUSAL);
  return settle(second, without, withoutVideo);
}

export async function runClipTransition<
  Run extends ClipTransitionRunHead,
  Prompt,
>(
  first: Run,
  ports: ClipTransitionPorts<Run, Prompt>,
  control: ClipTransitionControl,
  report: (phase: ClipTransitionPhase) => void,
): Promise<ClipTransitionResult<Run>> {
  let run = first;
  for (;;) {
    const deadline = ports.now() + CLIP_TRANSITION_TRY_LIFE_MS;
    const made = await generate(run, ports, control, report, deadline);
    if (made === "disposed") return { phase: IDLE, held: null };
    if (made === "cancelled") {
      try {
        await ports.cancel(run);
      } catch {
        // The operation also ends with its life; the ending is what the user needs.
      }
      return ended("cancelled");
    }
    // IMPORTANT: every ending of a try is reported, with no output when there is no video. It is
    // how a failed second try still places the first one.
    const held = {
      run,
      output: typeof made === "string" ? null : made,
    };
    report({ kind: "placing", attempt: run.attempt });
    const next = await reportTry(
      held,
      ports,
      control,
      deadline,
      typeof made === "string" ? made : "output_missing",
    );
    if (next === "disposed") return { phase: IDLE, held: null };
    if (!("again" in next)) return next;
    run = next.again;
    report({ kind: "running", attempt: run.attempt });
  }
}

/** **Place it**: ask again for a finished try that found no room. */
export async function placeClipTransition<
  Run extends ClipTransitionRunHead,
  Prompt,
>(
  held: ClipTransitionHeld<Run>,
  ports: ClipTransitionPorts<Run, Prompt>,
  control: ClipTransitionControl,
  report: (phase: ClipTransitionPhase) => void,
): Promise<ClipTransitionResult<Run>> {
  report({ kind: "placing", attempt: held.run.attempt });
  const next = await reportTry(
    held,
    ports,
    control,
    ports.now() + CLIP_TRANSITION_TRY_LIFE_MS,
    "output_missing",
  );
  if (next === "disposed") return { phase: IDLE, held: null };
  // A server that asks for another try after a video found no room is not one this page knows.
  return "again" in next ? ended("refused") : next;
}
