import { describe, expect, it } from "vitest";

import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import type { Locale } from "../src/i18n/catalog";

const LOCALES: readonly Locale[] = ["en", "zh-TW", "zh-CN"];

// The closed codes the reference node can publish for a video it cannot offer. The editor shows a
// source-level reason through the `sourceNotSelectable` sentences, so each one needs its own.
const CAPTURE_REFUSALS = [
  "reference_copy_too_large",
  "reference_codec_unsupported",
  "reference_container_unsupported",
] as const;

// A failed conversion can also come from a passing cause, so one retry comes first.
const FAILED_CONVERSION_ADVICE: Readonly<Record<Locale, readonly string[]>> = {
  en: ["Run the workflow again once", "export the video again"],
  "zh-TW": ["重新執行工作流程再試一次", "請重新匯出影片"],
  "zh-CN": ["重新运行工作流后再试一次", "请重新导出视频"],
};

describe("a reference video the editor cannot offer says why", () => {
  it.each(LOCALES)(
    "%s: a failed conversion asks for one retry, then a new export",
    (locale) => {
      const sentence = plainReason(
        locale,
        "sourceNotSelectable",
        "reference_conversion_failed",
      );

      for (const words of FAILED_CONVERSION_ADVICE[locale]) {
        expect(sentence).toContain(words);
      }
    },
  );

  it.each(LOCALES)(
    "%s: each capture refusal has its own sentence in the table's own form",
    (locale) => {
      const fallback = PLAIN_REASON_TABLES[locale].sourceNotSelectable.fallback;
      const sentences = CAPTURE_REFUSALS.map((code) =>
        plainReason(locale, "sourceNotSelectable", code),
      );

      for (const [index, sentence] of sentences.entries()) {
        expect(sentence, CAPTURE_REFUSALS[index]).not.toBe(fallback);
        expect(sentence.startsWith(fallback), CAPTURE_REFUSALS[index]).toBe(
          true,
        );
      }
      // Three different causes read as three different sentences, and none reads as the
      // "duration unavailable" sentence that a source with no duration at all keeps.
      const unavailable = plainReason(
        locale,
        "sourceNotSelectable",
        "missing_duration",
      );
      expect(new Set([...sentences, unavailable]).size).toBe(4);
    },
  );

  it.each(LOCALES)(
    "%s: a source over the registry's length does not read as an unknown duration",
    (locale) => {
      const fallback = PLAIN_REASON_TABLES[locale].sourceNotSelectable.fallback;
      const tooLong = plainReason(
        locale,
        "sourceNotSelectable",
        "timed_duration",
      );

      expect(tooLong).not.toBe(fallback);
      expect(tooLong).not.toBe(
        plainReason(locale, "sourceNotSelectable", "missing_duration"),
      );
      expect(tooLong).not.toBe(
        plainReason(locale, "sourceNotSelectable", "duration_unavailable"),
      );
    },
  );

  // What the editor lists after `initialize` or a conversion job sets one file aside.
  it.each(LOCALES)(
    "%s: a file set aside later has its own sentence too",
    (locale) => {
      const fallback = PLAIN_REASON_TABLES[locale].sourceNotSelectable.fallback;
      const codes = [
        "reference_colour_unsupported",
        "reference_too_long",
        "reference_conversion_failed",
      ];
      const sentences = codes.map((code) =>
        plainReason(locale, "sourceNotSelectable", code),
      );

      for (const [index, sentence] of sentences.entries()) {
        expect(sentence, codes[index]).not.toBe(fallback);
        expect(sentence.startsWith(fallback), codes[index]).toBe(true);
      }
      expect(new Set(sentences).size).toBe(codes.length);
    },
  );

  it("keeps the same codes in every locale", () => {
    const keys = (locale: Locale): string[] =>
      Object.keys(PLAIN_REASON_TABLES[locale].sourceNotSelectable.codes).sort();

    expect(keys("zh-TW")).toEqual(keys("en"));
    expect(keys("zh-CN")).toEqual(keys("en"));
    for (const code of CAPTURE_REFUSALS) {
      expect(keys("en")).toContain(code);
    }
  });
});
