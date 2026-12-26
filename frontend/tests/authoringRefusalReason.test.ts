import { describe, expect, it, vi } from "vitest";

import vocabulary from "../../tests/fixtures/authoring_refusal_vocabulary_v1.json";
import {
  AUTHORING_REFUSAL_CODES,
  AUTHORING_REFUSAL_FALLBACK,
  AUTHORING_REFUSAL_SCHEMA,
  decodeAuthoringRefusal,
} from "../src/contracts/authoringWorkbenchCodec";
import {
  AuthoringClientError,
  createAuthoringActionClient,
} from "../src/host/authoringActions";

function body(code: string): Record<string, unknown> {
  return { schema: AUTHORING_REFUSAL_SCHEMA, code };
}

function refusedWith(status: number, reply: () => Promise<unknown>) {
  const client = createAuthoringActionClient({
    fetchApi: vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: reply,
    })),
  });
  return client.send("req-1", "read_snap", { workspace_handle: "w" } as never);
}

async function thrown(
  status: number,
  reply: () => Promise<unknown>,
): Promise<AuthoringClientError> {
  try {
    await refusedWith(status, reply);
  } catch (error) {
    if (error instanceof AuthoringClientError) return error;
    throw error;
  }
  throw new Error("expected the request to be refused");
}

describe("the refusal vocabulary", () => {
  it("equals the committed fixture the route test writes", () => {
    expect(AUTHORING_REFUSAL_SCHEMA).toBe(vocabulary.schema);
    expect(AUTHORING_REFUSAL_FALLBACK).toBe(vocabulary.fallback);
    expect([...AUTHORING_REFUSAL_CODES].sort()).toEqual(vocabulary.codes);
    expect(new Set(AUTHORING_REFUSAL_CODES).size).toBe(
      AUTHORING_REFUSAL_CODES.length,
    );
  });
});

describe("decoding a refusal body", () => {
  it("returns every closed code and nothing else", () => {
    for (const code of vocabulary.codes)
      expect(decodeAuthoringRefusal(body(code))).toBe(code);
  });

  it.each([
    ["an unknown code", body("not_a_member")],
    ["a wrong schema", { schema: "h3.other.v1", code: "capacity" }],
    ["an extra key", { ...body("capacity"), detail: "x" }],
    ["a missing key", { schema: AUTHORING_REFUSAL_SCHEMA }],
    ["a non-string code", body(3 as unknown as string)],
    ["an array", [body("capacity")]],
    ["null", null],
    ["a string", "capacity"],
    ["undefined", undefined],
  ])("leaves %s undefined", (_name, value) => {
    expect(decodeAuthoringRefusal(value)).toBeUndefined();
  });

  it("leaves a body over 128 bytes undefined even with a valid code", () => {
    // A closed code never reaches 128 bytes in the canonical body, so widen the serialization.
    const wide = {
      ...body("capacity"),
      toJSON: () => ({ pad: "x".repeat(200) }),
    };
    Object.defineProperty(wide, "toJSON", { enumerable: false });
    expect(decodeAuthoringRefusal(wide)).toBeUndefined();
  });
});

describe("a refused request on the action client", () => {
  it.each([
    [400, "invalid_action"],
    [404, "workspace_unavailable"],
    [410, "workspace_gone"],
    [422, "action_rejected"],
    [429, "workspace_capacity"],
    [500, "internal_failure"],
    [408, "internal_failure"],
    [423, "internal_failure"],
  ])("keeps the status and its own code on %i", async (status, code) => {
    const error = await thrown(status, async () => body("timed_out"));
    expect(error.status).toBe(status);
    expect(error.code).toBe(code);
    expect(error.refusal).toBe("timed_out");
  });

  it("carries every closed code as the refusal", async () => {
    for (const code of vocabulary.codes) {
      const error = await thrown(422, async () => body(code));
      expect(error.code).toBe("action_rejected");
      expect(error.refusal).toBe(code);
    }
  });

  it.each([
    ["an empty body", async () => undefined],
    [
      "a body that cannot be parsed",
      async () => Promise.reject(new SyntaxError("x")),
    ],
    ["an unknown code", async () => body("not_a_member")],
    ["a wrong schema", async () => ({ schema: "x", code: "capacity" })],
    ["an extra key", async () => ({ ...body("capacity"), extra: 1 })],
  ])(
    "leaves the refusal undefined for %s and never throws another error",
    async (_n, reply) => {
      const error = await thrown(422, reply);
      expect(error.code).toBe("action_rejected");
      expect(error.status).toBe(422);
      expect(error.refusal).toBeUndefined();
    },
  );

  it("does not read a body for a refused request more than once", async () => {
    const reply = vi.fn(async () => body("capacity"));
    await thrown(429, reply);
    expect(reply).toHaveBeenCalledTimes(1);
  });
});
