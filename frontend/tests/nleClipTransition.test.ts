// The session's side of a transition: from check and begin through the run to the re-read.
import { describe, expect, it, vi } from "vitest";

import wire from "../../tests/fixtures/clip_transition_wire_v1.json";
import {
  decodeClipTransitionAnswer,
  type ClipTransitionRequest,
  type ClipTransitionWireAnswer,
} from "../src/contracts/clipTransitionCodec";
import {
  createNleClipTransition,
  type ClipTransitionHost,
} from "../src/lifecycle/nleClipTransition";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { clipTransitionOpen } from "../src/state/clipTransitionState";
import type { NleWorkspaceState } from "../src/state/nleWorkspaceState";

const mine = `authoring-${"0".repeat(31)}1`;
const answerOf = (value: unknown) => decodeClipTransitionAnswer(value);
const refused = (code: string): ClipTransitionWireAnswer => ({
  outcome: "refused",
  code,
});

function harness(options: {
  answers?: Partial<
    Record<ClipTransitionRequest["action"], ClipTransitionWireAnswer[]>
  >;
  missing?: boolean;
  unreadable?: boolean;
  video?: boolean;
  // `complete` is not answered before this settles.
  holdComplete?: Promise<void>;
  // A command of the user's own is in flight when `complete` is answered, for two waits.
  userCommand?: "pending" | "loading";
}) {
  const session = createShellSession();
  session.authoringState = {
    status: "ready",
    projection: { workspaceHandle: mine },
  } as unknown as typeof session.authoringState;
  const reads: string[] = [];
  const ctx = {
    session,
    deps: {},
    actions: {
      runAuthoringIntent: async (intent: { action: string }) => {
        // As the session does: a read is dropped without a word while a command is in flight.
        const { status } = session.authoringState;
        if (status !== "pending" && status !== "loading")
          reads.push(intent.action);
      },
    },
  } as unknown as ShellRuntime;
  const answers = {
    check: [answerOf(wire.answers.eligible)],
    begin: [answerOf(wire.answers.run)],
    complete: [answerOf(wire.answers.placed)],
    cancel: [answerOf(wire.answers.cancelled)],
    ...options.answers,
  };
  const sent: ClipTransitionRequest[] = [];
  const phases: string[] = [];
  const open: boolean[] = [];
  let waitsLeft = 0;
  const authoring = (status: string) => {
    session.authoringState = {
      status,
      projection: { workspaceHandle: mine },
    } as unknown as typeof session.authoringState;
  };
  const queue = vi.fn(async () => ({
    status: "accepted" as const,
    promptId: "prompt-1",
  }));
  const host: ClipTransitionHost = {
    send: async (editorHandle, request) => {
      expect(editorHandle).toBe(mine);
      sent.push(request);
      if (request.action === "complete") {
        await options.holdComplete;
        if (options.userCommand !== undefined) {
          authoring(options.userCommand);
          waitsLeft = 2;
        }
      }
      const list = answers[request.action];
      return list.length > 1 ? list.shift()! : list[0]!;
    },
    selectAssets: async () => {
      if (options.unreadable) throw new Error("registry");
      return options.missing
        ? { missing: ["audio_vae"] }
        : {
            assets: {
              unet: "u",
              textEncoder: "t",
              videoVae: "v",
              audioVae: "a",
              lora: "l",
            },
            bindingFingerprint: "bound",
          };
    },
    queue,
    readSavedVideos: async (promptId) => ({
      promptId,
      disposition: "succeeded",
      artifacts:
        options.video === false
          ? []
          : [
              {
                promptId,
                outputNodeId: "save",
                locator: {
                  filename: "out.mp4",
                  subfolder: "h3",
                  type: "output",
                },
              },
            ],
    }),
    inQueue: async () => true,
    wait: async () => {
      if (waitsLeft > 0 && --waitsLeft === 0) authoring("ready");
    },
    now: () => 0,
  };
  const transition = createNleClipTransition({
    ctx,
    state: () => session.nleWorkspace,
    patch: (next: Partial<NleWorkspaceState>) => {
      session.nleWorkspace = { ...session.nleWorkspace, ...next };
      phases.push(session.nleWorkspace.clipTransition.phase.kind);
    },
    syncOwnerRenewal: () =>
      open.push(clipTransitionOpen(session.nleWorkspace.clipTransition.phase)),
    host: () => host,
  });
  const state = () => session.nleWorkspace.clipTransition;
  const start = () =>
    transition.nleStartClipTransition(
      "clip-1",
      "clip-2",
      "whip_pan",
      "  a lighthouse  ",
      "a forest path",
    );
  return {
    transition,
    state,
    start,
    sent,
    reads,
    phases,
    open,
    queue,
    session,
  };
}

