// A3 R-A: the host sidebar-width spec finds the drag handle of both splitter shapes. The lookup is
// the one function the spec sends into the page (`sidebarResizeHost.spec.ts`), so these rows run
// that same function on DOM elements shaped like each served frontend's splitter.
import { describe, expect, it } from "vitest";

import { findSplitterGutter } from "./e2e/journeys/host/splitterGutter";

/** A splitter group with the sidebar panel first, as both hosts render it. */
function group(handle: "reka" | "primevue" | "none", handleFirst = false) {
  const root = document.createElement("div");
  const panel = document.createElement("div");
  panel.className = "side-bar-panel";
  const separator = document.createElement("div");
  if (handle === "reka") {
    // The attribute set copied from the served 1.57.1 and 1.61.7 bundles (REPORT-I121 section 6).
    separator.setAttribute("data-panel-resize-handle-id", "reka:r1");
    separator.setAttribute("data-panel-resize-handle-enabled", "true");
    separator.setAttribute("data-resize-handle", "");
    separator.setAttribute("data-resize-handle-state", "inactive");
  } else if (handle === "primevue") {
    separator.className = "p-splitter-gutter";
  }
  const other = document.createElement("div");
  other.className = "graph-canvas-panel";
  if (handle === "none") root.append(panel, other);
  else if (handleFirst) root.append(separator, panel, other);
  else root.append(panel, separator, other);
  return { panel, separator };
}

describe("host sidebar gutter lookup", () => {
  it("finds the Reka resize handle after the panel", () => {
    const { panel, separator } = group("reka");
    expect(findSplitterGutter(panel)).toEqual({
      element: separator,
      lookup: "reka_handle",
      side: "right",
    });
  });

  it("finds the Reka resize handle before the panel", () => {
    const { panel, separator } = group("reka", true);
    expect(findSplitterGutter(panel)).toEqual({
      element: separator,
      lookup: "reka_handle",
      side: "left",
    });
  });

  it("keeps finding the PrimeVue gutter on an older host", () => {
    const { panel, separator } = group("primevue");
    expect(findSplitterGutter(panel)).toEqual({
      element: separator,
      lookup: "primevue_gutter",
      side: "right",
    });
    const before = group("primevue", true);
    expect(findSplitterGutter(before.panel)).toMatchObject({
      lookup: "primevue_gutter",
      side: "left",
    });
  });

  it("names a missing handle instead of passing it", () => {
    const { panel } = group("none");
    expect(findSplitterGutter(panel)).toEqual({
      element: null,
      lookup: "none",
      side: null,
    });
  });

  it("is self-contained, because the spec sends its source into the page", () => {
    // A closure or an import in the function would make the page-side copy throw on a host.
    const rebuilt = new Function(
      `return (${findSplitterGutter.toString()});`,
    )() as typeof findSplitterGutter;
    const { panel, separator } = group("reka");
    expect(rebuilt(panel).element).toBe(separator);
  });
});
