// The assembly follow: while the server runs the assembly of a sequence, the page reads Production
// again at a bounded interval, so the panel shows the progress and the result without a manual
// Refresh. The scheduler holds only an opaque identity of what it follows, never media.

export const ASSEMBLY_FOLLOW_BASE_MS = 3_000;
export const ASSEMBLY_FOLLOW_MAX_MS = 10_000;
export const ASSEMBLY_FOLLOW_CAP_MS = 30 * 60_000;

/**
 * What one read did. `installed` replaced the visible projection, `unchanged` found the server in
 * the state the page already shows, `yielded` left the read to the user (an intent, a preview, a
 * film check) or to a stop, and `failed` could not read.
 */
export type AssemblyFollowOutcome =
  "installed" | "unchanged" | "yielded" | "failed";

/**
 * Follow one target at a time.
 *
 * CRITICAL: the follow is not a user intent and must never be routed through the intent runner on
 * each tick. That runner returns early while an intent is pending, so a read in flight would drop
 * the user's own click; it closes an open preview; and it takes the one abort slot of the owner.
 * `read` therefore does its own request, and installs its answer only when nothing of the user's
 * has happened meanwhile. A tick that finds the user busy yields, and the next one tries again at
 * the base interval.
 */
export function createNleAssemblyFollow(
  input: Readonly<{
    /** An identity while an assembly is in flight on a visible, selected page; otherwise null. */
    currentTarget: () => string | null;
    read: (signal: AbortSignal) => Promise<AssemblyFollowOutcome>;
    now?: () => number;
  }>,
) {
  const now = input.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: AbortController | undefined;
  // The epoch whose read is in flight. A read of an ended episode may still be settling; it never
  // blocks the next episode, and its answer is dropped.
  let inFlightEpoch = -1;
  let epoch = 0;
  let target: string | null = null;
  let episodeStart = 0;
  let delay = ASSEMBLY_FOLLOW_BASE_MS;
  // Set at the cap: the episode reads no more until the target goes away and comes back. The
  // Refresh control stays the way to read.
  let halted = false;

  function reset(): void {
    epoch += 1;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    reading?.abort();
    reading = undefined;
    target = null;
    delay = ASSEMBLY_FOLLOW_BASE_MS;
    halted = false;
  }

  function stop(): void {
    reset();
  }

  function capReached(): boolean {
    return now() - episodeStart >= ASSEMBLY_FOLLOW_CAP_MS;
  }

  async function tick(expectedEpoch: number, expectedTarget: string) {
    timer = undefined;
    if (epoch !== expectedEpoch || inFlightEpoch === epoch) return;
    if (input.currentTarget() !== expectedTarget) {
      sync();
      return;
    }
    if (capReached()) {
      halted = true;
      return;
    }
    inFlightEpoch = expectedEpoch;
    const controller = new AbortController();
    reading = controller;
    let outcome: AssemblyFollowOutcome = "failed";
    try {
      outcome = await input.read(controller.signal);
    } catch {
      // A failed read is not proof of anything; the next tick or the Refresh control reads again.
    } finally {
      if (inFlightEpoch === expectedEpoch) inFlightEpoch = -1;
      if (reading === controller) reading = undefined;
    }
    // A stop, or a change of the followed workspace, ended this episode while the read was in
    // flight. Its answer decides nothing, and it must not start the follow again: whoever ended the
    // episode has already scheduled the next one if there is one.
    if (epoch !== expectedEpoch) return;
    if (outcome === "installed") delay = ASSEMBLY_FOLLOW_BASE_MS;
    else if (outcome === "unchanged")
      delay = Math.min(ASSEMBLY_FOLLOW_MAX_MS, Math.round(delay * 1.5));
    else if (outcome === "yielded") delay = ASSEMBLY_FOLLOW_BASE_MS;
    // IMPORTANT: a failed read never ends the episode. A host that is busy running the assembly
    // may refuse or drop reads for a while, and a stop after a few failures would bring the stale
    // panel back for the rest of the assembly, which is the defect this follow exists to remove.
    // It waits the longest interval and tries again; only the stops listed above end the episode.
    else delay = ASSEMBLY_FOLLOW_MAX_MS;
    sync();
  }

  function sync(): void {
    const next = input.currentTarget();
    if (next === null) {
      stop();
      return;
    }
    if (target !== next) {
      reset();
      target = next;
      episodeStart = now();
    }
    if (halted || inFlightEpoch === epoch || timer !== undefined) return;
    const remaining = ASSEMBLY_FOLLOW_CAP_MS - (now() - episodeStart);
    if (remaining <= 0) {
      halted = true;
      return;
    }
    const capturedEpoch = epoch;
    const capturedTarget = next;
    timer = setTimeout(
      () => void tick(capturedEpoch, capturedTarget),
      Math.min(delay, remaining),
    );
  }

  return { sync, stop };
}
