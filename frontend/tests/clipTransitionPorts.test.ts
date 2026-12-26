// The route client and the runner's ports: what an answer means, and what is never adopted.
import { describe, expect, it, vi } from "vitest";

import wire from "../../tests/fixtures/clip_transition_wire_v1.json";
import { decodeClipTransitionAnswer } from "../src/contracts/clipTransitionCodec";
import type { ClipTransitionAssetSelection } from "../src/host/clipTransitionAssets";
import { createClipTransitionSend } from "../src/host/clipTransitionClient";
import {
  createClipTransitionPorts,
  type ClipTransitionPortDeps,
} from "../src/host/clipTransitionPorts";

const editor = "authoring-00000000000000000000000000000001";
const decoded = decodeClipTransitionAnswer(wire.answers.run);
if (decoded.outcome !== "run") throw new Error(decoded.outcome);
const run = decoded.run;
const assets = {
  unet: "unet.safetensors",
  textEncoder: "text.safetensors",
  videoVae: "video-vae.safetensors",
  audioVae: "audio-vae.safetensors",
  lora: "turbo.safetensors",
};
const selection: ClipTransitionAssetSelection = {
  assets,
  bindingFingerprint: "bound",
};

const reply = (status: number, body: unknown) => async () => ({
  status,
  json: async () => body,
});

function ports(overrides: Partial<ClipTransitionPortDeps> = {}) {
  return createClipTransitionPorts({
    editorHandle: editor,
    send: createClipTransitionSend(reply(200, wire.answers.placed)),
    selectAssets: async () => selection,
    boundFingerprint: "bound",
    queue: async () => ({ status: "rejected" }),
    readSavedVideos: async () => {
      throw new Error("not read");
    },
    inQueue: async () => false,
    wait: async () => undefined,
    now: () => 0,
    ...overrides,
  });
}

describe("the transition's route", () => {
  it("posts the request to the route and reads the answer", async () => {
    const fetchApi = vi.fn(reply(200, wire.answers.eligible));
    const answer = await createClipTransitionSend(fetchApi)(editor, {
      action: "check",
      leftClipId: "clip-1",
      rightClipId: "clip-2",
    });
    expect(answer.outcome).toBe("eligible");
    const [path, init] = fetchApi.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(path).toBe(wire.route);
    expect(JSON.parse(init.body as string)).toEqual(wire.requests.check);
  });

  const cancel = (status: number, body: unknown) =>
    createClipTransitionSend(reply(status, body))(editor, {
      action: "cancel",
      operationId: wire.answers.cancelled.operation_id,
    });

  it("takes a refusal as an answer, whatever its status", async () => {
    await expect(cancel(423, wire.answers.refused)).resolves.toEqual({
      outcome: "refused",
      code: "workspace_busy",
    });
  });

  it("throws only where the reply says nothing about the request", async () => {
    await expect(cancel(502, { page: "bad gateway" })).rejects.toThrow(
      "clip_transition_transport",
    );
    await expect(
      createClipTransitionSend(async () => {
        throw new TypeError("offline");
      })(editor, {
        action: "cancel",
        operationId: wire.answers.cancelled.operation_id,
      }),
    ).rejects.toThrow("clip_transition_transport");
  });

  it("adopts nothing from an answer that cannot be read or contradicts its status", async () => {
    const invalid = { outcome: "refused", code: "internal_invariant" };
    await expect(cancel(200, { outcome: "cancelled" })).resolves.toEqual(
      invalid,
    );
    await expect(cancel(200, wire.answers.refused)).resolves.toEqual(invalid);
    await expect(cancel(409, wire.answers.cancelled)).resolves.toEqual(invalid);
  });
});

describe("the transition's ports", () => {
  it("builds the graph with the files of begin, and not with others", async () => {
    const prepared = await ports().prepare(run);
    expect(prepared.ok && prepared.prompt.save).toBeDefined();
    await expect(
      ports({ boundFingerprint: "other" }).prepare(run),
    ).resolves.toEqual({ ok: false, reason: "files_changed" });
    await expect(
      ports({
        selectAssets: async () => ({ missing: ["audio_vae"] }),
      }).prepare(run),
    ).resolves.toEqual({ ok: false, reason: "files_changed" });
    await expect(
      ports({
        selectAssets: async () => ({
          assets: { ...assets, lora: null },
          bindingFingerprint: "bound",
        }),
      }).prepare(run),
    ).resolves.toEqual({ ok: false, reason: "prompt_refused" });
  });

  it("reads the video the graph's own sink saved", async () => {
    const artifact = (outputNodeId: string) => ({
      promptId: "p",
      outputNodeId,
      locator: {
        filename: `${outputNodeId}.mp4`,
        subfolder: "h3_clip_transition",
        type: "output" as const,
      },
    });
    const read = await ports({
      readSavedVideos: async () => ({
        promptId: "p",
        disposition: "succeeded",
        artifacts: [artifact("9"), artifact("save")],
      }),
    }).readOutput("p", new AbortController().signal);
    expect(read).toEqual({
      disposition: "succeeded",
      video: { filename: "save.mp4", subfolder: "h3_clip_transition" },
    });
  });

  const complete = (body: unknown, status = 200) =>
    ports({ send: createClipTransitionSend(reply(status, body)) }).complete(
      run,
      null,
    );

  it("reads every answer to complete", async () => {
    await expect(complete(wire.answers.placed)).resolves.toEqual({
      ok: true,
      answer: { status: "placed", connects: true, retained: "off" },
    });
    await expect(complete(wire.answers.not_placed)).resolves.toEqual({
      ok: true,
      answer: { status: "not_placed", reason: "cut_changed", retained: "kept" },
    });
    await expect(complete(wire.answers.ended)).resolves.toEqual({
      ok: true,
      answer: { status: "nothing" },
    });
    await expect(complete(wire.answers.refused, 423)).resolves.toEqual({
      ok: false,
      refusal: "workspace_busy",
    });
    const second = {
      ...wire.answers.run,
      run: { ...wire.answers.run.run, try: 2 },
    };
    await expect(complete(second)).resolves.toMatchObject({
      ok: true,
      answer: { status: "again", run: { attempt: 2 } },
    });
  });

  it("takes nothing from another operation, a repeated first try or a foreign outcome", async () => {
    const unknown = { ok: false, refusal: "internal_invariant" };
    const other = "transition-00000000000000000000000000000002";
    for (const body of [
      { ...wire.answers.placed, operation_id: other },
      { ...wire.answers.ended, operation_id: other },
      wire.answers.run,
      wire.answers.eligible,
      wire.answers.cancelled,
    ])
      await expect(complete(body)).resolves.toEqual(unknown);
  });
});
