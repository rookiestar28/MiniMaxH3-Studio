import { describe, expect, it, vi } from "vitest";

import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import { AppModeError } from "../src/host/appModeError";
import { validatePreparedMediaFailurePayload } from "../src/host/managedSequenceClient";
import { mediaFailureCode } from "../src/host/managedSequenceAuthority";
import { sequenceDiagnosticFailure } from "../src/host/managedSequenceDiagnostics";
import type { ManagedSerialSequenceStartIntent } from "../src/host/managedSequence";
import { createManagedSerialSession } from "../src/lifecycle/managedSerialSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

/**
 * A segment's start can raise any closed `AppModeError` code. Each one reaches the panel under its
 * own name and its own sentence in every locale; only a code outside the closed set shows the
 * generic failure. Nothing here changes what the backend is sent.
 *
 * The census of where each code is thrown is in the implementation record. A `TemplateSpliceError`
 * never reaches the panel as such: the route turns it into `incompatible_seam`, pinned in
 * `templateModelPatchIds.test.ts` on a served template the writer really refuses.
 */

/** Exhaustive over the union: a code added to `AppModeError` stops this file from compiling. */
const APP_MODE_CODES = {
  incompatible_seam: true,
  incompatible_graph: true,
  dirty_graph: true,
  invalid_request: true,
  reference_capacity_exceeded: true,
  fast_generation_child_mismatch: true,
  compile_failed: true,
  queue_failed: true,
  sequence_media_changed: true,
  sequence_media_unavailable: true,
  film_storage_full: true,
  execution_failed: true,
  execution_interrupted: true,
  ambiguous_host_ownership: true,
  cancelled: true,
  stale_graph: true,
  rollback_failed: true,
} as const satisfies Record<AppModeError["code"], true>;
const CODES = Object.keys(APP_MODE_CODES) as AppModeError["code"][];

/** The codes the serial session already named before this repair; the rest are the new names. */
const ALREADY_NAMED: readonly AppModeError["code"][] = [
  "compile_failed",
  "sequence_media_changed",
  "sequence_media_unavailable",
];
const NEWLY_NAMED = CODES.filter((code) => !ALREADY_NAMED.includes(code));

const LOCALES = ["en", "zh-TW", "zh-CN"] as const;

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

async function failureOf(error: unknown): Promise<string | null> {
  const ctx = subject(async () => {
    throw error;
  });
  await expect(
    ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
  ).rejects.toBeDefined();
  return ctx.serial.managedSerialSequenceSnapshot().failure;
}

describe("every closed AppModeError code a segment's start can raise keeps its own name", () => {
  it.each(CODES)(
    "%s reaches the session's failure under its own name",
    async (code) => {
      const failure = await failureOf(new AppModeError(code, "synthetic"));

      expect(failure).toBe(code);
      expect(failure).not.toBe("managed_sequence_failed");
      expect(sequenceDiagnosticFailure(failure)).toBe(code);
    },
  );

  it.each(CODES)(
    "%s carries no detail text into the snapshot",
    async (code) => {
      const original = new AppModeError(code, "synthetic detail text");
      const ctx = subject(async () => {
        throw original;
      });
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toBe(original);

      expect(
        JSON.stringify(ctx.serial.managedSerialSequenceSnapshot()),
      ).not.toContain(original.message);
    },
  );

  it.each(CODES)("%s has its own sentence in every locale", (code) => {
    for (const locale of LOCALES) {
      const own = PLAIN_REASON_TABLES[locale].sequence.codes[code];
      const generic = plainReason(
        locale,
        "sequence",
        "managed_sequence_failed",
      );

      expect(own, `${locale} ${code}`).toBeTruthy();
      expect(plainReason(locale, "sequence", code)).toBe(own);
      expect(own).not.toBe(generic);
    }
  });

  it("names the fourteen codes that used to show the generic failure", () => {
    expect(NEWLY_NAMED).toHaveLength(14);
  });

  it("a canvas model patch refusal keeps its own code, ahead of the AppModeError rule", async () => {
    const { ModelPatchRefusal } =
      await import("../src/host/templateModelPatches");

    expect(
      await failureOf(new ModelPatchRefusal("canvas_model_patch_duplicate")),
    ).toBe("canvas_model_patch_duplicate");
  });
});

describe("the sentences name no internal state", () => {
  const FORBIDDEN: readonly [string, RegExp][] = [
    ["a code name", /[a-z]+_[a-z]+/],
    ["a placeholder", /[{}]/],
    ["a file name", /\.(json|safetensors|ts|py|js)\b/i],
    ["a template or node name", /video_minimax|MiniMaxH3|LoraLoader/i],
    ["an internal word", /\b(seam|fingerprint|authority|AppMode|App Mode)\b/i],
    ["a bare number", /\b\d{3,}\b/],
  ];

  it.each(NEWLY_NAMED)("%s, in every locale", (code) => {
    for (const locale of LOCALES) {
      const sentence = PLAIN_REASON_TABLES[locale].sequence.codes[code]!;

      expect(sentence.trim().length, `${locale} ${code}`).toBeGreaterThan(10);
      for (const [what, pattern] of FORBIDDEN)
        expect(sentence, `${locale} ${code}: ${what}`).not.toMatch(pattern);
    }
  });

  it("says the film was stopped when the person cancelled, and not that anything failed", () => {
    expect(plainReason("en", "sequence", "cancelled")).toMatch(/stopped/i);
    expect(plainReason("en", "sequence", "cancelled")).not.toMatch(
      /fail|error|refus/i,
    );
    expect(plainReason("zh-TW", "sequence", "cancelled")).toContain("停止");
    expect(plainReason("zh-CN", "sequence", "cancelled")).toContain("停止");
  });
});

describe("what the backend is sent does not change", () => {
  it.each(CODES)("%s sends no failure code with a prepared child", (code) => {
    const sent = mediaFailureCode(new AppModeError(code, "synthetic"));

    expect(sent).toBe(
      code === "sequence_media_changed" || code === "sequence_media_unavailable"
        ? code
        : undefined,
    );
  });

  it.each(NEWLY_NAMED)(
    "%s is refused as a prepared failure code on the wire",
    (code) => {
      const payload = {
        parent_sequence_id: "sequence.1",
        expected_revision: 1,
        authorization_fingerprint: fp("a"),
        segment_id: "segment.1",
        eligible_execution_fingerprint: fp("b"),
        failure_fingerprint: fp("c"),
        failure_code: code,
      };

      expect(() => validatePreparedMediaFailurePayload(payload)).toThrow();
    },
  );
});

describe("the unknown fallback stays", () => {
  it.each([
    ["a plain Error", () => new Error("network")],
    ["a thrown string", () => "refused"],
    [
      "an AppModeError with a code outside the union",
      () => new AppModeError("not_a_code" as never, "synthetic"),
    ],
  ])("%s shows the generic failure", async (_name, make) => {
    const failure = await failureOf(make());

    expect(failure).toBe("managed_sequence_failed");
    for (const locale of LOCALES)
      expect(plainReason(locale, "sequence", failure)).toBe(
        PLAIN_REASON_TABLES[locale].sequence.fallback,
      );
  });
});
