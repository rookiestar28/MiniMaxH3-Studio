// The two host-facing ports of the still's run: the queue and the pause between history reads.
import { describe, expect, it, vi } from "vitest";
import {
  pauseUnlessAborted,
  queueReferenceStill,
} from "../src/host/referenceStillPorts";
import { contentFreeBootstrapWorkflow } from "../src/host/appModeContract";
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

  it("queues a well-formed, content-free workflow that wrappers can write into", async () => {
    const queuePrompt = vi.fn(async () => ACCEPTED);
    await queueReferenceStill({ queuePrompt }, prompt);
    const [, envelope] = queuePrompt.mock.calls[0] as unknown as [
      number,
      { output: unknown; workflow: Record<string, unknown> },
    ];
    expect(Object.keys(envelope)).toEqual(["output", "workflow"]);
    expect(Array.isArray(envelope.workflow.nodes)).toBe(true);
    expect(Array.isArray(envelope.workflow.links)).toBe(true);
    expect(envelope.workflow).toEqual(contentFreeBootstrapWorkflow());
    expect(Object.keys(envelope.workflow)).toEqual(
      Object.keys(contentFreeBootstrapWorkflow()),
    );
    // None of the keys of a canvas serialization rides with it.
    for (const key of ["id", "revision", "definitions", "subgraphs"])
      expect(Object.hasOwn(envelope.workflow, key)).toBe(false);
    expect(envelope.workflow.nodes).toEqual([]);
  });

  it("queues a fresh workflow per call, so a wrapper's write never reaches the next still", async () => {
    const keysOnArrival: string[][] = [];
    const queuePrompt = vi.fn(
      async (_number: number, envelope: { workflow: unknown }) => {
        const workflow = envelope.workflow as Record<string, unknown>;
        keysOnArrival.push(Object.keys(workflow));
        // A co-installed queue wrapper writes into the object it is handed.
        workflow.widget_idx_map = {};
        return ACCEPTED;
      },
    );
    await queueReferenceStill({ queuePrompt }, prompt);
    await queueReferenceStill({ queuePrompt }, prompt);
    const [first, second] = queuePrompt.mock.calls.map(
      (call) => call[1].workflow as Record<string, unknown>,
    );
    expect(first).not.toBe(second);
    expect(first!.nodes).not.toBe(second!.nodes);
    // Both arrived as the content-free graph: the first call's write did not survive into the
    // object the second call was handed.
    const expectedKeys = Object.keys(contentFreeBootstrapWorkflow());
    expect(keysOnArrival).toEqual([expectedKeys, expectedKeys]);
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
