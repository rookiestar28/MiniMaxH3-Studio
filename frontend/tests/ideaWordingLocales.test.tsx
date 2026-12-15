import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { H3Sidebar } from "../src/components/H3Sidebar";
import {
  SUPPORTED_LOCALES,
  sidebarCatalog,
  stageLabelsCatalog,
} from "../src/i18n/catalog";
import { initialShellState } from "../src/state/shellState";

// The owner-confirmed wording of the first stage, its field and the proposal
// feature (2026-12-08). Every value is exact: a later change of a word is a
// deliberate edit here, never a looser match.
const WORDING = {
  en: {
    stage: "Any good ideas? / Mode",
    field: "Any good ideas?",
    blocker:
      "Describe your idea in at most 4096 characters before connecting and queueing.",
    placeholder:
      "Describe the shot, subject, action, and how the camera should move.",
    stageAction: "Back to your idea",
    reviewTitle: "Idea proposal",
    reviewOpen: "Understand the idea",
    reviewClose: "Close idea review",
    cropGuidance:
      "To apply this crop, prepare the canvas first: in Any good ideas? / Mode, choose Start H3 App Mode or Replace canvas and start H3 App Mode. Or reset the crop.",
    seed: "Describe the intended H3 shot.",
  },
  "zh-TW": {
    stage: "有什麼好點子？／模式",
    field: "有什麼好點子？",
    blocker: "接上並加入佇列前，請輸入 1 到 4096 個字元的點子。",
    placeholder: "描述鏡頭、主體、動作與運鏡方式。",
    stageAction: "返回點子",
    reviewTitle: "點子提案",
    reviewOpen: "理解點子",
    reviewClose: "關閉點子檢視",
    cropGuidance:
      "要套用這個裁切，請先準備畫布：在「有什麼好點子？／模式」選擇「啟動 H3 App Mode」或「取代畫布並啟動 H3 App Mode」；或重設裁切。",
    seed: "描述你想要的 H3 鏡頭。",
  },
  "zh-CN": {
    stage: "有什么好点子？／模式",
    field: "有什么好点子？",
    blocker: "接入并加入队列前，请输入 1 到 4096 个字符的点子。",
    placeholder: "描述镜头、主体、动作与运镜方式。",
    stageAction: "返回点子",
    reviewTitle: "点子提案",
    reviewOpen: "理解点子",
    reviewClose: "关闭点子审核",
    cropGuidance:
      "要应用这个裁剪，请先准备画布：在「有什么好点子？／模式」选择「启动 H3 App Mode」或「替换画布并启动 H3 App Mode」；或重置裁剪。",
    seed: "描述你想要的 H3 镜头。",
  },
} as const;

const readyAppMode = {
  durationResolution: {
    status: "resolved" as const,
    resolution: {
      schema: "h3.context.duration_resolution.v1" as const,
      requested_seconds: 5,
      requested_milliseconds: 5000,
      effective_milliseconds: 5167,
      frame_count: 124,
      snapped: true,
    },
  },
  capability: { status: "ready" as const },
  onStart: vi.fn(),
};

afterEach(cleanup);

describe("the idea wording of the first stage in three locales", () => {
  it("covers exactly the supported locales", () => {
    expect(Object.keys(WORDING).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  });

  it.each(SUPPORTED_LOCALES)(
    "carries the confirmed catalog strings in %s",
    (locale) => {
      const text = sidebarCatalog[locale];
      const expected = WORDING[locale];
      expect(text.stages[0]).toBe(expected.stage);
      expect(stageLabelsCatalog[locale].intent).toBe(expected.stage);
      expect(text.intent).toBe(expected.field);
      expect(text.connect.blockers.intent).toBe(expected.blocker);
      expect(text.intentPlaceholder).toBe(expected.placeholder);
      expect(text.stageActionIntent).toBe(expected.stageAction);
      expect(text.reviewTitle).toBe(expected.reviewTitle);
      expect(text.reviewOpen).toBe(expected.reviewOpen);
      expect(text.reviewClose).toBe(expected.reviewClose);
      // The seed is compared by value elsewhere, so it keeps its old words.
      expect(text.intentSeed).toBe(expected.seed);
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "quotes the new stage name in the crop guidance in %s",
    (locale) => {
      const guidance = sidebarCatalog[locale].crop.prepareRequired;
      expect(guidance).toBe(WORDING[locale].cropGuidance);
      expect(guidance).toContain(WORDING[locale].stage);
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "shows the stage key and the field under the new names in %s",
    (locale) => {
      render(
        <H3Sidebar
          state={initialShellState}
          appMode={readyAppMode}
          locale={locale}
        />,
      );
      const expected = WORDING[locale];
      expect(screen.getByRole("tab", { name: expected.stage })).toBeTruthy();
      const field = screen.getByRole("textbox", { name: expected.field });
      expect(field.getAttribute("placeholder")).toBe(expected.placeholder);
    },
  );
});
