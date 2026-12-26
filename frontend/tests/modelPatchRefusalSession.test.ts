import { describe, expect, it, vi } from "vitest";

import { plainReason } from "../src/components/plainReasons";
import type { ManagedSerialSequenceStartIntent } from "../src/host/managedSequence";
import { ModelPatchRefusal } from "../src/host/templateModelPatches";
import { createManagedSerialSession } from "../src/lifecycle/managedSerialSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
const intent: ManagedSerialSequenceStartIntent = {
  authorization: {
    workspace_handle: `pw_${"w".repeat(40)}`,
    expected_workspace_revision: 1,
    expected_workspace_fingerprint: fp("1"),
    expected_plan_fingerprint: fp("2"),
    generation_plan_fingerprint: fp("3"),
    compiler_fingerprint: fp("4"),
    host_capability_fingerprint: fp("5"),
    generation_acceleration: {
      image_to_video: { mode: "lightning" as const, steps: 6 },
    },
    explicit_intent: "generate_approved_sequence",
  },
  qualificationFingerprint: fp("6"),
  segmentIds: ["segment.1"],
};

function subject(send: () => Promise<never>) {
  const runtime = {
    session: createShellSession(),
    deps: {
      managedSequenceClient: { send: vi.fn(send), read: vi.fn() },
      sequenceCoordinator: { send: vi.fn() },
      managedSequenceReattachStore: {
        read: vi.fn(() => undefined),
        replace: vi.fn(() => true),
        clear: vi.fn(),
      },
      comfyPromptHistoryClient: { read: vi.fn() },
    },
    actions: {},
  } as unknown as ShellRuntime;
  return {
    serial: createManagedSerialSession(runtime, vi.fn()),
    bindings: { resolveChild: vi.fn() },
  };
}

// A segment that cannot honour a carried model patch refuses with its own code. The serial session
// used to turn every typed refusal outside a short list into the generic failure, which would have
// shown the user a sentence about something else.
describe("a segment-time model patch refusal in the serial session", () => {
  it.each([
    "canvas_model_patch_duplicate",
    "canvas_model_patch_file_unavailable",
  ] as const)("keeps %s as the session's failure", async (code) => {
    const ctx = subject(async () => {
      throw new ModelPatchRefusal(code);
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toMatchObject({ refusal: code });
    const snapshot = ctx.serial.managedSerialSequenceSnapshot();

    expect(snapshot.failure).toBe(code);
    expect(snapshot.failure).not.toBe("managed_sequence_failed");
    for (const locale of ["en", "zh-TW", "zh-CN"] as const) {
      const visible = plainReason(locale, "sequence", snapshot.failure);

      expect(visible).not.toBe(
        plainReason(locale, "sequence", "managed_sequence_failed"),
      );
      expect(visible).not.toContain(code);
    }
  });

  it("leaves every other error to the generic mapping", async () => {
    const ctx = subject(async () => {
      throw new Error("network");
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toThrow();

    expect(ctx.serial.managedSerialSequenceSnapshot().failure).toBe(
      "managed_sequence_failed",
    );
  });

  it("says nothing in the file sentence about what was or was not generated", () => {
    for (const locale of ["en", "zh-TW", "zh-CN"] as const) {
      const sentence = plainReason(
        locale,
        "sequence",
        "canvas_model_patch_file_unavailable",
      );

      expect(sentence).not.toMatch(
        /nothing was generated|沒有產生任何內容|没有生成任何内容/,
      );
    }
  });
});
