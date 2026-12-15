import { describe, expect, it } from "vitest";
import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import { decodeManagedReadiness } from "../src/contracts/managedQualificationCodec";

// Two closed reasons the producer sends when the canonical lowering the managed route needs cannot
// exist for a segment, and the cause is something the user can change:
//   - the plan declares subjects through the "H3 Intent Graph Producer" node;
//   - the rendered prompt of one segment is over the lowering's 4,096-character bound.
// The host is fine in both, so the copy must never send the user to update ComfyUI; the old reason
// did exactly that.
//
// CRITICAL: the length text states the exact bound "including the labels H3 adds to each shot". A
// rounder number would let a user with several moderate rows believe the plan fits. It points the
// remedy at "the segment with the most text" because the readiness line carries no segment index:
// the sidebar does not say which segment is held, but it lists every segment with its full prompt.
const SUBJECTS = "qualification_segment_intent_graph_subjects";
const LONG = "qualification_segment_prompt_too_long";
const CODES = [SUBJECTS, LONG] as const;
const LOCALES = ["en", "zh-TW", "zh-CN"] as const;
const NODE = "H3 Intent Graph Producer";

const SUBJECTS_GRAMMAR = {
  en: /^A segment of this plan carries subjects declared through/u,
  "zh-TW": /^此計畫的某個分段帶有透過/u,
  "zh-CN": /^此计划的某个分段带有通过/u,
} as const;
const SUBJECTS_REMEDY = {
  en: /remove that node's input[\s\S]*describe the subjects in the shot rows[\s\S]*check readiness again/iu,
  "zh-TW": /移除該節點的輸入[\s\S]*分鏡列描述主體[\s\S]*重新檢查就緒狀態/u,
  "zh-CN": /移除该节点的输入[\s\S]*分镜行描述主体[\s\S]*重新检查就绪状态/u,
} as const;
const LONG_GRAMMAR = {
  en: /^The shots of one segment of this plan have more text than sequence generation can take\./u,
  "zh-TW": /^此計畫某個分段的分鏡文字超出序列生成所能處理的長度。/u,
  "zh-CN": /^此计划某个分段的分镜文字超出序列生成所能处理的长度。/u,
} as const;
const LONG_LIMIT = {
  en: /up to 4,096 characters, including the labels H3 adds to each shot/u,
  "zh-TW": /最多 4,096 個字元，含 H3 為每個分鏡加入的標籤/u,
  "zh-CN": /最多 4,096 个字符，含 H3 为每个分镜添加的标签/u,
} as const;
const LONG_REMEDY = {
  en: /Shorten the shot rows of the segment with the most text[\s\S]*check readiness again/u,
  "zh-TW": /縮短文字最多的那個分段內的分鏡列[\s\S]*重新檢查就緒狀態/u,
  "zh-CN": /缩短文字最多的那个分段内的分镜行[\s\S]*重新检查就绪状态/u,
} as const;
// Refused in review: an object-less first sentence ("...多於序列生成所能處理").
const OBJECTLESS = /多於序列生成|多于序列生成/u;
const SEQUENCE_TERM = {
  en: /sequence generation/iu,
  "zh-TW": /序列生成/u,
  "zh-CN": /序列生成/u,
} as const;
const SEGMENT_TERM = {
  en: /segment/iu,
  "zh-TW": /分段/u,
  "zh-CN": /分段/u,
} as const;
const OLD_PHRASES =
  /longer videos|較長影片|较长视频|fixed instruction|固定指示/iu;
const UPDATE_ADVICE = /update ComfyUI|更新 ComfyUI/iu;
const MACHINE_TOKEN = /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/u;
const INTERNAL =
  /qualif|receipt|authorit|fingerprint|projection|process-local|資格|收據|权限收据|投影/iu;

function heldReadiness(reason: string) {
  return decodeManagedReadiness({
    schema: "h3.context.managed_readiness.v1",
    request_id: "prepare.readiness",
    status: "held",
    reason,
    qualification_fingerprint: null,
    qualification: null,
  });
}

