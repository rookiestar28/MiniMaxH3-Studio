// A second start that is not accepted leaves the run the page was following where it stood.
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
import type { NleWorkspaceState } from "../src/state/nleWorkspaceState";

const mine = `authoring-${"0".repeat(31)}1`;
const run = decodeClipTransitionAnswer(wire.answers.run);
const placed = decodeClipTransitionAnswer(wire.answers.placed);
if (run.outcome !== "run" || placed.outcome !== "placed")
  throw new Error("fixture");
// Bound again: the narrowing above does not reach into `harness`, a hoisted declaration.
const runAnswer = run;
const placedAnswer = placed;
const firstId = runAnswer.run.operationId;
// The second run's own operation, as a server that supersedes the first one names it.
const secondId = `transition-${"0".repeat(31)}2`;
const bothReads = ["read_projection", "read_timeline_history"];

type Fault = "missing" | "unreadable" | "unreachable" | "refused";

// The first start queues `prompt-1`, which stays in ComfyUI's queue until `finish()`.
function harness(options: { noRoom?: boolean } = {}) {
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
        reads.push(intent.action);
      },
    },
  } as unknown as ShellRuntime;
  const sent: ClipTransitionRequest[] = [];
  const looks: string[] = [];
  let finished = false;
  let fault: Fault | null = null;
  let held: Promise<void> | undefined;
  let begins = 0;
  let completes = 0;
  let queued = 0;
  const host: ClipTransitionHost = {
    send: async (_editorHandle, request): Promise<ClipTransitionWireAnswer> => {
      sent.push(request);
      if (request.action === "begin") {
        begins += 1;
        if (begins === 1) return runAnswer;
        await held;
        if (fault === "unreachable")
          throw new Error("clip_transition_transport");
        if (fault === "refused")
          return { outcome: "refused", code: "transition_track_locked" };
        return {
          ...runAnswer,
          run: { ...runAnswer.run, operationId: secondId },
        };
      }
      if (request.action === "complete") {
        completes += 1;
        if (options.noRoom && completes === 1)
          return { outcome: "refused", code: "transition_source_limit" };
        return { ...placedAnswer, operationId: request.operationId };
      }
      return decodeClipTransitionAnswer(wire.answers.cancelled);
    },
    selectAssets: async () => {
      if (fault === "unreadable") throw new Error("registry");
      if (fault === "missing") return { missing: ["audio_vae"] };
      return {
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
    queue: async () => ({
      status: "accepted" as const,
      promptId: `prompt-${++queued}`,
    }),
    readSavedVideos: async (promptId) => {
      looks.push(promptId);
      const done = promptId !== "prompt-1" || finished || !!options.noRoom;
      return {
        promptId,
        disposition: done ? "succeeded" : "not_yet_observed",
        artifacts: done
          ? [
              {
                promptId,
                outputNodeId: "save",
                locator: {
                  filename: "out.mp4",
                  subfolder: "h3",
                  type: "output",
                },
              },
            ]
          : [],
      };
    },
    inQueue: async () => true,
    wait: () => new Promise((resolve) => setTimeout(resolve, 0)),
    now: () => 0,
  };
  const transition = createNleClipTransition({
    ctx,
    state: () => session.nleWorkspace,
    patch: (next: Partial<NleWorkspaceState>) => {
      session.nleWorkspace = { ...session.nleWorkspace, ...next };
    },
    syncOwnerRenewal: () => undefined,
    host: () => host,
  });
  const state = () => session.nleWorkspace.clipTransition;
  const start = () =>
    transition.nleStartClipTransition("clip-1", "clip-2", "keep_going", "", "");
  return {
    transition,
    state,
    start,
    reads,
    completed: () =>
      sent.flatMap((request) =>
        request.action === "complete" ? [request.operationId] : [],
      ),
    looks: (promptId: string) => looks.filter((id) => id === promptId).length,
    finish: () => {
      finished = true;
    },
    fail: (next: Fault) => {
      fault = next;
    },
    hold: (answer: Promise<void>) => {
      held = answer;
    },
    startedAndRunning: async () => {
      const first = start();
      await vi.waitFor(() => expect(state().phase.kind).toBe("running"));
      return { first };
    },
  };
}

describe("a second start that is not accepted", () => {
  it.each([
    ["a missing model file", "missing", "files_missing", null],
    ["unreadable model files", "unreadable", "files_missing", null],
    ["no answer to begin", "unreachable", "unreachable", null],
    ["a refusal of begin", "refused", "refused", "transition_track_locked"],
  ] as const)(
    "keeps the first run after %s",
    async (_name, fault, reason, refusal) => {
      const h = harness();
      const { first } = await h.startedAndRunning();
      h.fail(fault);
      await h.start();
      expect(h.state().phase).toEqual({ kind: "running", attempt: 1 });
      expect(h.state().refusedStart).toEqual({
        editorHandle: mine,
        reason,
        refusal,
      });
      h.finish();
      await first;
      expect(h.state().phase.kind).toBe("placed");
      expect(h.state().refusedStart).toBeNull();
      expect(h.completed()).toEqual([firstId]);
      expect(h.reads).toEqual(bothReads);
    },
  );

  it("keeps the first run when the second is cancelled before begin", async () => {
    const h = harness();
    const { first } = await h.startedAndRunning();
    const second = h.start();
    h.transition.nleCancelClipTransition();
    await second;
    expect(h.state().phase).toEqual({ kind: "running", attempt: 1 });
    expect(h.state().refusedStart).toBeNull();
    h.finish();
    await first;
    expect(h.state().phase.kind).toBe("placed");
    expect(h.completed()).toEqual([firstId]);
  });

  it("keeps a video that waits for room", async () => {
    const h = harness({ noRoom: true });
    await h.start();
    expect(h.state().phase).toEqual({ kind: "no_room" });
    h.fail("refused");
    await h.start();
    expect(h.state().phase).toEqual({ kind: "no_room" });
    expect(h.state().refusedStart?.reason).toBe("refused");
    await h.transition.nlePlaceClipTransition();
    expect(h.state().phase.kind).toBe("placed");
    expect(h.completed()).toEqual([firstId, firstId]);
  });

  it("shows a first run that ended while the second start was asked", async () => {
    const h = harness();
    const { first } = await h.startedAndRunning();
    let answer!: () => void;
    h.hold(new Promise<void>((resolve) => (answer = resolve)));
    h.fail("refused");
    const second = h.start();
    h.finish();
    await first;
    // The new start is what is shown until it is answered; the placed clip is read at once.
    expect(h.state().phase).toEqual({ kind: "preparing" });
    expect(h.reads).toEqual(bothReads);
    answer();
    await second;
    expect(h.state().phase.kind).toBe("placed");
    expect(h.state().refusedStart?.reason).toBe("refused");
  });
});

describe("a second start that is accepted", () => {
  it("leaves the first run: it looks no more and reports nothing", async () => {
    const h = harness();
    const { first } = await h.startedAndRunning();
    await h.start();
    const looksOfFirst = h.looks("prompt-1");
    h.finish();
    await first;
    expect(h.looks("prompt-1")).toBe(looksOfFirst);
    expect(h.completed()).toEqual([secondId]);
    expect(h.state().phase.kind).toBe("placed");
    expect(h.state().refusedStart).toBeNull();
    expect(h.reads).toEqual(bothReads);
  });
});
