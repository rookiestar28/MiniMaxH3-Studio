/**
 * The pin flag reaches the frame-media checks through both of their callers, and its default keeps
 * every caller that does not pass it on today's behaviour.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  matches: vi.fn((..._args: unknown[]) => true),
  observe: vi.fn(async (..._args: unknown[]) => ({})),
}));

vi.mock("../src/host/preparedSequenceAdmission", async (original) => ({
  ...(await original<object>()),
  matchesPreparedSequenceMedia: spies.matches,
}));
vi.mock("../src/host/preparedSequenceObservation", async (original) => ({
  ...(await original<object>()),
  observePreparedSequenceMedia: spies.observe,
}));

import {
  auditOverrideNodeType,
  imageGenerationNodeType,
  requestNodeType,
  type AppModeCompiledPrompt,
  type AppModeStartOptions,
} from "../src/host/appModeContract";
import { compiledPromptMatchesRequestedRoute } from "../src/host/appModeExistingRoute";
import { observeManagedAppModeSources } from "../src/host/appModeSourceObservation";
import { floatPrimitiveNodeType } from "../src/host/appModeTemplateSources";
import type { ProductionCanonicalLowering } from "../src/host/appMode";
import type { PreparedContinuationFields } from "../src/host/managedPreparedContextContract";
import { CAPTURE_HANDLE, CONSUME_HANDLE } from "./support/continuationFixtures";
import { preparedSequenceMediaFixture } from "./support/preparedSequenceMediaFixture";

const join = (pinned: boolean): PreparedContinuationFields => ({
  join_policy: pinned ? "continuation_v1" : "cut",
  route: "r_g_l",
  pin_frames: pinned ? 39 : 0,
  head_trim_frames: pinned ? 39 : 0,
  generated_frames: pinned ? 192 : 158,
  expected_frames: pinned ? 153 : 158,
  pin_guide: pinned ? "continuation_pin" : null,
  capture_handle: CAPTURE_HANDLE,
  consume_handle: pinned ? CONSUME_HANDLE : null,
});

const lastOf = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.at(-1)!.at(-1);

beforeEach(() => {
  spies.matches.mockClear();
  spies.observe.mockClear();
});

describe("the pin flag at the compiled route check", () => {
  const { inputs, prepared } = preparedSequenceMediaFixture(
    "l2va",
    "l2va",
    false,
  );
  const lowering = {
    schema: "h3.context.production_canonical_lowering.v2",
    canonicalPrompt: inputs.user_intent,
    baseReportFingerprint: "sha256:" + "7".repeat(64),
    baseReportRevision: 0,
    overrideRevision: 1,
    reason: "Materialize approved Production segment prompt",
    taskMode: "l2va",
    bindingRoles: ["last_frame"],
  } as unknown as ProductionCanonicalLowering;
  const compiled: AppModeCompiledPrompt = {
    output: {
      "1": {
        class_type: requestNodeType,
        inputs: {
          task_mode: "l2va",
          user_intent: inputs.user_intent,
          duration_seconds: ["2", 0],
        },
      },
      "2": {
        class_type: floatPrimitiveNodeType,
        inputs: { value: inputs.duration_milliseconds / 1000 },
      },
      "3": { class_type: imageGenerationNodeType, inputs: {} },
      "4": {
        class_type: auditOverrideNodeType,
        inputs: {
          base_report_fingerprint: lowering.baseReportFingerprint,
          revision: lowering.overrideRevision,
          reason: lowering.reason,
          prompt_text: lowering.canonicalPrompt,
        },
      },
    },
    workflow: {},
  };
  const check = (...pinned: [] | [boolean]) =>
    compiledPromptMatchesRequestedRoute(
      compiled,
      inputs,
      "prepared",
      { lastFrame: 9 } as never,
      undefined,
      lowering,
      false,
      prepared,
      ...pinned,
    );

  it.each([true, false])("passes %s on to the frame-media check", (pinned) => {
    expect(check(pinned)).toBe(true);
    expect(spies.matches).toHaveBeenCalledOnce();
    expect(lastOf(spies.matches)).toBe(pinned);
  });

  it("defaults to false for a caller that does not pass it", () => {
    expect(check()).toBe(true);
    expect(lastOf(spies.matches)).toBe(false);
  });
});

describe("the pin flag at the source observation", () => {
  const { inputs, prepared } = preparedSequenceMediaFixture(
    "l2va",
    "l2va",
    false,
  );
  const observeWith = (options: Partial<AppModeStartOptions>) =>
    observeManagedAppModeSources(
      inputs,
      {
        preparedSequenceMedia: prepared,
        observeSourceIdentity: vi.fn(),
        ...options,
      } as AppModeStartOptions,
      "new",
      {},
      { output: {}, workflow: {} },
      { lastFrame: 9 } as never,
      3,
      () => ({}),
    );

  it.each([true, false])(
    "derives it from the slot's join (pinned: %s)",
    async (pinned) => {
      await observeWith({ preparedContinuation: join(pinned) });
      expect(spies.observe).toHaveBeenCalledOnce();
      expect(lastOf(spies.observe)).toBe(pinned);
    },
  );

  it("is false for a slot without a join", async () => {
    await observeWith({});
    expect(lastOf(spies.observe)).toBe(false);
  });
});
