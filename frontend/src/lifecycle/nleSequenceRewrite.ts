// The writes a longer video makes into the tab after Generate (Resume and Retry), and the one
// question asked before a longer video replaces the workflow that is there.

import { serializeGraph } from "../host/hostSeams";
import type {
  NleSequenceState,
  NleWorkspaceState,
} from "../state/nleWorkspaceState";
import type { ShellRuntime } from "./shellSession";

export type NleSequenceRewriteHooks = Readonly<{
  state(): NleWorkspaceState;
  patch(next: Partial<NleWorkspaceState>): void;
  clearedSequence(sequence: NleSequenceState): NleSequenceState;
  syncSequenceFromRunner(overrides?: Partial<NleSequenceState>): void;
  startSequencePolling(): void;
  /** What the runner's bound tab is now, or `undefined` when it cannot be shown to be it. */
  currentCanvasIdentity():
    | Readonly<{
        activeWorkflowFingerprint: string;
        ownedProjectionFingerprint: string;
      }>
    | undefined;
}>;

export function createNleSequenceRewrite(
  ctx: ShellRuntime,
  hooks: NleSequenceRewriteHooks,
) {
  const { deps, actions } = ctx;
  let pending: ((replace: boolean) => void) | undefined;
  // IMPORTANT: the consent lives in this page only and is never stored. A reload starts without
  // it, so nothing is written over a tab on the strength of an answer given to an earlier page.
  let consented = false;

  /** Whether the tab holds anything a replacement would destroy. With no graph there is none. */
  function tabHasContent(): boolean {
    const serialized = serializeGraph(deps.app);
    // Any other failed read is no proof of an empty tab, so ask.
    if (serialized.status !== "ready")
      return serialized.reason !== "graph_unavailable";
    const graph = serialized.value as {
      nodes?: unknown;
      groups?: unknown;
    } | null;
    const holds = (list: unknown) => Array.isArray(list) && list.length > 0;
    return (
      typeof graph !== "object" ||
      graph === null ||
      holds(graph.nodes) ||
      holds(graph.groups)
    );
  }

  function showQuestion(open: boolean): void {
    const sequence = hooks.state().sequence;
    hooks.patch({
      sequence: Object.freeze({
        ...sequence,
        busy: open,
        replaceQuestion: open,
      }),
    });
  }

  /** `undefined` when there is nothing in the tab to lose; otherwise the user's answer. */
  function ask(): Promise<boolean> | undefined {
    if (pending !== undefined) return Promise.resolve(false);
    if (!tabHasContent()) {
      consented = true;
      return undefined;
    }
    return new Promise<boolean>((resolve) => {
      pending = resolve;
      showQuestion(true);
    });
  }

  /** `Resume remaining segments`: a fresh explicit mutation after current canvas revalidation. */
  async function resume(): Promise<void> {
    const sequence = hooks.state().sequence;
    // A held run never left its backend parent, so it presents no canvas identity.
    const held = sequence.ui === "workflow_not_current";
    if ((!held && sequence.ui !== "resume_ready") || sequence.busy) return;
    const identity = held ? undefined : hooks.currentCanvasIdentity();
    if (!held && identity === undefined) {
      hooks.patch({
        sequence: Object.freeze({
          ...sequence,
          ui: "recovery_unavailable_or_expired",
          failure: "canvas_revalidation_unavailable",
        }),
      });
      return;
    }
    // Asked only once nothing else refuses, because the next step writes a segment into the tab.
    // A yes starts over, so everything above is checked again against the tab as it is then.
    const asked = consented ? undefined : ask();
    if (asked !== undefined) {
      if (await asked) await resume();
      return;
    }
    hooks.patch({ sequence: hooks.clearedSequence(sequence) });
    try {
      await actions.resumeManagedSerialSequence(identity);
    } catch {
      // Safe failure code retained in the session snapshot.
    } finally {
      hooks.syncSequenceFromRunner({ busy: false });
      hooks.startSequencePolling();
    }
  }

  async function retrySegment(segmentId: string): Promise<void> {
    const sequence = hooks.state().sequence;
    if (sequence.busy) return;
    const identity = hooks.currentCanvasIdentity();
    if (identity === undefined) return;
    const asked = consented ? undefined : ask();
    if (asked !== undefined) {
      if (await asked) await retrySegment(segmentId);
      return;
    }
    hooks.patch({ sequence: hooks.clearedSequence(sequence) });
    try {
      await actions.retryManagedSerialSequence({ segmentId, ...identity });
    } catch {
      // Retained in the snapshot.
    } finally {
      hooks.syncSequenceFromRunner({ busy: false });
      hooks.startSequencePolling();
    }
  }

  return Object.freeze({
    /** A new sequence asks again: its segments replace whatever the tab holds now. */
    askForNewSequence(): Promise<boolean> | undefined {
      consented = false;
      return ask();
    },
    /** The user's answer. A call with no question open does nothing. */
    answer(replace: boolean): void {
      const resolve = pending;
      if (resolve === undefined) return;
      pending = undefined;
      consented = replace;
      showQuestion(false);
      resolve(replace);
    },
    resume,
    retrySegment,
  });
}
