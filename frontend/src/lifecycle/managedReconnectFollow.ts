// Managed run follow-up after a host reconnect. A prompt that finished while the socket was
// down never replays its terminal, so once the reconnect read settles this module asks the host for the
// prompt's own finished record, a bounded number of times, and hands it to the ordinary terminal path.
// It submits and closes nothing itself.

import {
  ComfyPromptHistoryError,
  type ComfyPromptHistoryDisposition,
} from "../host/comfyPromptHistory";
import type { ExecutionTerminalEvent } from "../host/sidebarHost";
import type { ActiveManagedRun, ShellRuntime } from "./shellSession";

/** Delays before each history read: 12 reads over 180.5 s. The first serves the prompt that finished
 * in the gap; a prompt still running delivers its own events, and the tail covers a lagging store. */
const FOLLOW_DELAYS_MS = [
  0, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000, 30_000,
  30_000,
] as const;

const TERMINAL_KIND = Object.freeze({
  succeeded: "success",
  failed: "error",
  interrupted: "interrupted",
} as const satisfies Record<
  Exclude<ComfyPromptHistoryDisposition, "not_yet_observed">,
  ExecutionTerminalEvent["kind"]
>);

/** An unreachable host or a 5xx may recover within the schedule; every other refusal is final. */
function retryable(error: unknown): boolean {
  return (
    error instanceof ComfyPromptHistoryError &&
    (error.code === "history_unavailable" ||
      (error.code === "history_route_rejected" && error.status >= 500))
  );
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export function createManagedReconnectFollow(ctx: ShellRuntime) {
  const { session, deps, actions } = ctx;
  let series: Readonly<{ abort: AbortController }> | undefined;
  // No read or delivery while the host is interrupted; a function, so each call reads afresh.
  const interrupted = (): boolean =>
    session.state.status === "host_unavailable";

  /**
   * The one place a host terminal is dispatched, for the socket handler and for this follow.
   *
   * CRITICAL: keep both entries on this function and in this order (serial runner, then the managed
   * claim, then the App Mode execution). A second copy would let a recovered terminal and a socket
   * terminal drift apart. Never close the managed run from the follow: the claim already runs the
   * close, the artifact wait and the verified close.
   */
  function deliverExecutionTerminal(event: ExecutionTerminalEvent): void {
    actions.observeManagedSerialTerminal(event);
    if (actions.consumeManagedTerminal(event)) return;
    actions.observeAppModeExecutionTerminal(event);
  }

  function stopManagedReconnectFollow(): void {
    const current = series;
    series = undefined;
    current?.abort.abort();
  }

  // IMPORTANT: read again before every read and before the delivery, never cached across an await:
  // a stop, a newer series, a run that ended or a terminal already on its way ends the series, and
  // a late delivery would close a run twice.
  function following(
    managed: ActiveManagedRun,
    promptId: string,
    signal: AbortSignal,
  ): boolean {
    return (
      !signal.aborted &&
      session.activeManagedRun === managed &&
      !managed.completed &&
      actions.isCurrentAppModeRun(managed.run) &&
      !managed.pendingTerminals.has(promptId)
    );
  }

  async function follow(
    managed: ActiveManagedRun,
    promptId: string,
    signal: AbortSignal,
  ): Promise<void> {
    for (const delay of FOLLOW_DELAYS_MS) {
      await pause(delay, signal);
      if (!following(managed, promptId, signal)) return;
      if (interrupted()) continue;
      let disposition: ComfyPromptHistoryDisposition;
      try {
        disposition = (
          await deps.comfyPromptHistoryClient.read(promptId, signal)
        ).disposition;
      } catch (error) {
        if (signal.aborted || !retryable(error)) return;
        continue;
      }
      if (!following(managed, promptId, signal)) return;
      if (interrupted()) continue; // dropped during the read
      // CRITICAL: absence is not evidence. A queued or running prompt has no history row either, so
      // only a finished row for this exact id may act. Never end the run after N empty reads: that
      // guess would abandon a generation the host is still executing.
      if (disposition === "not_yet_observed") continue;
      deliverExecutionTerminal({ promptId, kind: TERMINAL_KIND[disposition] });
      return;
    }
  }

  function followManagedRunAfterReconnect(): void {
    stopManagedReconnectFollow(); // a newer reconnect replaces the series in flight
    const managed = session.activeManagedRun;
    const promptId = managed?.modelPromptId;
    if (
      managed === undefined ||
      promptId === undefined ||
      managed.completed ||
      !actions.isCurrentAppModeRun(managed.run)
    )
      return;
    const current = Object.freeze({ abort: new AbortController() });
    series = current;
    void follow(managed, promptId, current.abort.signal)
      .catch(() => undefined)
      .finally(() => {
        if (series === current) series = undefined;
      });
  }

  return {
    deliverExecutionTerminal,
    followManagedRunAfterReconnect,
    stopManagedReconnectFollow,
  };
}
