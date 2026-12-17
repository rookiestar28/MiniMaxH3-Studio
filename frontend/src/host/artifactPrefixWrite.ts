/** Where one run's video is saved: the sink's own prefix widget, and nothing else. */
import { nodeList, type Json } from "./templateGraphTopology";
import { writeWidgetValue } from "./widgetValueWrite";

/**
 * Point the template's artifact sink at this run's own output location.
 *
 * The prefix is the sink's first widget on every pinned template
 * (`video/MiniMax_H3` by default), and there is exactly one sink -- which App
 * Mode independently requires of the compiled prompt. The slot is positional
 * because the template's serialized node is the only place the value lives on
 * a frontend older than 1.61.2; the single-sink requirement is what keeps that
 * write from landing on some other node's first widget. A node that also
 * carries a named map (`filename_prefix`) is written there too, because the
 * frontends that restore by name would otherwise bring the template's default
 * location back.
 */
export function applyArtifactPrefix(workflow: Json, prefix: string): boolean {
  const sinks = nodeList(workflow).filter((node) => node.type === "SaveVideo");
  if (sinks.length !== 1) return false;
  const sink = sinks[0]!;
  const widgets = sink.widgets_values;
  if (
    !Array.isArray(widgets) ||
    widgets.length === 0 ||
    typeof widgets[0] !== "string"
  )
    return false;
  writeWidgetValue(sink, 0, "filename_prefix", prefix);
  return true;
}
