/**
 * Two models of how a ComfyUI frontend restores a serialized node's widget values.
 *
 * `positional` is what frontends 1.57.1 through 1.59.x do: the values come from `widgets_values` by
 * slot. `named_first` is what 1.61.2 and later do while `Comfy.Workflow.NamedValuesRestore` is on
 * (its default there): a widget whose name the node's `widgets_values_named` carries takes that
 * value, and only the others fall back to their slot. A repository write is correct on both only
 * when the two copies agree, which is what the rows built on these models assert.
 */

export type RestoreModel = "positional" | "named_first";

type Json = Record<string, unknown>;

export const RESTORE_MODELS: readonly RestoreModel[] = [
  "positional",
  "named_first",
];

/** The value each named widget restores to, in slot order of `names`. */
export function restoreWidgets(
  node: Json,
  names: readonly string[],
  model: RestoreModel,
): Record<string, unknown> {
  const positional = Array.isArray(node.widgets_values)
    ? node.widgets_values
    : [];
  const named =
    typeof node.widgets_values_named === "object" &&
    node.widgets_values_named !== null &&
    !Array.isArray(node.widgets_values_named)
      ? (node.widgets_values_named as Json)
      : undefined;
  const restored: Record<string, unknown> = {};
  names.forEach((name, index) => {
    restored[name] =
      model === "named_first" &&
      named !== undefined &&
      Object.hasOwn(named, name)
        ? named[name]
        : positional[index];
  });
  return restored;
}

/**
 * Give every node of a known type the named map a 1.61 host serializes for it: the node's own
 * positional values zipped with that type's widget names. A node of another type is left alone.
 * Returns the same workflow object so a fixture can be built in one expression.
 */
export function withNamedWidgetMaps<T extends Json>(
  workflow: T,
  namesByType: Readonly<Record<string, readonly string[]>>,
): T {
  const visit = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes as Json[]) {
      const names = namesByType[String(node.type)];
      const values = node.widgets_values;
      if (names === undefined || !Array.isArray(values)) continue;
      node.widgets_values_named = Object.fromEntries(
        names.map((name, index) => [name, values[index]]),
      );
    }
  };
  visit(workflow.nodes);
  const definitions = workflow.definitions as Json | undefined;
  if (Array.isArray(definitions?.subgraphs))
    for (const definition of definitions.subgraphs as Json[])
      visit(definition.nodes);
  return workflow;
}
