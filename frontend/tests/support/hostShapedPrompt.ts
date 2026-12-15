import {
  subgraphDefinitions,
  type Json,
} from "../../src/host/templateGraphTopology";

/**
 * A prompt shaped like the one the host compiles from a template workflow (, gate A7 qualification).
 *
 * This is the repository's own model of the host's flatten, not the host's: it exists so the supplied-host
 * reader of a queued prompt is run, before any window, over a graph with the real templates' subgraph
 * structure (inner nodes named `<instance>:<inner>`, a promoted widget carrying its value from the
 * instance). It proves the reader can follow that structure. It cannot prove what the host emits, which
 * only the window reads; a defect of this model would show there, never as a pass here.
 */
export type HostShapedPrompt = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;

type Origin = Readonly<{ origin: number; slot: number }>;

/** Link id to its origin, from either row shape a workflow uses: `[id, origin, slot, ...]` or an object. */
function origins(links: unknown): Map<number, Origin> {
  const table = new Map<number, Origin>();
  for (const link of (Array.isArray(links) ? links : []) as unknown[]) {
    if (Array.isArray(link))
      table.set(Number(link[0]), {
        origin: Number(link[1]),
        slot: Number(link[2]),
      });
    else if (typeof link === "object" && link !== null) {
      const row = link as Json;
      table.set(Number(row.id), {
        origin: Number(row.origin_id),
        slot: Number(row.origin_slot),
      });
    } else throw new Error("a link row this model cannot place");
  }
  return table;
}

/** Every widget a node carries by name, from the name-indexed mirror every real node has. */
const widgetsOf = (node: Json): Record<string, unknown> => ({
  ...((node.widgets_values_named as Json | undefined) ?? {}),
});

export function hostShapedPrompt(workflow: Json): HostShapedPrompt {
  const prompt: HostShapedPrompt = {};
  const definitions = new Map<string, Json>();
  for (const definition of subgraphDefinitions(workflow))
    definitions.set(String(definition.id), definition);
  const topLevel = origins(workflow.links);
  for (const node of (workflow.nodes ?? []) as Json[]) {
    const definition = definitions.get(String(node.type));
    if (definition === undefined) {
      const inputs = widgetsOf(node);
      for (const port of (node.inputs ?? []) as Json[]) {
        const row =
          port.link === null || port.link === undefined
            ? undefined
            : topLevel.get(Number(port.link));
        if (row !== undefined)
          inputs[String(port.name)] = [String(row.origin), row.slot];
      }
      prompt[String(node.id)] = { class_type: String(node.type), inputs };
      continue;
    }
    // An instance of a subgraph: one level, which is all the pinned templates use.
    const inner = origins(definition.links);
    const promoted = widgetsOf(node);
    for (const child of (definition.nodes ?? []) as Json[]) {
      const inputs = widgetsOf(child);
      for (const port of (child.inputs ?? []) as Json[]) {
        if (port.link === null || port.link === undefined) continue;
        const row = inner.get(Number(port.link));
        if (row === undefined) continue;
        if (row.origin === -10) {
          // A subgraph input: a promoted widget supplies its value from the instance; any other input is
          // wired from outside the subgraph, which no row of the Lightning path reads.
          const name = String((definition.inputs as Json[])[row.slot]?.name);
          if (Object.hasOwn(promoted, name))
            inputs[String(port.name)] = promoted[name];
          else delete inputs[String(port.name)];
        } else
          inputs[String(port.name)] = [
            `${String(node.id)}:${row.origin}`,
            row.slot,
          ];
      }
      prompt[`${String(node.id)}:${String(child.id)}`] = {
        class_type: String(child.type),
        inputs,
      };
    }
  }
  return prompt;
}
