/**
 * The step-count words, checked together: every key exists in the three locales with the same
 * placeholders, and no status line reaches the screen with an unfilled one.
 *
 * The words and the code that fills them live in different modules, and a placeholder added to a
 * string is invisible to the type check: a render site that does not substitute it shows braces.
 */
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { H3Sidebar, initialAppModeDraft } from "../src/components/H3Sidebar";
import { modelFilesCopy } from "../src/components/ModelFilesSection";
import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import { SettingsPage } from "../src/components/SettingsPage";
import {
  type Locale,
  SUPPORTED_LOCALES,
  sidebarCopy,
} from "../src/i18n/catalog";
import { initialNleSequenceState } from "../src/state/nleWorkspaceState";
import { initialShellState } from "../src/state/shellState";
import { bindingFixture, expandedState } from "./support/nleWorkspaceBinding";

afterEach(cleanup);

const NORMAL = 23;
const ACCELERATED = 7;

function settingsCard(locale: Locale): { hint: string; steps: string } {
  const { container, unmount } = render(
    createElement(SettingsPage, {
      locale,
      snapshot: { status: "ready", value: "auto", pending: false },
      onWrite: () => undefined,
      fastGeneration: {
        status: "ready",
        enabled: true,
        steps: ACCELERATED,
        pending: false,
        stepSettings: {
          fastGeneration: true,
          normalSteps: NORMAL,
          lightningSteps: {
            image_to_video: ACCELERATED,
            reference_to_video: ACCELERATED,
          },
        },
      },
    }),
  );
  const hint = container.querySelector(
    "#h3-fast-generation-hint",
  )!.textContent!;
  const steps = container.querySelector(
    'label[for="h3-normal-steps"]',
  )!.textContent!;
  unmount();
  return { hint, steps };
}

/** Every user-facing string that names a step count, keyed so a gap names itself. */
function stepCountStrings(locale: Locale): Record<string, string> {
  const sidebar = sidebarCopy(locale);
  const models = modelFilesCopy[locale];
  const card = settingsCard(locale);
  const { groupName, ...line } = sidebar.fastGeneration;
  return {
    "line.on": line.on,
    "line.off": line.off,
    "line.unavailable": line.unavailable,
    "line.unavailableTemplate": line.unavailableTemplate,
    "line.group.image_to_video": groupName.image_to_video,
    "line.group.reference_to_video": groupName.reference_to_video,
    "intent.stepsAccelerated": sidebar.stepsAccelerated,
    "intent.stepsNormal": sidebar.stepsNormal,
    "intent.canvasSteps": sidebar.canvasSteps,
    "intent.canvasStepsHow": sidebar.canvasStepsHow,
    "intent.stepsSaveFailed": sidebar.stepsSaveFailed,
    "models.loraSteps": models.loraSteps,
    "models.loraStepsHint": models.loraStepsHint,
    "models.loraOffNote": models.loraOffNote,
    "models.missingLora": models.missingLora,
    "settings.hint": card.hint,
    "settings.normalSteps": card.steps,
    "notice.loraMissing": plainReason(
      locale,
      "fastGenerationNotice",
      "fast_generation_lora_missing",
    ),
    "notice.noSwitch": plainReason(
      locale,
      "fastGenerationNotice",
      "fast_generation_unavailable",
    ),
    "notice.fallback":
      PLAIN_REASON_TABLES[locale].fastGenerationNotice.fallback,
  };
}

const marks = (text: string): string[] =>
  (text.match(/\{[a-z]+\}|\d+/gu) ?? []).sort();

describe.each(SUPPORTED_LOCALES.filter((locale) => locale !== "en"))(
  "step-count words in %s",
  (locale) => {
    it("carries every key with the English placeholders and digits", () => {
      const english = stepCountStrings("en");
      const translated = stepCountStrings(locale);
      expect(Object.keys(translated)).toEqual(Object.keys(english));
      for (const [key, value] of Object.entries(translated)) {
        expect(value?.trim(), key).toBeTruthy();
        expect(value, key).not.toBe(english[key]);
        expect(marks(value), key).toEqual(marks(english[key]!));
      }
    });
  },
);

describe.each(SUPPORTED_LOCALES)("step counts on screen in %s", (locale) => {
  const copy = sidebarCopy(locale).fastGeneration;

  it.each([
    ["on", true, "present", ACCELERATED],
    ["off", false, "present", NORMAL],
    ["unavailable", true, "absent", NORMAL],
  ] as const)(
    "the sidebar line states its count when %s",
    (kind, enabled, turboLora, steps) => {
      render(
        createElement(H3Sidebar, {
          locale,
          state: initialShellState,
          appMode: {
            capability: { status: "ready" },
            onStart: () => undefined,
            fastGeneration: {
              enabled,
              turboLora,
              steps: ACCELERATED,
              normalSteps: NORMAL,
              lightningSteps: {
                image_to_video: ACCELERATED,
                reference_to_video: ACCELERATED,
              },
            },
          },
          appModeDraft: { ...initialAppModeDraft, activeStage: "execute" },
        }),
      );
      const line = document.querySelector("p[data-h3-fast-generation]")!;
      expect(line.textContent).toBe(copy[kind].replace("{steps}", `${steps}`));
      expect(line.textContent).toContain(`${steps}`);
      expect(line.textContent).not.toContain("{");
    },
  );

  const lightning = { mode: "lightning", steps: ACCELERATED } as const;
  const standard = { mode: "standard", steps: NORMAL } as const;

  it.each([
    ["on", lightning, {}, ACCELERATED],
    ["off", standard, {}, NORMAL],
    [
      "unavailable",
      standard,
      { image_to_video: "fast_generation_lora_missing" },
      NORMAL,
    ],
    [
      "unavailableTemplate",
      standard,
      { image_to_video: "fast_generation_unavailable" },
      null,
    ],
  ] as const)(
    "the sequence line fills its words when %s",
    (key, entry, notices, steps) => {
      const binding = bindingFixture({
        locale,
        state: expandedState({
          sequence: {
            ...initialNleSequenceState,
            fastGeneration: {
              acceleration: { image_to_video: entry },
              notices,
            },
          },
        }),
      });
      const { container } = render(
        createElement(NleSequencePanel, { binding }),
      );
      const line = container.querySelector(
        '[data-h3-nle-status="fast-generation"]',
      )!;
      expect(line.textContent).toBe(copy[key].replace("{steps}", `${steps}`));
      // Null is the template's own count, which the product does not know.
      if (steps !== null) expect(line.textContent).toContain(`${steps}`);
      expect(line.textContent).not.toContain("{");
    },
  );
});

describe.each(SUPPORTED_LOCALES)("fast-generation notices in %s", (locale) => {
  it("tells a user without the LoRA both things they can do", () => {
    const notice = plainReason(
      locale,
      "fastGenerationNotice",
      "fast_generation_lora_missing",
    );
    const actions = {
      en: [/Download the LoRA/u, /change the steps/u],
      "zh-TW": [/下載該 LoRA/u, /更改步數/u],
      "zh-CN": [/下载该 LoRA/u, /更改步数/u],
    }[locale];
    for (const action of actions) expect(notice).toMatch(action);
    // No file name, path or internal code.
    expect(notice).not.toMatch(/[_\\/]|\.safetensors/u);
  });

  it("keeps no words for the refusal of differing step counts", () => {
    expect(
      Object.keys(PLAIN_REASON_TABLES[locale].sequence.codes),
    ).not.toContain("fast_generation_mixed_steps");
  });
});
