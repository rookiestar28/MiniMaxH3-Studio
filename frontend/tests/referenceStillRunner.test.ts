// One run of the reference still: begin, queue, wait for the saved picture, complete. Every other
// ending abandons the run, so a picture that arrives later is never adopted.
import { describe, expect, it } from "vitest";
import members from "../../tests/fixtures/reference_still_members_v1.json";
import type { PlanningProjection } from "../src/contracts/productionPlanningCodec";
import {
  decodeComfyPromptHistorySavedImage,
  type ComfyPromptHistorySavedImage,
} from "../src/host/comfyPromptHistory";
import { buildReferenceStillPrompt } from "../src/host/referenceStillGraph";
import {
  runReferenceStill,
  type ReferenceStillPorts,
  type ReferenceStillQueueResult,
} from "../src/host/referenceStillRunner";

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const assets = {
  unet: "unet.safetensors",
  textEncoder: "clip.safetensors",
  videoVae: "vae.safetensors",
  lora: "lora.safetensors",
};
const operation = members.still_run.operation_id;

function projection(
  revision: number,
  extra: Record<string, unknown> = {},
): PlanningProjection {
  return {
    workspace_handle: `pw_${"a".repeat(43)}`,
    workspace_revision: 1,
    workspace_fingerprint: digest("1"),
    planning_context_id: "planning_one",
    planning_revision: revision,
    proposal: { proposal_id: "proposal.one", ...extra },
  } as unknown as PlanningProjection;
}

const waiting = (): ComfyPromptHistorySavedImage => ({
  promptId: "prompt-1",
  disposition: "not_yet_observed",
  image: null,
});
const saved = (): ComfyPromptHistorySavedImage => ({
  promptId: "prompt-1",
  disposition: "succeeded",
  image: {
    filename: "still_00001_.png",
    subfolder: `h3-context/stills/${operation}`,
  },
});

type Reading = ComfyPromptHistorySavedImage | Error;

