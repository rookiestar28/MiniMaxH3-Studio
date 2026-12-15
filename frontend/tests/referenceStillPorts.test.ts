// The two host-facing ports of the still's run: the queue and the pause between history reads.
import { describe, expect, it, vi } from "vitest";
import {
  pauseUnlessAborted,
  queueReferenceStill,
} from "../src/host/referenceStillPorts";
import { buildReferenceStillPrompt } from "../src/host/referenceStillGraph";
import members from "../../tests/fixtures/reference_still_members_v1.json";

const assets = {
  unet: "u.safetensors",
  textEncoder: "t.safetensors",
  videoVae: "v.safetensors",
  lora: "l.safetensors",
};
const prompt = buildReferenceStillPrompt(members.still_run, assets);
const ACCEPTED = {
  prompt_id: "12345678-1234-4234-8234-123456789abc",
  number: 3,
  node_errors: {},
};

describe("queueReferenceStill", () => {
  it("queues the graph alone, as the host's own envelope", async () => {
    const queuePrompt = vi.fn(async () => ACCEPTED);
    const result = await queueReferenceStill({ queuePrompt }, prompt);
    expect(result).toEqual({
      status: "accepted",
      promptId: ACCEPTED.prompt_id,
    });
    expect(queuePrompt).toHaveBeenCalledTimes(1);
    const [number, envelope] = queuePrompt.mock.calls[0] as unknown as [
      number,
      { output: unknown; workflow: unknown },
    ];
    expect(number).toBe(-1);
    expect(envelope.output).toEqual(prompt);
    expect(Object.keys(envelope).sort()).toEqual(["output", "workflow"]);
  });

  it("is rejected when the host refuses the graph with its own 400", async () => {
    const queuePrompt = vi.fn(async () => {
      throw Object.assign(new Error("bad"), {
        status: 400,
        response: {
          error: { type: "prompt_outputs_failed_validation" },
          node_errors: {},
        },
      });
    });
    expect(await queueReferenceStill({ queuePrompt }, prompt)).toEqual({
      status: "rejected",
    });
  });

  it.each([
    ["an unreadable answer", async () => ({ nonsense: true })],
    [
      "a throw the host did not classify",
      async () => {
        throw new Error("network");
      },
    ],
  ])(
    "is unknown after %s: the host may hold the prompt",
    async (_name, queuePrompt) => {
      expect(await queueReferenceStill({ queuePrompt }, prompt)).toEqual({
        status: "unknown",
      });
    },
  );

  it("is rejected, with nothing queued, when the host has no queue", async () => {
    expect(await queueReferenceStill({}, prompt)).toEqual({
      status: "rejected",
    });
  });
});

describe("pauseUnlessAborted", () => {
  it("returns after the pause, and at once when aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const waited = pauseUnlessAborted(controller.signal, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waited).resolves.toBeUndefined();
    const second = pauseUnlessAborted(controller.signal, 60_000);
    controller.abort();
    await expect(second).resolves.toBeUndefined();
    await expect(
      pauseUnlessAborted(controller.signal, 60_000),
    ).resolves.toBeUndefined();
    vi.useRealTimers();
  });
});
