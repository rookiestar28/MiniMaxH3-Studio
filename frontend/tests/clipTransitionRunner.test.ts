import { describe, expect, it } from "vitest";

import {
  CLIP_TRANSITION_TRY_LIFE_MS,
  placeClipTransition,
  runClipTransition,
  type ClipTransitionCompletion,
  type ClipTransitionPorts,
  type ClipTransitionRunHead,
  type SavedVideo,
} from "../src/host/clipTransitionRunner";
import type { ClipTransitionPhase } from "../src/state/clipTransitionState";

type Run = ClipTransitionRunHead;
type Look =
  | "saved"
  | "failed"
  | "empty"
  | "queued"
  // Neither the history nor the queue has the prompt.
  | "gone"
  | "unreadable";

const FIRST: Run = { operationId: "op", attempt: 1 };
const SECOND: Run = { operationId: "op", attempt: 2 };
const PLACED: ClipTransitionCompletion<Run> = {
  ok: true,
  answer: { status: "placed", connects: true, retained: "off" },
};
const AGAIN: ClipTransitionCompletion<Run> = {
  ok: true,
  answer: { status: "again", run: SECOND },
};
const NOTHING: ClipTransitionCompletion<Run> = {
  ok: true,
  answer: { status: "nothing" },
};

type Script = Readonly<{
  // What each look at the current prompt finds; the last entry repeats.
  looks?: readonly (readonly Look[])[];
  completions?: readonly (ClipTransitionCompletion<Run> | "lost")[];
  prepared?: readonly ("ok" | "files_changed" | "prompt_refused")[];
  queued?: readonly ("accepted" | "rejected" | "unknown")[];
}>;

function harness(script: Script = {}) {
  const completed: [number, SavedVideo | null][] = [];
  const phases: ClipTransitionPhase[] = [];
  const cancel = new AbortController();
  const dispose = new AbortController();
  let cancelled = 0;
  let queued = 0;
  let prepared = 0;
  let prompt = -1;
  let look = 0;
  let completion = 0;
  let clock = 0;
  const current = (): Look => {
    const list = script.looks?.[prompt] ?? ["saved"];
    return list[Math.min(look, list.length - 1)]!;
  };
  const ports: ClipTransitionPorts<Run, number> = {
    async prepare(run) {
      const outcome = script.prepared?.[prepared] ?? "ok";
      prepared += 1;
      return outcome === "ok"
        ? { ok: true, prompt: run.attempt }
        : { ok: false, reason: outcome };
    },
    async queue() {
      const status = script.queued?.[queued] ?? "accepted";
      queued += 1;
      prompt += 1;
      look = 0;
      return status === "accepted"
        ? { status, promptId: `p${prompt}` }
        : { status };
    },
    async readOutput() {
      const found = current();
      if (found === "unreadable") throw new Error("unreadable");
      if (found === "saved")
        return {
          disposition: "succeeded",
          video: { filename: `try${prompt + 1}.mp4`, subfolder: "t" },
        };
      if (found === "empty") return { disposition: "succeeded", video: null };
      if (found === "failed") return { disposition: "failed", video: null };
      return { disposition: "not_yet_observed", video: null };
    },
    async inQueue() {
      return current() !== "gone";
    },
    async complete(run, output) {
      const scripted = script.completions?.[completion] ?? PLACED;
      completion += 1;
      if (scripted === "lost") throw new Error("lost");
      completed.push([run.attempt, output]);
      return scripted;
    },
    async cancel() {
      cancelled += 1;
    },
    async wait() {
      look += 1;
      clock += 1_000;
    },
    now: () => clock,
  };
  const control = { cancel: cancel.signal, dispose: dispose.signal };
  const report = (phase: ClipTransitionPhase) => phases.push(phase);
  return {
    ports,
    control,
    report,
    cancel,
    dispose,
    phases,
    completed,
    counts: () => ({ cancelled, queued, prepared }),
    advance: (ms: number) => (clock += ms),
    run: () => runClipTransition(FIRST, ports, control, report),
  };
}

const video = (attempt: number): SavedVideo => ({
  filename: `try${attempt}.mp4`,
  subfolder: "t",
});