function harness(
  options: {
    queue?: ReferenceStillQueueResult;
    readings?: Reading[];
    onWait?: () => void;
  } = {},
) {
  const actions: [string, Record<string, unknown>][] = [];
  const queued: unknown[] = [];
  const readings = [...(options.readings ?? [saved()])];
  const ports: ReferenceStillPorts = {
    async act(action, payload) {
      actions.push([action, payload]);
      if (action === "begin_reference_still")
        return projection(4, { still_run: members.still_run });
      if (action === "complete_reference_still")
        return projection(5, { card_file: members.card_file });
      return projection(5);
    },
    async queue(prompt) {
      queued.push(prompt);
      return options.queue ?? { status: "accepted", promptId: "prompt-1" };
    },
    async readOutput() {
      const next = readings.length > 1 ? readings.shift()! : readings[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
    async wait() {
      options.onWait?.();
    },
  };
  return { ports, actions, queued };
}

const run = (
  ports: ReferenceStillPorts,
  signal = new AbortController().signal,
) => runReferenceStill(projection(3), assets, ports, signal);
const names = (actions: [string, unknown][]) => actions.map(([name]) => name);

describe("a run of the reference still", () => {
  it("queues the still's graph and completes with the saved picture", async () => {
    const { ports, actions, queued } = harness({
      readings: [waiting(), waiting(), saved()],
    });
    const outcome = await run(ports);
    expect(outcome.status).toBe("ready");
    expect(queued).toEqual([
      buildReferenceStillPrompt(members.still_run, assets),
    ]);
    expect(names(actions)).toEqual([
      "begin_reference_still",
      "complete_reference_still",
    ]);
    expect(actions[1]![1]).toEqual({
      workspace_handle: `pw_${"a".repeat(43)}`,
      expected_workspace_revision: 1,
      expected_workspace_fingerprint: digest("1"),
      planning_context_id: "planning_one",
      // The revision `begin` returned, not the one the run started from.
      expected_planning_revision: 4,
      proposal_id: "proposal.one",
      operation_id: operation,
      filename: "still_00001_.png",
      subfolder: `h3-context/stills/${operation}`,
    });
  });

  it.each([
    [{ status: "rejected" }, "queue_rejected"],
    [{ status: "unknown" }, "submission_unknown"],
  ] as const)(
    "abandons the run when the queue says %j",
    async (queue, reason) => {
      const { ports, actions } = harness({ queue });
      expect(await run(ports)).toEqual({ status: "failed", reason });
      expect(names(actions)).toEqual([
        "begin_reference_still",
        "cancel_reference_still",
      ]);
      expect(actions[1]![1]).toMatchObject({ operation_id: operation });
    },
  );

  it.each([
    [{ ...waiting(), disposition: "failed" }, "generation_failed"],
    [{ ...waiting(), disposition: "interrupted" }, "generation_failed"],
    [{ ...saved(), image: null }, "output_missing"],
  ] as const)(
    "abandons the run when the host reports %j",
    async (reading, reason) => {
      const { ports, actions } = harness({ readings: [reading] });
      expect(await run(ports)).toEqual({ status: "failed", reason });
      expect(names(actions)).toContain("cancel_reference_still");
    },
  );

  it.each([
    ["a fast run without its LoRA", { ...assets, lora: null }],
    ["an empty model file name", { ...assets, unet: "" }],
  ])("queues nothing and abandons the run for %s", async (_name, wrong) => {
    const { ports, actions, queued } = harness();
    expect(
      await runReferenceStill(
        projection(3),
        wrong,
        ports,
        new AbortController().signal,
      ),
    ).toEqual({ status: "failed", reason: "prompt_refused" });
    expect(queued).toEqual([]);
    expect(names(actions)).toEqual([
      "begin_reference_still",
      "cancel_reference_still",
    ]);
  });

  it("rides out a few unreadable history answers", async () => {
    const { ports } = harness({
      readings: [new Error("unavailable"), new Error("unavailable"), saved()],
    });
    expect((await run(ports)).status).toBe("ready");
  });

  it("gives up when the history stays unreadable", async () => {
    const { ports, actions } = harness({
      readings: [new Error("unavailable")],
    });
    expect(await run(ports)).toEqual({
      status: "failed",
      reason: "history_unavailable",
    });
    expect(names(actions)).toContain("cancel_reference_still");
  });

  it("abandons the run when it is aborted while waiting", async () => {
    const controller = new AbortController();
    const { ports, actions } = harness({
      readings: [waiting()],
      onWait: () => controller.abort(),
    });
    expect(await run(ports, controller.signal)).toEqual({
      status: "cancelled",
    });
    expect(names(actions)).toEqual([
      "begin_reference_still",
      "cancel_reference_still",
    ]);
  });

  it("begins nothing when it is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { ports, actions, queued } = harness();
    expect(await run(ports, controller.signal)).toEqual({
      status: "cancelled",
    });
    expect([actions, queued]).toEqual([[], []]);
  });
});

describe("the saved picture in a prompt's history", () => {
  const image = {
    filename: "still_00001_.png",
    subfolder: "h3-context\\stills\\x",
    type: "output",
  };
  const history = (outputs: unknown, message = "execution_success") => ({
    "prompt-1": {
      status: { completed: true, messages: [[message, {}]] },
      outputs,
    },
  });
  const read = (value: unknown) =>
    decodeComfyPromptHistorySavedImage(value, "prompt-1", "save");

  it("is the one image of the save node, spelled as the host spells it", () => {
    expect(read(history({ save: { images: [image] } }))).toEqual({
      promptId: "prompt-1",
      disposition: "succeeded",
      image: { filename: image.filename, subfolder: image.subfolder },
    });
  });

  it("is not yet there before the host stores the prompt", () => {
    expect(read({}).disposition).toBe("not_yet_observed");
  });

  it.each([
    ["two images", { save: { images: [image, image] } }],
    [
      "a second output node",
      { save: { images: [image] }, other: { images: [image] } },
    ],
    ["another node's image", { other: { images: [image] } }],
    ["a temporary preview", { save: { images: [{ ...image, type: "temp" }] } }],
    ["a video", { save: { images: [image], animated: [true] } }],
    ["no output", {}],
  ])("is refused for %s", (_name, outputs) => {
    expect(read(history(outputs)).image).toBeNull();
  });

  it("carries no picture for a failed prompt", () => {
    const outputs = { save: { images: [image] } };
    expect(read(history(outputs, "execution_error"))).toEqual({
      promptId: "prompt-1",
      disposition: "failed",
      image: null,
    });
  });
});
