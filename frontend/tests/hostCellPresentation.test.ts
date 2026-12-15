import { afterEach, describe, expect, it } from "vitest";

import { createHostThemeController } from "../src/host/hostTheme";
import {
  presentationMismatch,
  readHostThemeSignal,
  readRenderedPresentation,
  setHostThemeSignal,
} from "./e2e/host/cellPresentation";

const html = document.documentElement;
let dispose: (() => void) | undefined;

function mount(): void {
  document.body.innerHTML =
    '<div id="h3-context-e2e-container"><section class="h3c" lang="en"></section></div>';
  html.classList.add("dark-theme");
  dispose = createHostThemeController(
    document.querySelector<HTMLElement>(".h3c")!,
  );
}
const observed = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  dispose?.();
  html.classList.remove("dark-theme");
  html.removeAttribute("style");
  html.removeAttribute("lang");
  delete html.dataset.h3Theme;
  document.body.innerHTML = "";
});

describe("a layout-matrix cell takes effect or fails (planner ruling REPLY-2201)", () => {
  it("fails a cell whose switch has no effect", async () => {
    mount();
    // What the matrix used to set: the product reads neither.
    html.lang = "zh-TW";
    html.dataset.h3Theme = "light";
    await observed();
    expect(
      presentationMismatch(
        { locale: "zh-TW", theme: "light" },
        readRenderedPresentation(),
      ),
    ).toEqual([
      "locale: cell zh-TW, rendered en",
      "theme: cell light, rendered dark",
    ]);
  });

  it("switches the theme through the signal the product reads", async () => {
    mount();
    const before = readHostThemeSignal();
    setHostThemeSignal("light");
    await observed();
    expect(
      presentationMismatch(
        { locale: "en", theme: "light" },
        readRenderedPresentation(),
      ),
    ).toEqual([]);
    setHostThemeSignal(before);
    await observed();
    expect(readRenderedPresentation().theme).toBe("dark");
  });
});
