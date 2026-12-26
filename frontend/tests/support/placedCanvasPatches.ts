/**
 * The edit a user makes to a placed canvas: model patches inserted on the guider's model path, in the
 * graph that holds the guider (the root for the flat reference template, the subgraph definition for
 * the frame templates). Structure only: ids and links follow the file's own shapes (tuple links at the
 * root, object links in a definition).
 */
type Json = Record<string, unknown>;

export type PatchSpec =
  | Readonly<{ kind: "lora"; name: string; strength: number }>
  | Readonly<{ kind: "sigma_shift"; video: number; audio: number }>;

const isGuider = (node: Json): boolean => /Guider$/.test(String(node.type));

type Holder = Readonly<{ nodes: Json[]; links: unknown[]; tuple: boolean }>;

function holderOfGuider(workflow: Json): Holder {
  const definitions = ((workflow.definitions as Json | undefined)?.subgraphs ??
    []) as Json[];
  const candidates: Holder[] = [
    {
      nodes: workflow.nodes as Json[],
      links: workflow.links as unknown[],
      tuple: true,
    },
    ...definitions.map((definition) => ({
      nodes: definition.nodes as Json[],
      links: definition.links as unknown[],
      tuple: false,
    })),
  ];
  const holder = candidates.find((candidate) => candidate.nodes.some(isGuider));
  if (holder === undefined) throw new Error("no guider in the graph");
  return holder;
}

const linkId = (row: unknown): number =>
  Array.isArray(row) ? Number(row[0]) : Number((row as Json).id);

/** Insert `specs` between the guider's model producer and the guider, first spec upstream. */
export function insertPatches(
  workflow: Json,
  specs: readonly PatchSpec[],
): number[] {
  const holder = holderOfGuider(workflow);
  const guider = holder.nodes.find(isGuider)!;
  const modelInput = (guider.inputs as Json[]).find(
    (input) => input.name === "model",
  )!;
  const oldLinkId = Number(modelInput.link);
  const oldRow = holder.links.find((row) => linkId(row) === oldLinkId)!;
  let nextNode = Math.max(...holder.nodes.map((node) => Number(node.id))) + 1;
  let nextLink = Math.max(...holder.links.map(linkId)) + 1;
  const makeLink = (id: number, from: number, to: number): unknown =>
    holder.tuple
      ? [id, from, 0, to, 0, "MODEL"]
      : {
          id,
          origin_id: from,
          origin_slot: 0,
          target_id: to,
          target_slot: 0,
          type: "MODEL",
        };
  const inserted = specs.map((spec): Json => ({
    id: nextNode++,
    type: spec.kind === "lora" ? "LoraLoaderModelOnly" : "MiniMaxH3SigmaShift",
    mode: 0,
    inputs: [{ name: "model", type: "MODEL", link: null }],
    outputs: [{ name: "MODEL", type: "MODEL", links: [] as number[] }],
    widgets_values:
      spec.kind === "lora"
        ? [spec.name, spec.strength]
        : [spec.video, spec.audio],
  }));
  const first = inserted[0]!;
  const last = inserted[inserted.length - 1]!;
  // The old link now ends at the first patch; the last patch feeds the guider by a new link.
  if (Array.isArray(oldRow)) {
    oldRow[3] = first.id;
    oldRow[4] = 0;
  } else {
    (oldRow as Json).target_id = first.id;
    (oldRow as Json).target_slot = 0;
  }
  ((first.inputs as Json[])[0] as Json).link = oldLinkId;
  for (let index = 0; index + 1 < inserted.length; index += 1) {
    const id = nextLink++;
    holder.links.push(
      makeLink(
        id,
        Number(inserted[index]!.id),
        Number(inserted[index + 1]!.id),
      ),
    );
    (((inserted[index]!.outputs as Json[])[0] as Json).links as number[]).push(
      id,
    );
    ((inserted[index + 1]!.inputs as Json[])[0] as Json).link = id;
  }
  const finalLink = nextLink++;
  holder.links.push(makeLink(finalLink, Number(last.id), Number(guider.id)));
  (((last.outputs as Json[])[0] as Json).links as number[]).push(finalLink);
  modelInput.link = finalLink;
  // `nodes` here is the graph's own array, so the new nodes belong to the graph.
  holder.nodes.push(...inserted);
  return inserted.map((node) => Number(node.id));
}
