import { describe, expect, it } from "vitest";

import { MAX_QUEUE_BYTES, promptIsQueued } from "../src/host/comfyPromptQueue";

const item = (id: string) => [1, id, {}, {}, []];

const ask = (body: string | null, init: ResponseInit = {}) =>
  promptIsQueued(
    async () => new Response(body, init),
    "mine",
    new AbortController().signal,
  );

const queue = (running: unknown, pending: unknown) =>
  ask(JSON.stringify({ queue_running: running, queue_pending: pending }));

describe("whether ComfyUI's queue holds a prompt", () => {
  it("finds it running or pending", async () => {
    expect(await queue([item("mine")], [])).toBe(true);
    expect(await queue([], [item("other"), item("mine")])).toBe(true);
  });

  it("says it is gone only from a queue read whole without it", async () => {
    expect(await queue([], [])).toBe(false);
    expect(await queue([item("other")], [item("another")])).toBe(false);
  });

  it.each([
    ["the route refuses", () => ask("{}", { status: 500 })],
    ["the answer is not JSON", () => ask("<html>")],
    ["a list is missing", () => queue([], undefined)],
    ["an item has another shape", () => queue([{ id: "x" }], [])],
    ["there is no body", () => ask(null)],
    [
      "the answer is declared too large",
      () =>
        ask("{}", {
          headers: { "content-length": String(MAX_QUEUE_BYTES + 1) },
        }),
    ],
    [
      "the request fails",
      () =>
        promptIsQueued(
          async () => {
            throw new Error("offline");
          },
          "mine",
          new AbortController().signal,
        ),
    ],
  ])("assumes it is held when %s", async (_name, run) => {
    expect(await run()).toBe(true);
  });
});
