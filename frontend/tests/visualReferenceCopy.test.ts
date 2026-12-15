// The product copy of a Ref2VA sequence: the three locales must say that one reference image,
// one reference video or both are supported, that reference audio and a video's soundtrack are
// not used, and that a source failure may concern a reference media file as well as a frame.
import { describe, expect, it } from "vitest";
import { nleCopy } from "../src/components/nle/nleCopy";
import { plainReason } from "../src/components/plainReasons";

const LOCALES = ["en", "zh-TW", "zh-CN"] as const;
type Locale = (typeof LOCALES)[number];

const RETIRED_CLAIM =
  /Reference to Video sequences are not available yet|尚未支援 Reference to Video 序列|尚不支持 Reference to Video 序列/u;
const INTERNAL = /receipt|fingerprint|qualification|收據|指紋|收据|指纹/iu;

const IMAGE: Record<Locale, RegExp> = {
  en: /reference image/iu,
  "zh-TW": /參考圖片/u,
  "zh-CN": /参考图片/u,
};
const VIDEO: Record<Locale, RegExp> = {
  en: /reference video/iu,
  "zh-TW": /參考影片/u,
  "zh-CN": /参考视频/u,
};
const AUDIO: Record<Locale, RegExp> = {
  en: /reference audio/iu,
  "zh-TW": /參考音訊/u,
  "zh-CN": /参考音频/u,
};
const SOUNDTRACK: Record<Locale, RegExp> = {
  en: /soundtrack/iu,
  "zh-TW": /配樂/u,
  "zh-CN": /配乐/u,
};
const REFERENCE_MEDIA: Record<Locale, RegExp> = {
  en: /reference (image|video)/iu,
  "zh-TW": /參考(圖片|影片)/u,
  "zh-CN": /参考(图片|视频)/u,
};
const REFERENCE_WORD: Record<Locale, RegExp> = {
  en: /reference/iu,
  "zh-TW": /參考/u,
  "zh-CN": /参考/u,
};

describe("visual Ref2VA sequence copy", () => {
  it.each(LOCALES)(
    "states the supported reference sets and the audio hold in %s",
    (locale) => {
      const texts = [
        plainReason(
          locale,
          "readiness",
          "qualification_host_bindings_unavailable",
        ),
        plainReason(locale, "sequence", "unsupported_prepared_context"),
      ];
      for (const text of texts) {
        expect(text).toContain("Reference to Video");
        expect(text).toContain("First-Last Frame");
        expect(text).not.toMatch(RETIRED_CLAIM);
        expect(text).toMatch(IMAGE[locale]);
        expect(text).toMatch(VIDEO[locale]);
        expect(text).not.toMatch(INTERNAL);
      }
      const readiness = texts[0]!;
      expect(readiness).toMatch(AUDIO[locale]);
      expect(readiness).toMatch(SOUNDTRACK[locale]);
    },
  );

  it.each(LOCALES)(
    "names reference media in the source failures and recovery in %s",
    (locale) => {
      for (const code of [
        "sequence_media_binding_missing",
        "sequence_media_binding_invalid",
        "sequence_media_changed",
        "sequence_media_unavailable",
      ]) {
        const text = plainReason(locale, "sequence", code);
        expect(text).toMatch(REFERENCE_WORD[locale]);
        expect(text).not.toContain(code);
        expect(text).not.toMatch(INTERNAL);
      }
      for (const code of [
        "sequence_media_binding_missing",
        "sequence_media_binding_invalid",
        "sequence_media_unavailable",
      ])
        expect(plainReason(locale, "sequence", code)).toContain("Load Video");
      expect(plainReason(locale, "sequence", "sequence_media_changed")).toMatch(
        REFERENCE_MEDIA[locale],
      );
    },
  );

  it.each(LOCALES)(
    "says in the workspace that reference media is checked when generation starts in %s",
    (locale) => {
      const copy = nleCopy(locale).sequence;
      expect(copy.describe.readiness).toMatch(REFERENCE_WORD[locale]);
      expect(copy.readinessState.ready).toMatch(REFERENCE_WORD[locale]);
    },
  );
});
