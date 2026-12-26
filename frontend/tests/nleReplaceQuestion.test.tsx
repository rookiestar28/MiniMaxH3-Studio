// The question asked before a longer video replaces the workflow in the tab: its words, where
// focus starts and returns, and that its keys stay with it.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import type { Locale } from "../src/i18n/catalog";
import {
  initialNleSequenceState,
  initialNleWorkspaceState,
} from "../src/state/nleWorkspaceState";
import { bindingFixture, expandedState } from "./support/nleWorkspaceBinding";

afterEach(cleanup);

const WORDS: ReadonlyArray<readonly [Locale, string, string, string, string]> =
  [
    [
      "en",
      "Generating replaces this tab's workflow",
      "Each segment writes its own graph into the current tab. Unsaved changes to the workflow will be lost. To keep them, cancel, download a copy with ComfyUI's Export, then generate again. Afterwards this tab holds the last segment's workflow under your file's name: close it without saving. If ComfyUI's Auto Save is on, turn it off first; it would save that workflow over your file. Values you changed on the canvas are used in every segment. Model nodes you added to the generation path, such as a second LoRA or a sigma shift, are used in every segment; if a longer video cannot use one of your nodes, it names that node and generates nothing. The plan's text replaces the canvas prompt and whatever feeds it, and nodes after the video is decoded are not part of a longer video.",
      "Cancel",
      "Replace and generate",
    ],
    [
      "zh-TW",
      "生成影片會取代目前分頁的工作流程",
      "每一段都會把自己的工作流程寫入目前分頁，尚未儲存的修改會遺失。若要保留，請先取消，用 ComfyUI 的「匯出」下載一份副本，再重新生成。之後這個分頁會以你的檔案名稱保留最後一段的工作流程：請不要儲存，直接關閉它。如果 ComfyUI 的「自動儲存」已開啟，請先停用，否則它會把那份工作流程覆寫到你的檔案。你在畫布上改過的參數會沿用到每一段。你加在生成路徑上的模型節點（例如第二個 LoRA 或 Sigma 位移）會用於每一段；若較長影片無法使用你的某個節點，會指出該節點並且不生成任何內容。計畫文字會取代畫布上的提示詞及其來源節點，影片解碼之後的節點不屬於較長影片。",
      "取消",
      "取代並生成",
    ],
    [
      "zh-CN",
      "生成视频会替换当前标签页的工作流",
      "每一段都会把自己的工作流写入当前标签页，尚未保存的修改会丢失。如需保留，请先取消，用 ComfyUI 的“导出”下载一份副本，再重新生成。之后这个标签页会以你的文件名保留最后一段的工作流：请不要保存，直接关闭它。如果 ComfyUI 的“自动保存”已开启，请先停用，否则它会用那份工作流覆盖你的文件。你在画布上改过的参数会沿用到每一段。你加在生成路径上的模型节点（例如第二个 LoRA 或 Sigma 位移）会用于每一段；如果较长视频无法使用你的某个节点，会指出该节点并且不生成任何内容。计划文字会替换画布上的提示词及其来源节点，视频解码之后的节点不属于较长视频。",
      "取消",
      "替换并生成",
    ],
  ];

function panel(asking: boolean, locale: Locale = "en") {
  const binding = bindingFixture({
    locale,
    state: expandedState({
      // Generate is offered only over a ready readiness read.
      readiness: { ...initialNleWorkspaceState.readiness, status: "ready" },
      sequence: {
        ...initialNleSequenceState,
        busy: asking,
        replaceQuestion: asking,
      },
    }),
  });
  vi.mocked(binding.actions.sequenceStartable).mockReturnValue(!asking);
  return binding;
}

const control = (container: HTMLElement, name: string) =>
  container.querySelector<HTMLButtonElement>(
    `[data-h3-nle-control="${name}"]`,
  )!;

describe("the question before a longer video replaces the workflow", () => {
  it.each(WORDS)("asks in %s", (locale, title, body, cancel, confirm) => {
    render(<NleSequencePanel binding={panel(true, locale)} />);
    const question = screen.getByRole("alertdialog", { name: title });
    expect(question.textContent).toBe(`${title}${body}${cancel}${confirm}`);
    expect(question.getAttribute("aria-describedby")).toBe(
      question.querySelector("p")!.id,
    );
  });

  it.each([
    [
      "en",
      "download a copy with ComfyUI's Export",
      "save the workflow",
      "save a copy under a new name",
    ],
    [
      "zh-TW",
      "用 ComfyUI 的「匯出」下載一份副本",
      "取消並儲存工作流程",
      "以新的檔名另存一份",
    ],
    [
      "zh-CN",
      "用 ComfyUI 的“导出”下载一份副本",
      "取消并保存工作流",
      "用新的文件名另存一份",
    ],
  ] as const)(
    "tells its reader to keep changes with an export, in %s",
    (locale, advice, saved, savedAs) => {
      render(<NleSequencePanel binding={panel(true, locale)} />);
      const words = screen.getByRole("alertdialog").textContent;
      // A save here can write a segment's graph over the user's file, and
      // Save As opens the copy in a tab that holds no plan to generate from.
      expect(words).toContain(advice);
      expect(words).not.toContain(saved);
      expect(words).not.toContain(savedAs);
    },
  );

  it("is not shown unless it was asked", () => {
    render(<NleSequencePanel binding={panel(false)} />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("starts on Cancel and answers from either button", () => {
    const binding = panel(true);
    const { container } = render(<NleSequencePanel binding={binding} />);
    const cancel = control(container, "sequence.replace_cancel");
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(binding.actions.answerReplaceQuestion).toHaveBeenLastCalledWith(
      false,
    );
    fireEvent.click(control(container, "sequence.replace_confirm"));
    expect(binding.actions.answerReplaceQuestion).toHaveBeenLastCalledWith(
      true,
    );
  });

  it("takes Escape for itself, and keeps its keys from the editor", () => {
    const binding = panel(true);
    const editor = vi.fn();
    const { container } = render(
      <div onKeyDown={editor}>
        <NleSequencePanel binding={binding} />
      </div>,
    );
    const cancel = control(container, "sequence.replace_cancel");
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(binding.actions.answerReplaceQuestion).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(cancel, { key: "Escape" })).toBe(false);
    expect(
      binding.actions.answerReplaceQuestion,
    ).toHaveBeenCalledExactlyOnceWith(false);
    expect(editor).not.toHaveBeenCalled();
  });

  it("returns focus to the button that asked", () => {
    const closed = panel(false);
    const { container, rerender } = render(
      <NleSequencePanel binding={closed} />,
    );
    const generate = control(container, "sequence.start");
    generate.focus();
    fireEvent.click(generate);
    expect(closed.actions.startSequence).toHaveBeenCalledOnce();
    rerender(<NleSequencePanel binding={panel(true)} />);
    expect(document.activeElement).toBe(
      control(container, "sequence.replace_cancel"),
    );
    rerender(<NleSequencePanel binding={panel(false)} />);
    expect(document.activeElement).toBe(generate);
  });

  it("is refused when the view goes away with it", () => {
    const binding = panel(true);
    const view = render(<NleSequencePanel binding={binding} />);
    view.unmount();
    expect(
      binding.actions.answerReplaceQuestion,
    ).toHaveBeenCalledExactlyOnceWith(false);
  });
});
