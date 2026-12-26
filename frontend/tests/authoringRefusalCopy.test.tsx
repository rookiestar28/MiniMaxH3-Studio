import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import vocabulary from "../../tests/fixtures/authoring_refusal_vocabulary_v1.json";
import { NleProjectSummary } from "../src/components/nle/NleProjectSummary";
import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import {
  REFUSAL_GROUP_CODES,
  REFUSAL_GROUP_COPY,
  type RefusalGroup,
} from "../src/components/refusalReasonGroups";
import type { Locale } from "../src/i18n/catalog";
import { saveIndicatorModel } from "../src/runtime/nleSaveIndicator";
import type { AuthoringViewState } from "../src/state/authoringViewState";
import { SMOKE_SHAPE, authoringReady } from "./support/nleWorkspaceFixture";

afterEach(cleanup);

const LOCALES: readonly Locale[] = ["en", "zh-TW", "zh-CN"];
const GROUPS = Object.keys(REFUSAL_GROUP_CODES) as RefusalGroup[];

function groupOf(code: string): RefusalGroup {
  const found = GROUPS.filter((group) =>
    REFUSAL_GROUP_CODES[group].includes(code),
  );
  expect(found, code).toHaveLength(1);
  return found[0]!;
}

function fallback(locale: Locale): string {
  return PLAIN_REASON_TABLES[locale].editFailed.fallback;
}

describe("the copy groups of a refused editor request", () => {
  it("partition the closed vocabulary exactly: every code in one group", () => {
    const all = GROUPS.flatMap((group) => [...REFUSAL_GROUP_CODES[group]]);
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual(vocabulary.codes);
  });

  it("give every code its group sentence in all three locales", () => {
    for (const locale of LOCALES)
      for (const code of vocabulary.codes) {
        const group = groupOf(code);
        const expected =
          group === "other"
            ? fallback(locale)
            : REFUSAL_GROUP_COPY[locale][group];
        expect(
          plainReason(locale, "editFailed", code),
          `${locale} ${code}`,
        ).toBe(expected);
      }
  });

  it("keep the existing fallback sentence for the unclassified and internal codes", () => {
    for (const locale of LOCALES)
      for (const code of ["refusal_unclassified", "internal_invariant"])
        expect(plainReason(locale, "editFailed", code)).toBe(fallback(locale));
  });

  it("use a different sentence per group, and the old fallback for `other` only", () => {
    for (const locale of LOCALES) {
      const sentences = GROUPS.map((group) =>
        group === "other"
          ? fallback(locale)
          : REFUSAL_GROUP_COPY[locale][group],
      );
      expect(new Set(sentences).size).toBe(GROUPS.length);
      expect(REFUSAL_GROUP_COPY[locale].other).toBe(fallback(locale));
    }
  });

  it("name no code, path, file extension or count", () => {
    for (const locale of LOCALES)
      for (const group of GROUPS) {
        const sentence = REFUSAL_GROUP_COPY[locale][group];
        expect(sentence, `${locale} ${group}`).not.toMatch(/[a-z]+_[a-z_]+/);
        expect(sentence, `${locale} ${group}`).not.toMatch(/[\\/]/);
        expect(sentence, `${locale} ${group}`).not.toMatch(
          /\.[A-Za-z0-9]{2,5}\b/,
        );
        expect(sentence, `${locale} ${group}`).not.toMatch(/\d/);
        expect(sentence.length).toBeGreaterThan(0);
      }
  });
});

function errorState(
  overrides: Record<string, unknown> = {},
): AuthoringViewState {
  const base = authoringReady(SMOKE_SHAPE) as AuthoringViewState & {
    status: "ready";
  };
  return {
    status: "error",
    projection: base.projection,
    reason: "action_rejected",
    ...overrides,
  } as AuthoringViewState;
}

describe("the save indicator after a refused request", () => {
  it("words the failure with the refusal, and keeps today's sentence without one", () => {
    for (const locale of LOCALES) {
      const withBusy = saveIndicatorModel(
        errorState({ refusal: "timed_out" }),
        locale,
      );
      expect(withBusy.state).toBe("failed");
      expect(withBusy.sentence).toBe(REFUSAL_GROUP_COPY[locale].busy);
      const without = saveIndicatorModel(errorState(), locale);
      expect(without.sentence).toBe(fallback(locale));
    }
  });

  it("shows the busy sentence for a 408 or 423 answer that carried a valid reason", () => {
    for (const locale of LOCALES)
      for (const reason of ["internal_failure"])
        expect(
          saveIndicatorModel(
            errorState({ reason, refusal: "workspace_busy" }),
            locale,
          ).sentence,
        ).toBe(REFUSAL_GROUP_COPY[locale].busy);
  });

  it("words a terminal state by its refusal too", () => {
    for (const locale of LOCALES)
      expect(
        saveIndicatorModel(
          {
            status: "gone",
            reason: "workspace_gone",
            refusal: "authoring_gone",
          },
          locale,
        ).sentence,
      ).toBe(REFUSAL_GROUP_COPY[locale].gone);
  });
});

function summary(locale: Locale, authoring: AuthoringViewState): string {
  const view = render(
    <NleProjectSummary
      locale={locale}
      authoring={authoring}
      contextAvailable
      overlayOpen={false}
      onStart={() => undefined}
      onIntent={() => undefined}
    />,
  );
  const sentence = view.container.querySelector('[role="status"]')?.textContent;
  view.unmount();
  return sentence ?? "";
}

describe("the project summary after a refused initialization", () => {
  it("says the request failed instead of that the timeline is not loaded", () => {
    for (const locale of LOCALES) {
      const refused = summary(locale, errorState({ refusal: "source_stale" }));
      expect(refused).toBe(REFUSAL_GROUP_COPY[locale].stale);
      expect(summary(locale, errorState())).toBe(fallback(locale));
    }
  });

  it("keeps the revision when one was accepted, and the not-loaded sentence otherwise", () => {
    for (const locale of LOCALES) {
      const accepted = authoringReady(SMOKE_SHAPE) as AuthoringViewState & {
        status: "ready";
      };
      expect(summary(locale, accepted)).toMatch(/\d/);
      const notLoaded = summary(locale, {
        ...accepted,
        timelineHistory: undefined,
      });
      expect(notLoaded).not.toMatch(/\d/);
      expect(notLoaded).not.toBe(fallback(locale));
      for (const group of GROUPS)
        expect(notLoaded).not.toBe(REFUSAL_GROUP_COPY[locale][group]);
    }
  });
});
