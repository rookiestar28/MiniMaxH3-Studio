import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SettingsPage } from "../src/components/SettingsPage";
import {
  GENERATION_STEPS_DEFAULT,
  type GenerationStepsSnapshot,
} from "../src/host/generationSteps";

afterEach(cleanup);

const language = { status: "ready", value: "auto", pending: false } as const;

function ready(
  patch: Partial<GenerationStepsSnapshot> = {},
  normalSteps = 36,
): GenerationStepsSnapshot {
  return {
    status: "ready",
    enabled: true,
    steps: 6,
    pending: false,
    stepSettings: { ...GENERATION_STEPS_DEFAULT, normalSteps },
    ...patch,
  };
}

const WORDS = {
  en: { label: "Fast generation", steps: "Normal-mode steps" },
  "zh-TW": { label: "快速生成", steps: "一般模式步數" },
  "zh-CN": { label: "快速生成", steps: "普通模式步数" },
} as const;

describe("M26-23 Settings page fast generation control", () => {
  it("adds no row and no extra field when the page is given no fast generation binding", () => {
    const { container } = render(
      <SettingsPage locale="en" snapshot={language} onWrite={vi.fn()} />,
    );
    expect(container.querySelectorAll("select")).toHaveLength(1);
    expect(
      container.querySelector('[data-setting-id="H3.Context.FastGeneration"]'),
    ).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "%s shows a switch and a one-to-fifty normal-mode step field next to Language",
    (locale) => {
      const { container } = render(
        <SettingsPage
          locale={locale}
          snapshot={language}
          onWrite={vi.fn()}
          fastGeneration={ready({}, 24)}
          onFastGenerationWrite={vi.fn()}
        />,
      );
      const words = WORDS[locale];
      const toggle = screen.getByRole("switch", {
        name: words.label,
      }) as HTMLInputElement;
      expect(toggle.checked).toBe(true);
      const steps = screen.getByLabelText(words.steps) as HTMLSelectElement;
      expect(steps.value).toBe("24");
      expect(Array.from(steps.options).map((option) => option.value)).toEqual(
        Array.from({ length: 50 }, (_, index) => String(index + 1)),
      );
      const rows = Array.from(container.querySelectorAll("[data-setting-id]"));
      expect(rows.map((row) => row.getAttribute("data-setting-id"))).toEqual([
        "H3.Context.Language",
        "H3.Context.FastGeneration",
        "H3.Context.NormalModeSteps",
      ]);
    },
  );

  it("commits the switch and the step value only through the binding", async () => {
    const onWrite = vi.fn(async () => true);
    render(
      <SettingsPage
        locale="en"
        snapshot={language}
        onWrite={vi.fn()}
        fastGeneration={ready()}
        onFastGenerationWrite={onWrite}
      />,
    );
    await userEvent.click(
      screen.getByRole("switch", { name: "Fast generation" }),
    );
    expect(onWrite).toHaveBeenLastCalledWith({ enabled: false });
    await userEvent.selectOptions(
      screen.getByLabelText("Normal-mode steps"),
      "30",
    );
    expect(onWrite).toHaveBeenLastCalledWith({ normalSteps: 30 });
    expect(onWrite).toHaveBeenCalledTimes(2);
  });

  it("shows the stored off state", () => {
    render(
      <SettingsPage
        locale="en"
        snapshot={language}
        onWrite={vi.fn()}
        fastGeneration={ready({ enabled: false })}
        onFastGenerationWrite={vi.fn()}
      />,
    );
    expect(
      (
        screen.getByRole("switch", {
          name: "Fast generation",
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
  });

  it("disables both controls while a write is pending and when storage is unavailable", () => {
    const { rerender } = render(
      <SettingsPage
        locale="en"
        snapshot={language}
        onWrite={vi.fn()}
        fastGeneration={ready({ pending: true })}
        onFastGenerationWrite={vi.fn()}
      />,
    );
    const disabled = (): boolean[] => [
      (screen.getByRole("switch") as HTMLInputElement).disabled,
      (screen.getByLabelText("Normal-mode steps") as HTMLSelectElement)
        .disabled,
    ];
    expect(disabled()).toEqual([true, true]);
    rerender(
      <SettingsPage
        locale="en"
        snapshot={language}
        onWrite={vi.fn()}
        fastGeneration={ready({ status: "setting_storage_unavailable" })}
        onFastGenerationWrite={vi.fn()}
      />,
    );
    expect(disabled()).toEqual([true, true]);
    expect(screen.getByRole("status").textContent).toMatch(/unavailable/i);
  });

  it("says plainly when the write was not committed", () => {
    render(
      <SettingsPage
        locale="en"
        snapshot={language}
        onWrite={vi.fn()}
        fastGeneration={ready({ status: "write_failed" })}
        onFastGenerationWrite={vi.fn()}
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/not committed/i);
  });

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "%s copy names no file, path or weight",
    (locale) => {
      const { container } = render(
        <SettingsPage
          locale={locale}
          snapshot={language}
          onWrite={vi.fn()}
          fastGeneration={ready({ status: "write_failed" })}
          onFastGenerationWrite={vi.fn()}
        />,
      );
      const text = container.textContent ?? "";
      expect(text).toContain(WORDS[locale].label);
      expect(text).not.toMatch(/[\\/]|\.safetensors|\.json|\.gguf|models\//i);
    },
  );
});
