/**
 * Which drag handle of the host's splitter sits beside a sidebar panel, for both splitter shapes.
 *
 * - The Reka splitter (frontend 1.57.1 and later, including every currently served frontend) puts a
 *   resize handle with `data-panel-resize-handle-id` next to the panel.
 * - The PrimeVue splitter (older hosts) puts an element with `p-splitter-gutter` there.
 *
 * CRITICAL: both shapes are found and the match is named. A lookup written for one shape fails
 * closed on every host of the other and hides the sidebar follow, tiling and drag observations:
 * this spec's PrimeVue-only lookup returned no gutter on both served frontends on 2026-11-26.
 * Do not let a missing gutter pass; `none` must keep failing the row.
 *
 * SELF-CONTAINED: the spec sends this function's source into the page, and the unit rows run the
 * same function on DOM elements, so it may use no import, no closure and no helper.
 */
export type SplitterGutterLookup = "reka_handle" | "primevue_gutter" | "none";

export function findSplitterGutter(panel: Element): {
  element: Element | null;
  lookup: SplitterGutterLookup;
  side: "right" | "left" | null;
} {
  const next = panel.nextElementSibling;
  const previous = panel.previousElementSibling;
  const rekaHandle = "[data-panel-resize-handle-id]";
  if (next !== null && next.matches(rekaHandle))
    return { element: next, lookup: "reka_handle", side: "right" };
  if (previous !== null && previous.matches(rekaHandle))
    return { element: previous, lookup: "reka_handle", side: "left" };
  if (next !== null && next.classList.contains("p-splitter-gutter"))
    return { element: next, lookup: "primevue_gutter", side: "right" };
  if (previous !== null && previous.classList.contains("p-splitter-gutter"))
    return { element: previous, lookup: "primevue_gutter", side: "left" };
  return { element: null, lookup: "none", side: null };
}
