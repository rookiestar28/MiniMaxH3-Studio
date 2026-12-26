// The editor session's side of a generated transition: ask whether a cut can carry one, start the
// run, follow it, and read the editor again once the server has changed it.
import type {
  ClipTransitionRequest,
  ClipTransitionRun,
  ClipTransitionWireAnswer,
} from "../contracts/clipTransitionCodec";
import { clipTransitionDescription } from "../contracts/clipTransitionText";
import {
  selectClipTransitionAssets,
  type ClipTransitionAssetSelection,
} from "../host/clipTransitionAssets";
import {
  createClipTransitionSend,
  type ClipTransitionSend,
} from "../host/clipTransitionClient";
import {
  createClipTransitionPorts,
  type ClipTransitionPortDeps,
} from "../host/clipTransitionPorts";
import {
  CLIP_TRANSITION_TRY_LIFE_MS,
  placeClipTransition,
  runClipTransition,
  type ClipTransitionHeld,
  type ClipTransitionResult,
} from "../host/clipTransitionRunner";
import { promptIsQueued } from "../host/comfyPromptQueue";
import { GENERATION_STEPS_DEFAULT } from "../host/generationSteps";
import {
  probeFetchApi,
  readNodeDefinitionRegistry,
  withHostFetchPolicy,
} from "../host/hostSeams";
import { AUTOMATIC_MODEL_FILES } from "../host/modelFileSettings";
import {
  pauseUnlessAborted,
  queueReferenceStill,
} from "../host/referenceStillPorts";
import {
  initialClipTransitionState,
  type ClipTransitionDraft,
  type ClipTransitionEnding,
  type ClipTransitionMovement,
  type ClipTransitionPhase,
  type ClipTransitionState,
} from "../state/clipTransitionState";
import type { NleWorkspaceState } from "../state/nleWorkspaceState";
import type { ShellRuntime } from "./shellSession";

// The pause between two looks at ComfyUI's history, and between two asks of a busy editor.
const LOOK_MILLISECONDS = 2_000;

/** What the session needs of the host; replaceable as a whole. */
export type ClipTransitionHost = Readonly<{
  send: ClipTransitionSend;
  selectAssets(fastGeneration: boolean): Promise<ClipTransitionAssetSelection>;
  queue: ClipTransitionPortDeps["queue"];
  readSavedVideos: ClipTransitionPortDeps["readSavedVideos"];
  inQueue: ClipTransitionPortDeps["inQueue"];
  wait(signal: AbortSignal): Promise<void>;
  now(): number;
}>;

function hostOf(ctx: ShellRuntime): ClipTransitionHost | undefined {
  const { session, deps } = ctx;
  if (deps.api === undefined) return undefined;
  const probe = probeFetchApi(deps.api);
  if (probe.status !== "ready") return undefined;
  const fetchApi = withHostFetchPolicy(probe.value) as unknown as (
    path: string,
    init: RequestInit,
  ) => Promise<Response>;
  return {
    send: createClipTransitionSend(fetchApi),
    selectAssets: async (fastGeneration) =>
      selectClipTransitionAssets(
        readNodeDefinitionRegistry(),
        session.modelFileSettingsAdapter?.read() ?? AUTOMATIC_MODEL_FILES,
        fastGeneration,
      ),
    // A generation of its own, queued by the same rules as the reference still.
    queue: (prompt) => queueReferenceStill(deps.api, prompt),
    readSavedVideos: (promptId, signal) =>
      deps.comfyPromptHistoryClient.readSavedVideos(promptId, signal),
    inQueue: (promptId, signal) => promptIsQueued(fetchApi, promptId, signal),
    wait: (signal) => pauseUnlessAborted(signal, LOOK_MILLISECONDS),
    now: () => Date.now(),
  };
}

function shownEditor(session: ShellRuntime["session"]): string | undefined {
  return "projection" in session.authoringState
    ? session.authoringState.projection?.workspaceHandle
    : undefined;
}

