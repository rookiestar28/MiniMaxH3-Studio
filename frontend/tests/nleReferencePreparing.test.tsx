import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NleReferencePreparing } from "../src/components/nle/NleReferencePreparing";
import { nleCopy } from "../src/components/nle/nleCopy";

afterEach(cleanup);

describe("reference video preparing view", () => {
  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "shows progress, the count and one Cancel in %s",
    (locale) => {
      const text = nleCopy(locale).summary.preparing;
      const onCancel = vi.fn();
      const { container } = render(
        <NleReferencePreparing
          locale={locale}
          preparing={{
            progressBp: 4210,
            sourcesDone: 1,
            sourcesTotal: 3,
            cancelling: false,
          }}
          onCancel={onCancel}
        />,
      );
      expect(screen.getByRole("status").textContent).toContain("42");
      const bar = container.querySelector("progress");
      expect(bar?.getAttribute("value")).toBe("4210");
      expect(bar?.getAttribute("aria-label")).toBe(text.title);
      expect(
        container.querySelector("[data-h3-nle-preparing-count]")?.textContent,
      ).toContain("2");
      fireEvent.click(screen.getByRole("button", { name: text.cancel }));
      expect(onCancel).toHaveBeenCalledTimes(1);
    },
  );

  it("never shows a full bar before the job succeeds and disables Cancel while cancelling", () => {
    render(
      <NleReferencePreparing
        locale="en"
        preparing={{
          progressBp: 9999,
          sourcesDone: 0,
          sourcesTotal: 0,
          cancelling: true,
        }}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe(
      nleCopy("en").summary.preparing.cancelling,
    );
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(document.querySelector("[data-h3-nle-preparing-count]")).toBeNull();
  });
});
