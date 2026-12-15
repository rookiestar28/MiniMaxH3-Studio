import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  NleIconButton,
  NleIconGroup,
} from "../src/components/nle/NleIconActions";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function subject() {
  vi.useFakeTimers();
  const view = render(
    <>
      <button>Outside</button>
      {["First", "Second"].map((label) => (
        <NleIconGroup key={label} label={label}>
          <NleIconButton
            icon="add"
            label={label}
            description={`${label} description`}
            hue="edit"
            control={label}
            disabled={false}
            onActivate={() => {}}
          />
        </NleIconGroup>
      ))}
    </>,
  );
  // Spies forward native registrations. Count identity and capture together, not merely calls.
  const added = vi.spyOn(document, "addEventListener");
  const removed = vi.spyOn(document, "removeEventListener");
  const listeners = () => {
    const active = new Set(
      added.mock.calls
        .filter(([type, , capture]) => type === "keydown" && capture === true)
        .map(([, listener]) => listener),
    );
    for (const [type, listener, capture] of removed.mock.calls)
      if (type === "keydown" && capture === true) active.delete(listener);
    return active.size;
  };
  const button = (label: string) => view.getByRole("button", { name: label });
  const hover = (label: string) => {
    fireEvent.pointerEnter(button(label).parentElement!);
    act(() => vi.advanceTimersByTime(300));
  };
  const tips = () => view.queryAllByRole("tooltip");
  return { view, button, hover, tips, listeners };
}

it("dismisses hover from outside focus and consumes only the visible description's Escape", () => {
  const { button, hover, tips, listeners } = subject();
  const outside = button("Outside");
  act(() => outside.focus());
  expect(fireEvent.keyDown(outside, { key: "Escape" })).toBe(true);
  expect(listeners()).toBe(0);
  hover("First");
  expect(tips()).toHaveLength(1);
  expect(listeners()).toBe(1);
  expect(fireEvent.keyDown(outside, { key: "x" })).toBe(true);
  expect(tips()).toHaveLength(1);
  expect(fireEvent.keyDown(outside, { key: "Escape" })).toBe(false);
  expect(tips()).toHaveLength(0);
  expect(listeners()).toBe(0);
  expect(button("First").getAttribute("aria-describedby")).toBeNull();
  expect(document.activeElement).toBe(outside);
  expect(fireEvent.keyDown(outside, { key: "Escape" })).toBe(true);
});

it("removes the listener on pointer close and visible unmount, with no pending-hover listener", () => {
  const { view, button, hover, tips, listeners } = subject();
  fireEvent.pointerEnter(button("First").parentElement!);
  expect(listeners()).toBe(0);
  expect(tips()).toHaveLength(0);
  act(() => vi.advanceTimersByTime(300));
  expect(listeners()).toBe(1);
  fireEvent.pointerLeave(button("First").closest(".h3-icon-group")!, {
    clientX: -100,
    clientY: -100,
    pointerType: "mouse",
  });
  expect(tips()).toHaveLength(0);
  expect(listeners()).toBe(0);
  hover("First");
  expect(listeners()).toBe(1);
  view.unmount();
  expect(listeners()).toBe(0);
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(true);
});

it("keeps one listener across hover refresh and group transfer, then disarms it on focus", () => {
  const { button, hover, tips, listeners } = subject();
  hover("First");
  expect(listeners()).toBe(1);
  hover("First");
  expect(listeners()).toBe(1);
  hover("Second");
  expect(tips()).toHaveLength(1);
  expect(tips()[0]!.textContent).toBe("Second description");
  expect(listeners()).toBe(1);
  expect(button("First").getAttribute("aria-describedby")).toBeNull();
  act(() => button("Second").focus());
  expect(tips()).toHaveLength(1);
  expect(listeners()).toBe(0);
  fireEvent.keyDown(button("Second"), { key: "Escape" });
  expect(tips()).toHaveLength(0);
  expect(listeners()).toBe(0);
});

it("cancels a pending hover on unmount without acquiring document Escape", () => {
  const { view, button, listeners } = subject();
  fireEvent.pointerEnter(button("First").parentElement!);
  view.unmount();
  act(() => vi.advanceTimersByTime(300));
  expect(listeners()).toBe(0);
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(true);
});
