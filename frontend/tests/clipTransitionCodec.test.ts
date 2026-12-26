// The transition codec against the server's own examples of every request and answer.
import { describe, expect, it } from "vitest";

import wire from "../../tests/fixtures/clip_transition_wire_v1.json";
import {
  CLIP_TRANSITION_ROUTE,
  clipTransitionRequestBody,
  decodeClipTransitionAnswer,
  type ClipTransitionRequest,
} from "../src/contracts/clipTransitionCodec";

const editor = "authoring-00000000000000000000000000000001";
const operation = "transition-00000000000000000000000000000001";
const clips = { leftClipId: "clip-1", rightClipId: "clip-2" };

const requests: Record<keyof typeof wire.requests, ClipTransitionRequest> = {
  check: { action: "check", ...clips },
  begin: {
    action: "begin",
    ...clips,
    movement: "whip_pan",
    firstDescription: "a lighthouse on a cliff at dusk",
    secondDescription: "a quiet forest path in morning fog",
    fastGeneration: true,
    steps: 8,
  },
  begin_keep_going: {
    action: "begin",
    ...clips,
    movement: "keep_going",
    firstDescription: null,
    secondDescription: null,
    fastGeneration: false,
    steps: 30,
  },
  complete: {
    action: "complete",
    operationId: operation,
    attempt: 1,
    output: wire.requests.complete.output,
  },
  complete_without_output: {
    action: "complete",
    operationId: operation,
    attempt: 2,
    output: null,
  },
  cancel: { action: "cancel", operationId: operation },
};

describe("the generated transition's wire", () => {
  it("names the server's route", () => {
    expect(CLIP_TRANSITION_ROUTE).toBe(wire.route);
  });

  it.each(Object.keys(requests) as (keyof typeof requests)[])(
    "writes the %s request as the server reads it",
    (name) => {
      expect(
        JSON.parse(clipTransitionRequestBody(editor, requests[name])),
      ).toEqual(wire.requests[name]);
    },
  );

  it.each(Object.keys(wire.answers) as (keyof typeof wire.answers)[])(
    "reads the %s answer",
    (name) => {
      const answer = decodeClipTransitionAnswer(wire.answers[name]);
      expect(answer.outcome).toBe(wire.answers[name].outcome);
    },
  );

  it("reads a run member by member", () => {
    const answer = decodeClipTransitionAnswer(wire.answers.run);
    if (answer.outcome !== "run") throw new Error(answer.outcome);
    const sent = wire.answers.run.run;
    expect(answer.run).toMatchObject({
      operationId: sent.operation_id,
      attempt: sent.try,
      outputPrefix: sent.output_prefix,
      noiseSeed: sent.noise_seed,
      left: { handle: sent.left.handle, hasSound: true },
      right: { handle: sent.right.handle, hasSound: false },
      captureHandle: sent.capture_handle,
    });
  });

  it("refuses an answer with a member more, a member less or a foreign value", () => {
    const eligible = wire.answers.eligible;
    const { other, ...less } = eligible;
    const run = wire.answers.run;
    const foreign = [
      { ...eligible, path: "x" },
      less,
      { ...eligible, other: "busy" },
      { ...eligible, schema: "h3.context.clip_transition.answer.v2" },
      { ...eligible, outcome: "placed" },
      { ...wire.answers.refused, code: "No such code" },
      { ...run, run: { ...run.run, try: 3 } },
      { ...run, run: { ...run.run, capture_handle: "sch_short" } },
      [],
      null,
    ];
    for (const value of foreign)
      expect(() => decodeClipTransitionAnswer(value)).toThrow(
        "clip_transition_answer_invalid",
      );
    expect(other).toBe("none");
  });
});
