// The final rows of a sequence that is over.
//
// The slot rows on screen come only from a projection the server returned, and the chip comes
// from the runner. A run can end while the view is gone, or between two polls, and a run that
// succeeds clears its recovery pointer, so no later poll reads the rows again. This keeps the read
// authority the run had, in memory only, and reads the rows once more when the run is over.

import type { ManagedSequenceProjection } from "../host/managedSequenceClient";
import {
  projectionRowsAreFinal,
  sequenceHasEnded,
  withLastReadFailed,
  type NleSequenceState,
  type NleWorkspaceState,
} from "../state/nleWorkspaceState";
import type { ShellRuntime } from "./shellSession";

/**
 * How long the pane reads on after a sequence's parent is over, while a segment it started may
 * still report its end. The segment can run for minutes on a slow host; a lost late event must
 * never keep a page reading without end.
 */
export const NLE_ENDED_SEQUENCE_READ_BOUND_MS = 10 * 60_000;

export type NleSequenceFinalRowsHooks = Readonly<{
  state(): NleWorkspaceState;
  patch(next: Partial<NleWorkspaceState>): void;
  /** Adopts a 200 projection read as the pane's rows, ETag and UI. */
  adoptProjection(
    read: Readonly<{ etag: string; projection: ManagedSequenceProjection }>,
  ): void;
  /** Starts the pane's read of the sequence and ends the one in flight: one read at a time. */
  beginRead(): AbortController;
  /** Whether `read` is still the pane's read; a later read or a stop of polling ends it. */
  isCurrent(read: AbortController): boolean;
  endRead(read: AbortController): void;
}>;

export function createNleSequenceFinalRows(
  ctx: ShellRuntime,
  hooks: NleSequenceFinalRowsHooks,
) {
  const { deps, actions } = ctx;
  // One parent's read authority. In memory only, never persisted; dropped once its final rows
  // are adopted and at the next Start.
  let held:
    | Readonly<{ parentSequenceId: string; readAuthorityFingerprint: string }>
    | undefined;
  // When the pane first saw its sequence over with rows that are not final: the start of the bound.
  let endedSince: number | undefined;

  /** The reattach pointer, with a copy of its read authority kept after the runner clears it. */
  function readPointer() {
    const pointer = deps.managedSequenceReattachStore.read();
    if (pointer !== undefined)
      held = {
        parentSequenceId: pointer.parentSequenceId,
        readAuthorityFingerprint: pointer.readAuthorityFingerprint,
      };
    return pointer;
  }

  /**
   * Records whether the pane's last read of the sequence failed. It says only that the rows may be
   * older than the server's: it states no outcome, and it is the one sign of that for a failed
   * run, which polls no more. A lost read is recorded only for a failed run: under any other state
   * the poll that follows reads again, and the state object must stay the same one (a test pins
   * that a failed read changes nothing for a detached run).
   */
  function noteRead(failed: boolean): void {
    const previous = hooks.state().sequence;
    if (failed && previous.ui !== "failed") return;
    const next = withLastReadFailed(previous, failed);
    if (next !== previous) hooks.patch({ sequence: next });
  }

  /** Drops the held authority: a new Start begins another run, and nothing here outlives its parent. */
  function release(): void {
    held = undefined;
    endedSince = undefined;
  }

  /**
   * Whether the pane has nothing more to read: its sequence is over and the rows are the last, or
   * the bound on reading a finished parent has passed. In the second case the rows are not final,
   * and the panel marks them as not current.
   *
   * IMPORTANT: an ended `ui` alone never ends the reading. A cancelled parent keeps a segment that
   * is still running, and only a later read shows its end (`projectionRowsAreFinal`).
   */
  function readsAreOver(sequence: NleSequenceState): boolean {
    if (!sequenceHasEnded(sequence.ui)) {
      endedSince = undefined;
      return false;
    }
    if (
      sequence.projection === null ||
      projectionRowsAreFinal(sequence.projection)
    )
      return true;
    if (endedSince === undefined) endedSince = Date.now();
    return Date.now() - endedSince >= NLE_ENDED_SEQUENCE_READ_BOUND_MS;
  }

  /**
   * One read of the rows a finished or cancelled run ended with, made with the read authority the
   * run held and without an ETag, so the answer is the whole projection.
   *
   * IMPORTANT: a terminal `ui` must bring a real projection with it. Never fill the rows' slot
   * states in from `ui` or from the runner's snapshot, and never adopt a projection whose rows are
   * not final over a run that is over: the server reported no such outcome. Where no final
   * projection can be had, the rows stay as last read and the panel marks them as not current
   * (`sequenceRowsAreCurrent`). A later open or refresh asks again, because the authority is kept
   * until final rows are adopted.
   */
  async function readEnded(): Promise<void> {
    const snapshot = actions.managedSerialSequenceSnapshot();
    const parentId = snapshot.parentSequenceId;
    if (
      held === undefined ||
      held.parentSequenceId !== parentId ||
      (snapshot.parentState !== "succeeded" &&
        snapshot.parentState !== "cancelled")
    )
      return;
    const shown = hooks.state().sequence.projection;
    if (shown?.parentSequenceId === parentId && projectionRowsAreFinal(shown)) {
      held = undefined;
      return;
    }
    const read = hooks.beginRead();
    try {
      const answer = await deps.managedSequenceClient.read(
        held.parentSequenceId,
        held.readAuthorityFingerprint,
        undefined,
        read.signal,
      );
      if (
        hooks.isCurrent(read) &&
        answer.status === 200 &&
        answer.projection !== null &&
        projectionRowsAreFinal(answer.projection)
      ) {
        hooks.adoptProjection({
          etag: answer.etag,
          projection: answer.projection,
        });
        held = undefined;
      }
    } catch {
      // The rows stay as last read.
    } finally {
      hooks.endRead(read);
    }
  }

  return Object.freeze({
    readPointer,
    readEnded,
    readsAreOver,
    noteRead,
    release,
  });
}
