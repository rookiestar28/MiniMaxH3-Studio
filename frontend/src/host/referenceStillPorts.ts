// The host-facing ports of one run of the reference still: the queue, and the pause between two
// reads of the prompt's history. Neither reads or writes the user's canvas.
import { contentFreeBootstrapWorkflow } from "./appModeContract";
import {
  invokeQueue,
  probeQueueCallable,
  type QueueCallable,
} from "./queueSeam";
import type { ReferenceStillQueueResult } from "./referenceStillRunner";
import type { ReferenceStillPrompt } from "./referenceStillGraph";

const HISTORY_POLL_MILLISECONDS = 1_000;

/**
 * Queue the still's graph. It is a generation of its own: no workflow of the user's canvas
 * rides with it, and nothing of the canvas is touched before or after.
 *
 * IMPORTANT: only an answer the host gave about the graph itself counts as "rejected". A throw
 * or an unreadable answer may come after the host took the prompt, so it is "unknown" and the
 * run is abandoned without a retry that could make a second picture.
 */
export async function queueReferenceStill(
  api: object,
  prompt: ReferenceStillPrompt,
): Promise<ReferenceStillQueueResult> {
  const probe = probeQueueCallable(api as { queuePrompt?: unknown });
  if (probe.status !== "ready") return { status: "rejected" };
  const callable: QueueCallable = probe.callable;
  // CRITICAL: the workflow is a fresh, well-formed, content-free graph on every call. Queue
  // wrappers of other extensions write into it before the request goes out, and their handlers
  // read its `nodes` on the server: an empty object, or one object shared between calls, brings
  // back the missing-`nodes` handler error. Leaving it out is no way round it: the host's own
  // queue call reads the workflow's id and throws before any request. The user's real graph
  // would put the whole canvas into the picture, which is also the reference card's file.
  const workflow = contentFreeBootstrapWorkflow();
  const invocation = await invokeQueue(
    api,
    callable,
    { output: prompt, workflow },
    { onInvoked: () => undefined, onSubmitted: () => undefined },
  );
  if (invocation.status === "accepted")
    return { status: "accepted", promptId: invocation.receipt.prompt_id };
  return invocation.status === "rejected"
    ? { status: "rejected" }
    : { status: "unknown" };
}

/** Wait `milliseconds`, or less when `signal` aborts; never rejects. */
export function pauseUnlessAborted(
  signal: AbortSignal,
  milliseconds: number = HISTORY_POLL_MILLISECONDS,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
  });
}
