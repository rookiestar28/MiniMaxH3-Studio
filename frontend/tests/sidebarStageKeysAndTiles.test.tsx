//  gate L6 (plan 7.3, 7.4): the commands whose control the redesign redraws stay reachable
// and keep their handlers. The stage keys keep their roving ArrowLeft and ArrowRight; the four
// workspace actions, now icon tiles, keep their names, focus keys and the validate action's own
// description, which the tile's hover and focus description must not remove.
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SidebarStages } from "../src/components/SidebarStages";
import { stageChromeCatalog } from "../src/i18n/catalog";
import { validSidebarWorkspace } from "./sidebarWorkspaceFixture";

const STAGES = ["intent", "media", "understand", "audit", "execute"];

function renderStages(onAction = vi.fn()) {
  render(
    <SidebarStages
      projection={validSidebarWorkspace}
      locale="en"
      busy={false}
      onAction={onAction}
      onClientFailure={() => undefined}
    />,
  );
  return onAction;
}

describe("M21-15 stage keys and workspace tiles", () => {
  afterEach(() => {
    cleanup();
  });

  it("moves the selected stage and focus with ArrowRight and ArrowLeft, wrapping at both ends", () => {
    renderStages();
    const selected = () =>
      screen
        .getAllByRole("tab")
        .find((tab) => tab.getAttribute("aria-selected") === "true")
        ?.getAttribute("data-stage");
    expect(selected()).toBe("execute");
    const tab = (stage: string) =>
      screen
        .getAllByRole("tab")
        .find((node) => node.getAttribute("data-stage") === stage)!;

    fireEvent.keyDown(tab("execute"), { key: "ArrowRight" });
    expect(selected()).toBe("intent");
    expect(document.activeElement).toBe(tab("intent"));

    fireEvent.keyDown(tab("intent"), { key: "ArrowLeft" });
    expect(selected()).toBe("execute");
    expect(document.activeElement).toBe(tab("execute"));

    fireEvent.keyDown(tab("execute"), { key: "ArrowLeft" });
    expect(selected()).toBe("audit");
    // Only the selected key is in the tab order.
    for (const stage of STAGES)
      expect(tab(stage).tabIndex).toBe(stage === "audit" ? 0 : -1);
  });

  it("keeps each stage key's name and text while the number badge stays out of the name", () => {
    renderStages();
    const tabs = screen.getAllByRole("tab");
    for (const [index, tab] of tabs.entries()) {
      const badge = tab.querySelector(".h3-stage-badge");
      expect(badge?.textContent).toBe(String(index + 1));
      expect(badge?.getAttribute("aria-hidden")).toBe("true");
      // The name is the label, and the visible name is the label's text unchanged, slash parts
      // included.
      const label = tab.getAttribute("aria-label")!;
      expect(tab.querySelector(":scope > span")?.textContent).toBe(label);
    }
  });

  it("keeps the four workspace commands as named tiles with their focus keys and handlers", () => {
    const onAction = renderStages();
    const text = stageChromeCatalog.en;
    const group = screen.getByRole("group", { name: text.actions });
    const keys: [string, string][] = [
      [text.validate, "workspace-validate"],
      [text.export, "workspace-export"],
      [text.copy, "workspace-copy"],
    ];
    for (const [name, key] of keys) {
      const tile = within(group).getByRole("button", { name });
      expect(tile.getAttribute("data-h3-focus-key")).toBe(key);
      expect(tile.classList.contains("h3-icon-button")).toBe(true);
      // A sidebar tile is not one of the editor's controls.
      expect(tile.hasAttribute("data-h3-nle-control")).toBe(false);
      expect(tile.hasAttribute("data-h3-nle-action")).toBe(false);
    }
    const input = within(group).getByLabelText(text.import);
    expect(input.getAttribute("type")).toBe("file");
    expect(input.getAttribute("data-h3-focus-key")).toBe("workspace-import");
    expect(input.closest("label")?.classList.contains("h3-icon-button")).toBe(
      true,
    );

    fireEvent.click(within(group).getByRole("button", { name: text.export }));
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: "export" }),
    );
  });

  it("keeps the validate tile's own description through its hover and focus description", () => {
    renderStages();
    const text = stageChromeCatalog.en;
    const validate = screen.getByRole("button", { name: text.validate });
    const ids = () =>
      (validate.getAttribute("aria-describedby") ?? "").split(/\s+/);
    expect(ids()).toContain("h3-expectation-audio");

    fireEvent.focus(validate);
    expect(ids()).toContain("h3-expectation-audio");
    expect(ids().length).toBe(2);

    fireEvent.blur(validate);
    expect(validate.getAttribute("aria-describedby")).toBe(
      "h3-expectation-audio",
    );
  });
});
