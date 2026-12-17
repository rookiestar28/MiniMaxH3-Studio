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
      "Each segment writes its own graph into the current tab. Unsaved changes to the workflow will be lost. To keep them, cancel, save the workflow, then generate again. Values you changed on the canvas are used in every segment. Nodes you added to the canvas are not used in the segments.",
      "Cancel",
      "Replace and generate",
    ],
    [
      "zh-TW",
      "生成影片會取代目前分頁的工作流程",
      "每一段都會把自己的工作流程寫入目前分頁，尚未儲存的修改會遺失。若要保留，請先取消並儲存工作流程，再重新生成。你在畫布上改過的參數會沿用到每一段。你在畫布上自行加入的節點不會用於各段。",
      "取消",
      "取代並生成",
    ],
    [
      "zh-CN",
      "生成视频会替换当前标签页的工作流",
      "每一段都会把自己的工作流写入当前标签页，尚未保存的修改会丢失。如需保留，请先取消并保存工作流，再重新生成。你在画布上改过的参数会沿用到每一段。你在画布上自行添加的节点不会用于各段。",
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
