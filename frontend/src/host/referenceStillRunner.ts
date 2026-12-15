// One run of a text-only film's reference still: begin on the planning route, queue the graph,
// wait for the saved picture, and complete. It reaches the host only through the ports given here.
import {
  planningSelectors,
  type PlanningAction,
  type PlanningProjection,
} from "../contracts/productionPlanningCodec";
import type { ComfyPromptHistorySavedImage } from "./comfyPromptHistory";
import {
  buildReferenceStillPrompt,
  referenceStillPromptAdmitted,
  type ReferenceStillAssets,
  type ReferenceStillPrompt,
} from "./referenceStillGraph";

export const REFERENCE_STILL_SAVE_NODE = "save";
// Consecutive unreadable history answers before the run is given up.
const MAX_UNREADABLE_HISTORY = 5;

export type ReferenceStillQueueResult =
  | Readonly<{ status: "accepted"; promptId: string }>
  | Readonly<{ status: "rejected" }>
  // The host may or may not hold the prompt.
  | Readonly<{ status: "unknown" }>;

export type ReferenceStillPorts = Readonly<{
  act(
    action: PlanningAction,
    payload: Record<string, unknown>,
  ): Promise<PlanningProjection>;
  queue(prompt: ReferenceStillPrompt): Promise<ReferenceStillQueueResult>;
  readOutput(
    promptId: string,
    signal: AbortSignal,
  ): Promise<ComfyPromptHistorySavedImage>;
  // The pause between two history reads; it returns early when the signal aborts.
  wait(signal: AbortSignal): Promise<void>;
}>;

export type ReferenceStillFailure =
  | "queue_rejected"
  | "submission_unknown"
  | "generation_failed"
  | "output_missing"
  | "history_unavailable"
  // The graph built for this run and these files is not the one the still is admitted as.
  | "prompt_refused";

export type ReferenceStillOutcome =
  | Readonly<{ status: "ready"; projection: PlanningProjection }>
  | Readonly<{ status: "failed"; reason: ReferenceStillFailure }>
  | Readonly<{ status: "cancelled" }>;

type Saved = Readonly<{ filename: string; subfolder: string }>;

async function savedPicture(
  promptId: string,
  ports: ReferenceStillPorts,
  signal: AbortSignal,
): Promise<Saved | ReferenceStillFailure | "cancelled"> {
  let unreadable = 0;
  // No deadline: other work may be queued ahead, and a model can take minutes to load.
  while (!signal.aborted) {
    try {
      const observed = await ports.readOutput(promptId, signal);
      unreadable = 0;
      if (observed.disposition === "succeeded")
        return observed.image ?? "output_missing";
      if (observed.disposition !== "not_yet_observed")
        return "generation_failed";
    } catch {
      unreadable += 1;
      if (unreadable >= MAX_UNREADABLE_HISTORY) return "history_unavailable";
    }
    await ports.wait(signal);
  }
  return "cancelled";
}

/**
 * Make the still of `planned`'s pending card. A refusal of `begin` or `complete` is thrown as the
 * planning route's own error.
 */
export async function runReferenceStill(
  planned: PlanningProjection,
  assets: ReferenceStillAssets,
  ports: ReferenceStillPorts,
  signal: AbortSignal,
): Promise<ReferenceStillOutcome> {
  if (signal.aborted) return { status: "cancelled" };
  const proposalId = planned.proposal?.proposal_id;
  const begun = await ports.act("begin_reference_still", {
    ...planningSelectors(planned),
    proposal_id: proposalId,
  });
  const run = begun.proposal?.still_run;
  if (run === undefined) throw new Error("the still run was not opened");
  const selectors = {
    ...planningSelectors(begun),
    proposal_id: proposalId,
    operation_id: run.operation_id,
  };
  // IMPORTANT: every ending without a picture abandons the run. The host may still finish the
  // prompt later, and an open run would let that picture be adopted behind the user's back.
  // The host's own work is left alone: an accepted prompt is not interrupted from here.
  const abandon = async () => {
    try {
      await ports.act("cancel_reference_still", selectors);
    } catch {
      // The run also dies with its planning entry; the ending below is what the user needs.
    }
  };
  const failed = async (
    reason: ReferenceStillFailure,
  ): Promise<ReferenceStillOutcome> => {
    await abandon();
    return { status: "failed", reason };
  };
  // CRITICAL: the graph is admitted before it is queued, and a refused one is never sent. The run
  // is already open, so a refusal ends it like every other ending without a picture.
  let prompt: ReferenceStillPrompt;
  try {
    prompt = buildReferenceStillPrompt(run, assets);
  } catch {
    return failed("prompt_refused");
  }
  if (!referenceStillPromptAdmitted(prompt, run, assets))
    return failed("prompt_refused");
  const queued = await ports.queue(prompt);
  if (queued.status === "rejected") return failed("queue_rejected");
  if (queued.status === "unknown") return failed("submission_unknown");
  const saved = await savedPicture(queued.promptId, ports, signal);
  if (saved === "cancelled") {
    await abandon();
    return { status: "cancelled" };
  }
  if (typeof saved === "string") return failed(saved);
  const completed = await ports.act("complete_reference_still", {
    ...selectors,
    filename: saved.filename,
    subfolder: saved.subfolder,
  });
  return { status: "ready", projection: completed };
}