describe("the session's transition", () => {
  it("starts no other run while the last video is being placed", async () => {
    let release!: () => void;
    const h = harness({
      holdComplete: new Promise<void>((resolve) => (release = resolve)),
    });
    const first = h.start();
    await vi.waitFor(() => expect(h.state().phase.kind).toBe("placing"));
    expect(h.state().editorHandle).toBe(mine);
    await h.start();
    expect(h.sent.filter((request) => request.action === "begin")).toHaveLength(
      1,
    );
    release();
    await first;
    expect(h.state().phase.kind).toBe("placed");
  });

  it("runs from begin to the placed clip and reads the editor again", async () => {
    const h = harness({});
    await h.start();
    expect(h.state().phase).toEqual({
      kind: "placed",
      connects: true,
      retained: "off",
    });
    expect(h.sent[0]).toMatchObject({
      action: "begin",
      firstDescription: "a lighthouse",
      secondDescription: "a forest path",
      movement: "whip_pan",
    });
    expect(h.sent.at(-1)).toMatchObject({
      action: "complete",
      output: { filename: "out.mp4", subfolder: "h3" },
    });
    expect(h.reads).toEqual(["read_projection", "read_timeline_history"]);
    expect([...new Set(h.phases)]).toEqual([
      "preparing",
      "running",
      "placing",
      "placed",
    ]);
    // Renewal is asked at every change, and is off again at the end.
    expect(h.open[0]).toBe(true);
    expect(h.open.at(-1)).toBe(false);
  });

  it.each(["pending", "loading"] as const)(
    "reads the placed clip after the user's own %s command",
    async (userCommand) => {
      const h = harness({ userCommand });
      await h.start();
      // Read too early, both reads are dropped and the placed clip is not on the page.
      expect(h.reads).toEqual(["read_projection", "read_timeline_history"]);
      expect(h.session.authoringState.status).toBe("ready");
    },
  );

  it("asks a busy editor again before begin is answered", async () => {
    const h = harness({
      answers: {
        begin: [refused("workspace_busy"), answerOf(wire.answers.run)],
      },
    });
    await h.start();
    expect(h.sent.filter((request) => request.action === "begin")).toHaveLength(
      2,
    );
    expect(h.state().phase.kind).toBe("placed");
  });

  it("ends without queueing on a refusal and on a missing file", async () => {
    const locked = harness({
      answers: { begin: [refused("transition_track_locked")] },
    });
    await locked.start();
    expect(locked.state().phase).toEqual({
      kind: "ended",
      reason: "refused",
      refusal: "transition_track_locked",
    });
    const missing = harness({ missing: true });
    await missing.start();
    expect(missing.state().phase).toMatchObject({ reason: "files_missing" });
    expect(missing.sent).toEqual([]);
    expect(locked.queue).not.toHaveBeenCalled();
    expect(locked.reads).toEqual([]);
  });

  it("cancels a run that has not been queued, and only then", async () => {
    const h = harness({});
    const run = h.start();
    h.transition.nleCancelClipTransition();
    await run;
    expect(h.state().phase).toMatchObject({ reason: "cancelled" });
    expect(h.queue).not.toHaveBeenCalled();
  });

  it("holds a video that found no room and places it on request", async () => {
    const h = harness({
      answers: {
        complete: [
          refused("transition_source_limit"),
          answerOf(wire.answers.placed),
        ],
      },
    });
    await h.start();
    expect(h.state().phase).toEqual({ kind: "no_room" });
    expect(h.open.at(-1)).toBe(true);
    await h.transition.nlePlaceClipTransition();
    expect(h.state().phase.kind).toBe("placed");
    expect(h.reads).toEqual(["read_projection", "read_timeline_history"]);
  });

  it("keeps the check of the latest cut and asks once for one timeline", async () => {
    const h = harness({});
    await h.transition.nleCheckClipTransition("clip-1", "clip-2", "f1");
    await h.transition.nleCheckClipTransition("clip-1", "clip-2", "f1");
    expect(h.sent).toHaveLength(1);
    expect(h.state().check).toMatchObject({
      rightClipId: "clip-2",
      result: { kind: "eligible" },
    });
  });

  it("drops the held answer with the run's state and asks again", async () => {
    const eligible = answerOf(wire.answers.eligible);
    const h = harness({
      answers: {
        check: [{ ...eligible, other: "running" } as typeof eligible, eligible],
      },
    });
    await h.transition.nleCheckClipTransition("clip-3", "clip-4", "f1");
    expect(h.state().check).toMatchObject({
      result: { answer: { other: "running" } },
    });
    await h.start();
    expect(h.state().check).toBeNull();
    await h.transition.nleCheckClipTransition("clip-3", "clip-4", "f1");
    expect(h.state().check).toMatchObject({
      result: { answer: { other: "none" } },
    });
  });

  it("asks a refused check again", async () => {
    const h = harness({
      answers: {
        check: [refused("capacity"), answerOf(wire.answers.eligible)],
      },
    });
    await h.transition.nleCheckClipTransition("clip-1", "clip-2", "f1");
    await h.transition.nleCheckClipTransition("clip-1", "clip-2", "f1");
    expect(h.sent).toHaveLength(2);
    expect(h.state().check).toMatchObject({ result: { kind: "eligible" } });
  });

  it("ends a run whose files cannot be read, so another can start", async () => {
    const h = harness({ unreadable: true });
    await h.start();
    expect(h.state().phase).toMatchObject({ reason: "files_missing" });
    expect(h.sent).toEqual([]);
  });

  it("leaves nothing open when the extension goes away", async () => {
    const h = harness({
      answers: { complete: [refused("transition_source_limit")] },
    });
    await h.start();
    h.transition.nleDisposeClipTransition();
    expect(h.state().phase).toEqual({ kind: "idle" });
    expect(h.open.at(-1)).toBe(false);
    await h.transition.nlePlaceClipTransition();
    expect(h.state().phase).toEqual({ kind: "idle" });
  });
});
