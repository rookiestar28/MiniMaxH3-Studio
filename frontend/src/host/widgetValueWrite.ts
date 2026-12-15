/**
 * Writes into a serialized template node's widget values.
 *
 * CRITICAL: a template node can carry two copies of its widget state. `widgets_values` holds them by
 * position and `widgets_values_named` holds them by widget name. ComfyUI frontend 1.61.2 and later
 * restore the named copy first (`Comfy.Workflow.NamedValuesRestore` defaults to on there), so a write
 * that changes only the positional array is undone when the graph loads: the chosen duration, the
 * resolved model file, the cleared prompt, the media file or the output location comes back as the
 * template's own value, with no error anywhere. The repository's writers into a template node's
 * widget values go through this module so the two copies move together. One keeps its own
 * mirroring: the official asset resolver refuses a node whose map lacks the key
 * (`malformed_loader_seam`) instead of reporting it, and its write sits inside that refusal.
 *
 * Three rules keep the change backward compatible, and breaking any of them is the tempting
 * simplification to avoid:
 * - A node with no named map is written positionally and stays without one. This module never
 *   creates the map, so an older frontend, and any graph serialized before the map existed, gets
 *   the same bytes as before.
 * - Only a key the map already carries is written. A name the map lacks is reported as missing and
 *   never added, because a key invented here would be restored over a widget it does not describe.
 *   Nothing is refused: the positional write stands, and the caller or a test reads the result.
 * - Values are written exactly as given. The frontend coerces numeric and boolean strings back to
 *   typed values on restore, and a writer that stringified a number would hand it a second,
 *   different value to coerce.
 *
 * The module imports nothing from the host graph code on purpose: the writers it serves import it.
 */

type WidgetNode = Record<string, unknown>;

/**
 * The widget names of the node classes whose whole widget array the repository replaces, in slot
 * order, exactly as the official templates key them in `widgets_values_named`. A class missing here
 * has no name to mirror under, so a caller that wrote a class not listed leaves its named map stale;
 * add the class here when a writer starts to replace its array. `LoadAudio` carries a third
 * positional slot, a UI-only widget the official map does not name, and it is reported as unnamed.
 * Writers that change a single slot pass their one name where they write.
 */
export const TEMPLATE_WIDGET_NAMES = Object.freeze({
  ImageScaleToTotalPixels: Object.freeze([
    "upscale_method",
    "megapixels",
    "resolution_steps",
  ]),
  LoadAudio: Object.freeze(["audio", "upload"]),
  LoadImage: Object.freeze(["image", "upload"]),
  LoadVideo: Object.freeze(["file", "upload"]),
  PrimitiveFloat: Object.freeze(["value"]),
}) satisfies Readonly<Record<string, readonly string[]>>;

/** The names listed for `nodeType`, or none for a class the table does not carry. */
export function widgetNamesOf(nodeType: string): readonly string[] {
  return Object.hasOwn(TEMPLATE_WIDGET_NAMES, nodeType)
    ? (TEMPLATE_WIDGET_NAMES as Readonly<Record<string, readonly string[]>>)[
        nodeType
      ]!
    : [];
}

export type NamedMirrorResult = Readonly<{
  /**
   * `no_named_map`: the node has none, so only the positional array changed.
   * `mirrored`: every written slot was named and carried by the map.
   * `partial`: a map exists but some slot was not mirrored; see `missing` and `unnamed`.
   */
  state: "no_named_map" | "mirrored" | "partial";
  /** The keys of the named map that now carry the written values. */
  mirrored: readonly string[];
  /** Names the caller gave that the node's map does not carry. */
  missing: readonly string[];
  /** Written slots that have no name, so the map could not follow them. */
  unnamed: readonly number[];
}>;

const NO_NAMED_MAP: NamedMirrorResult = Object.freeze({
  state: "no_named_map",
  mirrored: Object.freeze([]),
  missing: Object.freeze([]),
  unnamed: Object.freeze([]),
});

function namedMapOf(node: WidgetNode): WidgetNode | undefined {
  if (!Object.hasOwn(node, "widgets_values_named")) return undefined;
  const named = node.widgets_values_named;
  return typeof named === "object" && named !== null && !Array.isArray(named)
    ? (named as WidgetNode)
    : undefined;
}

function mirror(
  node: WidgetNode,
  entries: readonly (readonly [string, unknown])[],
  unnamed: readonly number[],
): NamedMirrorResult {
  const named = namedMapOf(node);
  if (named === undefined) return NO_NAMED_MAP;
  const mirrored: string[] = [];
  const missing: string[] = [];
  const next: WidgetNode = { ...named };
  for (const [name, value] of entries) {
    if (Object.hasOwn(named, name)) {
      next[name] = value;
      mirrored.push(name);
    } else {
      missing.push(name);
    }
  }
  // A fresh object, never an edit in place: the map the template was loaded with may be shared.
  if (mirrored.length > 0) node.widgets_values_named = next;
  return {
    state:
      missing.length === 0 && unnamed.length === 0 ? "mirrored" : "partial",
    mirrored,
    missing,
    unnamed,
  };
}

/**
 * Change one slot of `node.widgets_values` and, when the node already carries a named map with
 * `name`, the same value under that name. Returns `undefined` and changes nothing when the node
 * has no positional array or the slot is not in it.
 */
export function writeWidgetValue(
  node: WidgetNode,
  index: number,
  name: string,
  value: unknown,
): NamedMirrorResult | undefined {
  const current = node.widgets_values;
  if (
    !Array.isArray(current) ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= current.length
  )
    return undefined;
  // The array the template was loaded with may be shared, so it is copied and never edited.
  const next: unknown[] = [...current];
  next[index] = value;
  node.widgets_values = next;
  return mirror(node, [[name, value]], []);
}

/**
 * Replace `node.widgets_values` with `values` and mirror each value whose slot has a name in
 * `names` (slot order) into the named map the node already carries. Slots past `names` stay
 * unnamed and are reported as such. A name whose slot lies past the end of `values` is not
 * written: its named value stays as the node carried it, because there is no new value for it.
 */
export function writeWidgetValues(
  node: WidgetNode,
  names: readonly string[],
  values: readonly unknown[],
): NamedMirrorResult {
  node.widgets_values = [...values];
  const entries: (readonly [string, unknown])[] = [];
  const unnamed: number[] = [];
  values.forEach((value, index) => {
    const name = names[index];
    if (name === undefined) unnamed.push(index);
    else entries.push([name, value]);
  });
  return mirror(node, entries, unnamed);
}