describe("generated transition runner", () => {
  it("places a first try that connects", async () => {
    const h = harness({ looks: [["queued", "queued", "saved"]] });
    const result = await h.run();
    expect(result).toEqual({
      phase: { kind: "placed", connects: true, retained: "off" },
      held: null,
    });
    expect(h.completed).toEqual([[1, video(1)]]);
    expect(h.phases.map((phase) => phase.kind)).toEqual(["running", "placing"]);
  });

  it("makes the second try only when the server asks, with its own run", async () => {
    const h = harness({
      completions: [
        AGAIN,
        {
          ok: true,
          answer: { status: "placed", connects: false, retained: "off" },
        },
      ],
    });
    const result = await h.run();
    expect(result.phase).toEqual({
      kind: "placed",
      connects: false,
      retained: "off",
    });
    expect(h.completed).toEqual([
      [1, video(1)],
      [2, video(2)],
    ]);
    expect(h.counts().queued).toBe(2);
  });

  it.each([
    ["it fails", { looks: [["saved"], ["failed"]] }],
    ["it saves nothing", { looks: [["saved"], ["empty"]] }],
    ["it leaves the queue", { looks: [["saved"], ["gone"]] }],
    ["the queue refuses it", { queued: ["accepted", "rejected"] }],
    ["its submission is unknown", { queued: ["accepted", "unknown"] }],
    ["the files changed", { prepared: ["ok", "files_changed"] }],
    ["the graph is refused", { prepared: ["ok", "prompt_refused"] }],
    ["the history cannot be read", { looks: [["saved"], ["unreadable"]] }],
  ] as const)(
    "reports a second try with no output when %s",
    async (_name, script) => {
      const h = harness({
        ...(script as Script),
        completions: [
          AGAIN,
          {
            ok: true,
            answer: { status: "placed", connects: false, retained: "off" },
          },
        ],
      });
      const result = await h.run();
      expect(h.completed[1]).toEqual([2, null]);
      expect(result.phase).toEqual({
        kind: "placed",
        connects: false,
        retained: "off",
      });
    },
  );

  it.each([
    ["generation_failed", { looks: [["failed"]] }],
    ["generation_failed", { looks: [["gone"]] }],
    ["output_missing", { looks: [["empty"]] }],
    ["history_unavailable", { looks: [["unreadable"]] }],
    ["queue_rejected", { queued: ["rejected"] }],
    ["submission_unknown", { queued: ["unknown"] }],
    ["files_changed", { prepared: ["files_changed"] }],
    ["prompt_refused", { prepared: ["prompt_refused"] }],
  ] as const)(
    "ends a first try as %s and says so to the server",
    async (reason, script) => {
      const h = harness({
        ...(script as Script),
        completions: [NOTHING],
      });
      const result = await h.run();
      expect(result.phase).toEqual({ kind: "ended", reason, refusal: null });
      expect(h.completed).toEqual([[1, null]]);
    },
  );

  it("keeps waiting while the prompt is in the queue, and tolerates one look that misses it", async () => {
    const h = harness({
      looks: [["queued", "gone", "queued", "gone", "saved"]],
    });
    expect((await h.run()).phase.kind).toBe("placed");
  });

  it("waits for a try through 3,900 s, not the 900 s of an idle lease", async () => {
    // The wait ends one second short of the life: the video that arrives then is still placed.
    const h = harness({ looks: [["queued", "saved"]] });
    const waited = h.ports.wait;
    const late: typeof h.ports = {
      ...h.ports,
      async wait(signal) {
        h.advance(3_898_000);
        await waited(signal);
      },
    };
    await runClipTransition(FIRST, late, h.control, h.report);
    expect(h.completed).toEqual([[1, video(1)]]);
  });

  it("does not give up a prompt missed once between the queue and the history", async () => {
    const h = harness({ looks: [["gone", "saved"]] });
    await h.run();
    expect(h.completed).toEqual([[1, video(1)]]);
  });

  it("gives a try up when its life is over", async () => {
    const h = harness({
      looks: [["queued"]],
      completions: [{ ok: false, refusal: "transition_over" }],
    });
    const waited = h.ports.wait;
    const slow: typeof h.ports = {
      ...h.ports,
      async wait(signal) {
        h.advance(CLIP_TRANSITION_TRY_LIFE_MS);
        await waited(signal);
      },
    };
    const result = await runClipTransition(FIRST, slow, h.control, h.report);
    expect(result.phase).toEqual({
      kind: "ended",
      reason: "life_over",
      refusal: "transition_over",
    });
    expect(h.completed).toEqual([[1, null]]);
  });

  it("asks a lost answer of complete again", async () => {
    const h = harness({ completions: ["lost", "lost", PLACED] });
    expect((await h.run()).phase.kind).toBe("placed");
    expect(h.completed).toEqual([[1, video(1)]]);
  });

  it("asks a busy editor again instead of ending", async () => {
    const busy: ClipTransitionCompletion<Run> = {
      ok: false,
      refusal: "workspace_busy",
    };
    const h = harness({ completions: [busy, busy, PLACED] });
    expect((await h.run()).phase).toEqual({
      kind: "placed",
      connects: true,
      retained: "off",
    });
    expect(h.completed).toEqual([
      [1, video(1)],
      [1, video(1)],
      [1, video(1)],
    ]);
  });

  it("cancels before the queue and queues nothing", async () => {
    const h = harness();
    h.cancel.abort();
    const result = await h.run();
    expect(result.phase).toEqual({
      kind: "ended",
      reason: "cancelled",
      refusal: null,
    });
    expect(h.counts()).toEqual({ cancelled: 1, queued: 0, prepared: 1 });
    expect(h.phases).toEqual([]);
  });

  it("does not take a Cancel once the prompt has been offered to the queue", async () => {
    const h = harness({ looks: [["queued", "saved"]] });
    const queue = h.ports.queue;
    const ports: typeof h.ports = {
      ...h.ports,
      async queue(prompt) {
        h.cancel.abort();
        return queue(prompt);
      },
    };
    const result = await runClipTransition(FIRST, ports, h.control, h.report);
    expect(result.phase.kind).toBe("placed");
    expect(h.counts().cancelled).toBe(0);
  });

  it("holds a finished video that found no room, and places it later", async () => {
    const h = harness({
      completions: [{ ok: false, refusal: "transition_source_limit" }, PLACED],
    });
    const first = await h.run();
    expect(first.phase).toEqual({ kind: "no_room" });
    expect(first.held).toEqual({ run: FIRST, output: video(1) });
    const second = await placeClipTransition(
      first.held!,
      h.ports,
      h.control,
      h.report,
    );
    expect(second.phase).toEqual({
      kind: "placed",
      connects: true,
      retained: "off",
    });
    expect(h.completed).toEqual([
      [1, video(1)],
      [1, video(1)],
    ]);
  });

  it.each([
    ["transition_superseded", "superseded"],
    ["transition_over", "life_over"],
    ["transition_stale", "refused"],
  ] as const)("ends on the refusal %s", async (refusal, reason) => {
    const h = harness({ completions: [{ ok: false, refusal }] });
    expect((await h.run()).phase).toEqual({
      kind: "ended",
      reason,
      refusal,
    });
  });

  const refused: ClipTransitionCompletion<Run> = {
    ok: false,
    refusal: "transition_output_refused",
  };
  const weak: ClipTransitionCompletion<Run> = {
    ok: true,
    answer: { status: "placed", connects: false, retained: "off" },
  };

  it("reports a refused second video once more without it, so the first is placed", async () => {
    const h = harness({ completions: [AGAIN, refused, weak] });
    expect((await h.run()).phase).toEqual({
      kind: "placed",
      connects: false,
      retained: "off",
    });
    expect(h.completed).toEqual([
      [1, video(1)],
      [2, video(2)],
      [2, null],
    ]);
  });

  it("says what was refused when a refused first video leaves nothing", async () => {
    const h = harness({ completions: [refused, NOTHING] });
    expect((await h.run()).phase).toEqual({
      kind: "ended",
      reason: "refused",
      refusal: "transition_output_refused",
    });
    expect(h.completed).toEqual([
      [1, video(1)],
      [1, null],
    ]);
  });

  it("asks no third time when the request without a video is refused too", async () => {
    const h = harness({ completions: [refused, refused] });
    expect((await h.run()).phase).toEqual({
      kind: "ended",
      reason: "refused",
      refusal: "transition_output_refused",
    });
    expect(h.completed).toEqual([
      [1, video(1)],
      [1, null],
    ]);
  });

  it("reports a video refused at Place it once more without it", async () => {
    const h = harness({
      completions: [
        AGAIN,
        { ok: false, refusal: "transition_source_limit" },
        refused,
        weak,
      ],
    });
    const first = await h.run();
    expect(first.phase).toEqual({ kind: "no_room" });
    const second = await placeClipTransition(
      first.held!,
      h.ports,
      h.control,
      h.report,
    );
    expect(second.phase).toEqual({
      kind: "placed",
      connects: false,
      retained: "off",
    });
    expect(h.completed).toEqual([
      [1, video(1)],
      [2, video(2)],
      [2, video(2)],
      [2, null],
    ]);
  });

  it("stops silently when the page is disposed", async () => {
    const h = harness({ looks: [["queued"]] });
    const waited = h.ports.wait;
    const ports: typeof h.ports = {
      ...h.ports,
      async wait(signal) {
        h.dispose.abort();
        await waited(signal);
      },
    };
    const result = await runClipTransition(FIRST, ports, h.control, h.report);
    expect(result).toEqual({ phase: { kind: "idle" }, held: null });
    expect(h.completed).toEqual([]);
  });
});