/**
 * Read this editor again after the server has changed it.
 *
 * CRITICAL: `complete`'s answer is never taken as the page's state. It arrives minutes after other
 * edits and outside the one-command-at-a-time guard, so installing it can clear another command's
 * pending mark, and a late older reply then removes the new clip from view. The page reads instead,
 * one command at a time: the projection (the list of videos and its revisions), then the history.
 */
export async function rereadEditor(
  ctx: Pick<ShellRuntime, "session" | "actions">,
  editorHandle: string,
  wait: (signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const { session, actions } = ctx;
  for (const action of ["read_projection", "read_timeline_history"] as const) {
    // A command of the user's own would make this read be dropped without a word.
    while (
      session.authoringState.status === "pending" ||
      session.authoringState.status === "loading"
    ) {
      if (signal.aborted) return;
      await wait(signal);
    }
    // Another project may have taken the editor's place while the transition was made.
    if (signal.aborted || shownEditor(session) !== editorHandle) return;
    await actions.runAuthoringIntent({ action });
  }
}

// The phases a run enters that change what `check` answers about another cut or this one.
const CHECK_STALE: ReadonlySet<ClipTransitionPhase["kind"]> = new Set([
  "running",
  "no_room",
  "placed",
  "not_placed",
  "ended",
]);

type Ports = ReturnType<typeof createClipTransitionPorts>;

/** A run's ends: the editor it was begun in and what it asks the server and ComfyUI with. */
type Followed = Readonly<{
  editorHandle: string;
  host: ClipTransitionHost;
  ports: Ports;
}>;

export function createNleClipTransition(deps: {
  ctx: ShellRuntime;
  state: () => NleWorkspaceState;
  patch: (next: Partial<NleWorkspaceState>) => void;
  syncOwnerRenewal: () => void;
  host?: () => ClipTransitionHost | undefined;
}) {
  const { ctx, state, patch, syncOwnerRenewal } = deps;
  const { session } = ctx;
  const hostNow = deps.host ?? (() => hostOf(ctx));
  // The controllers of the run the page follows now.
  let disposed = new AbortController();
  let cancelled = new AbortController();
  // Aborted only when the extension goes away: a re-read outlives the run that asked for it.
  let gone = new AbortController();
  // A start whose `begin` has not been answered with a run.
  let starting: AbortController | null = null;
  // The run followed meanwhile: what it would show is kept here until that start is answered.
  let behind: Readonly<{
    signal: AbortSignal;
    phase: ClipTransitionPhase;
    editorHandle: string | null;
  }> | null = null;
  // A finished try that found no room.
  let waiting:
    | (Followed & Readonly<{ held: ClipTransitionHeld<ClipTransitionRun> }>)
    | null = null;

  const shown = (): ClipTransitionState => state().clipTransition;
  // Counts the checks sent: only the latest one's answer is taken.
  let asked = 0;

  function adopt(next: Partial<ClipTransitionState>): void {
    // IMPORTANT: the held answer goes with the state it described. Kept, it would still name a run
    // that has ended, and the control asks again only when the session holds no answer.
    const stale =
      next.phase !== undefined && CHECK_STALE.has(next.phase.kind)
        ? { check: null }
        : {};
    patch({ clipTransition: Object.freeze({ ...shown(), ...next, ...stale }) });
    // IMPORTANT: after the patch. Renewal of both workspaces follows the phase shown.
    syncOwnerRenewal();
  }

  const end = (reason: ClipTransitionEnding, refusal: string | null = null) =>
    adopt({ phase: { kind: "ended", reason, refusal }, refusedStart: null });

  /** A phase of a followed run. */
  function show(signal: AbortSignal, phase: ClipTransitionPhase): void {
    if (signal.aborted) return;
    if (behind?.signal === signal) behind = { ...behind, phase };
    else adopt({ phase, refusedStart: null });
  }

  /** Ask again while the editor is busy with a command of its own: the server kept nothing. */
  async function askUntilFree(
    host: ClipTransitionHost,
    editorHandle: string,
    request: ClipTransitionRequest,
    control: Readonly<{ cancel: AbortSignal; dispose: AbortSignal }>,
  ): Promise<ClipTransitionWireAnswer | "cancelled"> {
    const until = host.now() + CLIP_TRANSITION_TRY_LIFE_MS;
    for (;;) {
      if (control.cancel.aborted) return "cancelled";
      const answer = await host.send(editorHandle, request, control.dispose);
      if (
        answer.outcome !== "refused" ||
        answer.code !== "workspace_busy" ||
        host.now() >= until
      )
        return answer;
      await host.wait(control.dispose);
      if (control.dispose.aborted) return answer;
    }
  }

  async function nleCheckClipTransition(
    leftClipId: string,
    rightClipId: string,
    timelineFingerprint: string,
  ): Promise<void> {
    const editorHandle = shownEditor(session);
    const host = hostNow();
    if (editorHandle === undefined || host === undefined) return;
    const at = { leftClipId, rightClipId, timelineFingerprint };
    const held = () => {
      const check = shown().check;
      return check !== null &&
        check.leftClipId === leftClipId &&
        check.rightClipId === rightClipId &&
        check.timelineFingerprint === timelineFingerprint
        ? check
        : null;
    };
    // A refusal is asked again when the control mounts again: it may have been passing.
    const known = held()?.result.kind;
    if (known === "asking" || known === "eligible") return;
    const turn = ++asked;
    const same = () => turn === asked && held() !== null;
    adopt({ check: { ...at, result: { kind: "asking" } } });
    const signal = disposed.signal;
    let code = "internal_invariant";
    try {
      const answer = await askUntilFree(
        host,
        editorHandle,
        { action: "check", leftClipId, rightClipId },
        { cancel: signal, dispose: signal },
      );
      // A later check, of another cut or another timeline, replaces this one.
      if (!same()) return;
      if (answer !== "cancelled") {
        if (answer.outcome === "eligible") {
          adopt({ check: { ...at, result: { kind: "eligible", answer } } });
          return;
        }
        if (answer.outcome === "refused") code = answer.code;
      }
    } catch {
      code = "transport_failure";
    }
    if (same()) adopt({ check: { ...at, result: { kind: "refused", code } } });
  }

  function nleSetClipTransitionDraft(draft: ClipTransitionDraft): void {
    adopt({ draft: Object.freeze({ ...draft }) });
  }

  const report = (signal: AbortSignal) => (phase: ClipTransitionPhase) =>
    show(signal, phase);

  async function settle(
    running: Promise<ClipTransitionResult<ClipTransitionRun>>,
    at: Followed,
    signal: AbortSignal,
  ): Promise<void> {
    const page = gone.signal;
    let result: ClipTransitionResult<ClipTransitionRun>;
    try {
      result = await running;
    } catch {
      // Nothing may leave a phase open for ever: an open phase blocks and renews.
      show(signal, {
        kind: "ended",
        reason: "refused",
        refusal: "internal_invariant",
      });
      return;
    }
    if (page.aborted) return;
    if (!signal.aborted) {
      waiting = result.held === null ? null : { ...at, held: result.held };
      show(signal, result.phase);
    }
    // CRITICAL: a placed video changed the editor, also when a newer start has left this run.
    if (result.phase.kind === "placed" || result.phase.kind === "not_placed")
      await rereadEditor(ctx, at.editorHandle, at.host.wait, page);
  }

  async function nleStartClipTransition(
    leftClipId: string,
    rightClipId: string,
    movement: ClipTransitionMovement,
    firstShows: string,
    secondShows: string,
  ): Promise<void> {
    const editorHandle = shownEditor(session);
    const host = hostNow();
    if (editorHandle === undefined || host === undefined) return;
    // A second press while `begin` is in flight would open a second operation.
    // IMPORTANT: nor while the last video is being placed. Leaving that run then skips the re-read,
    // so the placed clip is missing from the page and the next edit is refused as stale.
    const { kind } = shown().phase;
    if (kind === "preparing" || kind === "placing") return;
    const whipPan = movement === "whip_pan";
    const first = whipPan ? clipTransitionDescription(firstShows) : null;
    const second = whipPan ? clipTransitionDescription(secondShows) : null;
    if (whipPan && (first === null || second === null)) return;
    // IMPORTANT: the run followed until now is left only when `begin` answers this start with a
    // run. The server supersedes only then: left sooner, a start that fails or is cancelled loses
    // a video that is being generated or waits for room.
    const next = new AbortController();
    starting = next;
    cancelled = new AbortController();
    behind =
      kind === "running" || kind === "no_room"
        ? {
            signal: disposed.signal,
            phase: shown().phase,
            editorHandle: shown().editorHandle,
          }
        : null;
    const control = { cancel: cancelled.signal, dispose: next.signal };
    const settings =
      session.fastGenerationSettingsAdapter?.readSteps() ??
      GENERATION_STEPS_DEFAULT;
    const fastGeneration = settings.fastGeneration;
    adopt({
      phase: { kind: "preparing" },
      editorHandle,
      check: null,
      refusedStart: null,
    });
    // This start was not accepted: the run followed until now is shown where it stands.
    const fail = (
      reason: ClipTransitionEnding,
      refusal: string | null = null,
    ) => {
      starting = null;
      const kept = behind;
      behind = null;
      if (kept === null) return end(reason, refusal);
      adopt({
        phase: kept.phase,
        editorHandle: kept.editorHandle,
        refusedStart:
          reason === "cancelled" ? null : { editorHandle, reason, refusal },
      });
    };
    let selection: ClipTransitionAssetSelection | null = null;
    try {
      selection = await host.selectAssets(fastGeneration);
    } catch {
      // A host that cannot be read names no file; the run ends and can be started again.
    }
    if (control.dispose.aborted) return;
    if (selection === null || "missing" in selection)
      return fail("files_missing");
    let answer: ClipTransitionWireAnswer | "cancelled";
    try {
      answer = await askUntilFree(
        host,
        editorHandle,
        {
          action: "begin",
          leftClipId,
          rightClipId,
          movement,
          firstDescription: first,
          secondDescription: second,
          fastGeneration,
          steps: fastGeneration
            ? settings.lightningSteps.image_to_video
            : settings.normalSteps,
        },
        control,
      );
    } catch {
      if (!control.dispose.aborted) fail("unreachable");
      return;
    }
    if (control.dispose.aborted) return;
    if (answer === "cancelled") return fail("cancelled");
    if (answer.outcome !== "run")
      return fail(
        "refused",
        answer.outcome === "refused" ? answer.code : "internal_invariant",
      );
    // The newest wins, here as on the server: the run followed until now is left.
    disposed.abort();
    disposed = next;
    starting = null;
    behind = null;
    waiting = null;
    const ports = createClipTransitionPorts({
      editorHandle,
      send: host.send,
      selectAssets: host.selectAssets,
      boundFingerprint: selection.bindingFingerprint,
      queue: host.queue,
      readSavedVideos: host.readSavedVideos,
      inQueue: host.inQueue,
      wait: host.wait,
      now: host.now,
    });
    await settle(
      runClipTransition(answer.run, ports, control, report(control.dispose)),
      { editorHandle, host, ports },
      control.dispose,
    );
  }

  /** Cancel counts only while preparing; after that ComfyUI's own queue control stops a run. */
  function nleCancelClipTransition(): void {
    if (shown().phase.kind === "preparing") cancelled.abort();
  }

  async function nlePlaceClipTransition(): Promise<void> {
    const found = waiting;
    if (found === null || shown().phase.kind !== "no_room") return;
    waiting = null;
    const signal = disposed.signal;
    await settle(
      placeClipTransition(
        found.held,
        found.ports,
        { cancel: cancelled.signal, dispose: signal },
        report(signal),
      ),
      found,
      signal,
    );
  }

  /** The extension is going away: stop looking, and leave nothing that asks for renewal. */
  function nleDisposeClipTransition(): void {
    disposed.abort();
    starting?.abort();
    gone.abort();
    disposed = new AbortController();
    gone = new AbortController();
    starting = null;
    behind = null;
    waiting = null;
    adopt(initialClipTransitionState);
  }

  return {
    nleCancelClipTransition,
    nleCheckClipTransition,
    nleDisposeClipTransition,
    nlePlaceClipTransition,
    nleSetClipTransitionDraft,
    nleStartClipTransition,
  };
}