describe("sibling readiness copy", () => {
  describe.each(CODES)("%s", (code) => {
    it.each(LOCALES)("reaches the user as plain copy in %s", (locale) => {
      const readiness = heldReadiness(code);
      expect(readiness.status).toBe("held");
      expect(readiness.reason).toBe(code);
      expect(
        Object.hasOwn(PLAIN_REASON_TABLES[locale].readiness.codes, code),
      ).toBe(true);
      const text = plainReason(locale, "readiness", readiness.reason);
      expect(text).not.toBe(PLAIN_REASON_TABLES[locale].readiness.fallback);
      expect(text).not.toContain(code);
      expect(text).not.toMatch(MACHINE_TOKEN);
      expect(text).not.toMatch(INTERNAL);
    });

    it.each(LOCALES)(
      "says sequence generation and a segment, never longer videos or an invented term, in %s",
      (locale) => {
        const text = plainReason(locale, "readiness", code);
        expect(text).toMatch(SEQUENCE_TERM[locale]);
        expect(text).toMatch(SEGMENT_TERM[locale]);
        expect(text).not.toMatch(OLD_PHRASES);
      },
    );

    it.each(LOCALES)(
      "never sends the user to update ComfyUI, and differs from every sibling sentence in %s",
      (locale) => {
        const text = plainReason(locale, "readiness", code);
        expect(text).not.toMatch(UPDATE_ADVICE);
        for (const other of [
          "qualification_host_bindings_unavailable",
          "qualification_composition_unqualified",
          "native_source_structure_unrecognized",
          "qualification_segment_hard_constrained",
          ...CODES.filter((candidate) => candidate !== code),
        ])
          expect(text).not.toBe(plainReason(locale, "readiness", other));
      },
    );
  });

  describe("the subjects reason", () => {
    it.each(LOCALES)(
      "names the node untranslated and what it declared in %s",
      (locale) => {
        const text = plainReason(locale, "readiness", SUBJECTS);
        expect(text).toContain(NODE);
        expect(text).toMatch(SUBJECTS_GRAMMAR[locale]);
      },
    );

    it.each(LOCALES)(
      "gives the node input, then the shot-row alternative, then the recheck in %s",
      (locale) => {
        expect(plainReason(locale, "readiness", SUBJECTS)).toMatch(
          SUBJECTS_REMEDY[locale],
        );
      },
    );
  });

  describe("the length reason", () => {
    it.each(LOCALES)(
      "opens with what is exceeded, in a complete sentence, in %s",
      (locale) => {
        const text = plainReason(locale, "readiness", LONG);
        expect(text).toMatch(LONG_GRAMMAR[locale]);
        expect(text).not.toMatch(OBJECTLESS);
      },
    );

    it.each(LOCALES)(
      "states the exact limit including the labels H3 adds in %s",
      (locale) => {
        const text = plainReason(locale, "readiness", LONG);
        expect(text).toMatch(LONG_LIMIT[locale]);
        // A rounder number would let four rows of 1,000 characters (4,112 rendered) look as if
        // they fit.
        expect(text).not.toMatch(/4,000|4000|4 000/u);
      },
    );

    it.each(LOCALES)(
      "points the remedy at the segment with the most text, then the recheck in %s",
      (locale) => {
        expect(plainReason(locale, "readiness", LONG)).toMatch(
          LONG_REMEDY[locale],
        );
      },
    );
  });

  it.each(LOCALES)(
    "leaves the host-bindings sentence and its advice alone in %s",
    (locale) => {
      // The real causes keep their advice: a missing frame or guide recipe is a host fact.
      expect(
        plainReason(
          locale,
          "readiness",
          "qualification_host_bindings_unavailable",
        ),
      ).toMatch(locale === "en" ? /update ComfyUI/u : /更新 ComfyUI/u);
    },
  );
});
