import { describe, expect, it } from "vitest";
import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import { decodeManagedReadiness } from "../src/contracts/managedQualificationCodec";

// The closed reason the producer sends when a segment of the plan keeps input from the
// "H3 Hard Constraint Producer" node: a manual timing window, exact dialogue or visible text,
// required or forbidden content, or a keep or change note. The lowering the managed route needs
// cannot be certified for such a segment, so readiness holds. The host is fine, so the copy must
// never send the user to update ComfyUI; the old reason did exactly that.
//
// CRITICAL: the copy names the node as the user met it (its ComfyUI display name, in English in
// every locale) and the working alternative, shot rows. Three earlier wordings were refused in
// review: "longer videos" (every sibling readiness text says sequence generation), an invented
// "fixed instruction" nobody can trace to a node, and a zh phrasing that did not read as Chinese.
const CODE = "qualification_segment_hard_constrained";
const LOCALES = ["en", "zh-TW", "zh-CN"] as const;
const NODE = "H3 Hard Constraint Producer";
const KINDS = {
  en: [
    /manual timing/iu,
    /exact dialogue/iu,
    /visible text/iu,
    /required or forbidden content/iu,
    /keep or change/iu,
  ],
  "zh-TW": [
    /手動時間/u,
    /精確對白/u,
    /畫面文字/u,
    /必須或禁止出現的內容/u,
    /保留／變更/u,
  ],
  "zh-CN": [
    /手动时间/u,
    /精确对白/u,
    /画面文字/u,
    /必须或禁止出现的内容/u,
    /保留／更改/u,
  ],
} as const;
const REMEDY = {
  en: /shot rows[\s\S]*remove that node's input[\s\S]*check readiness again/iu,
  "zh-TW": /分鏡列[\s\S]*移除該節點的輸入[\s\S]*重新檢查就緒狀態/u,
  "zh-CN": /分镜行[\s\S]*移除该节点的输入[\s\S]*重新检查就绪状态/u,
} as const;
const SEQUENCE_TERM = {
  en: /sequence generation/iu,
  "zh-TW": /序列生成/u,
  "zh-CN": /序列生成/u,
} as const;
const GRAMMAR = {
  en: /^A segment of this plan carries input from/u,
  "zh-TW": /^此計畫的某個分段帶有/u,
  "zh-CN": /^此计划的某个分段带有/u,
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

describe("hard-constrained segment readiness copy", () => {
  it.each(LOCALES)("reaches the user as plain copy in %s", (locale) => {
    const readiness = heldReadiness(CODE);
    expect(readiness.status).toBe("held");
    expect(readiness.reason).toBe(CODE);
    expect(
      Object.hasOwn(PLAIN_REASON_TABLES[locale].readiness.codes, CODE),
    ).toBe(true);
    const text = plainReason(locale, "readiness", readiness.reason);
    expect(text).not.toBe(PLAIN_REASON_TABLES[locale].readiness.fallback);
    expect(text).not.toContain(CODE);
    expect(text).not.toMatch(MACHINE_TOKEN);
    expect(text).not.toMatch(INTERNAL);
  });

  it.each(LOCALES)(
    "names the node untranslated and every kind of its input in %s",
    (locale) => {
      const text = plainReason(locale, "readiness", CODE);
      expect(text).toContain(NODE);
      for (const kind of KINDS[locale]) expect(text).toMatch(kind);
      expect(text).toMatch(GRAMMAR[locale]);
    },
  );

  it.each(LOCALES)(
    "gives the shot-row alternative, then the node input, then the recheck in %s",
    (locale) => {
      expect(plainReason(locale, "readiness", CODE)).toMatch(REMEDY[locale]);
    },
  );

  it.each(LOCALES)(
    "says sequence generation, never longer videos or an invented term, in %s",
    (locale) => {
      const text = plainReason(locale, "readiness", CODE);
      expect(text).toMatch(SEQUENCE_TERM[locale]);
      expect(text).not.toMatch(OLD_PHRASES);
    },
  );

  it.each(LOCALES)(
    "never sends the user to update ComfyUI, and differs from the host sentences in %s",
    (locale) => {
      const text = plainReason(locale, "readiness", CODE);
      expect(text).not.toMatch(UPDATE_ADVICE);
      for (const other of [
        "qualification_host_bindings_unavailable",
        "qualification_composition_unqualified",
        "native_source_structure_unrecognized",
      ])
        expect(text).not.toBe(plainReason(locale, "readiness", other));
    },
  );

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
