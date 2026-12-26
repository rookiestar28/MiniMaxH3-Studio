// The canvas a longer video replaced, kept so that the next Start can work from it again.
//
// Each segment write replaces the whole tab with that segment's graph, and nothing writes the user's
// workflow back when the film ends. A film from frames, references or the own video reads its media
// from the canvas, starting at the Product Shell of the imported Context, so a second Start on the
// film's own canvas cannot find it. This module keeps, in memory only and per open
// workflow tab, the canvas a film replaced and the identity of every canvas that film's children
// left, and the first is written back only over one of the second.

import {
  type AppModeApp,
  AppModeError,
  fingerprint,
  snapshotGraph,
} from "./appModeContract";
import {
  captureGraphWriteAuthority,
  type OwnedGraphConfigure,
  writeValidatedGraph,
} from "./canvasOwnedWrite";
import { isManagedSegmentGraph, locateCanvasAnchors } from "./canvasParameters";
import { withoutDerivedSlotTypes } from "./ownedGraphIdentity";
import { scopesOf } from "./templateAcceleration";

type Json = Record<string, unknown>;

// What the host writes by itself: its counters, and on a node the size (a preview grows its node),
// the execution order and the named copy of the widget values.
const HOST_GRAPH_KEYS = ["revision", "last_node_id", "last_link_id", "state"];
const HOST_NODE_KEYS = ["size", "order", "widgets_values_named"];
// CRITICAL: `extra` is not host metadata as a whole. In the 0.4 workflow format it holds the user's
// reroutes (`reroutes`, `linkExtensions`) and group node definitions (`groupNodes`), so only the
// keys the host writes itself are left out: the camera, the stamp the host adds while it builds a
// prompt, and the renderer's layout note.
const HOST_EXTRA_KEYS = ["ds", "frontendVersion", "workflowRendererVersion"];

function record(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function rowId(row: unknown): string {
  return String(Array.isArray(row) ? row[0] : record(row)?.id);
}

// The host moves a node or link to the end of its list when the user only clicks it.
function byId(rows: readonly unknown[]): unknown[] {
  return [...rows].sort((left, right) =>
    rowId(left).localeCompare(rowId(right)),
  );
}

function authoredNode(value: unknown): unknown {
  const node = record(value);
  if (node === undefined) return value;
  const copy: Json = { ...node };
  for (const key of HOST_NODE_KEYS) delete copy[key];
  // ImageCropV2 saves four helper numbers behind its authored region and rewrites them itself.
  // Only that shape is cut: any other widget of any node stays part of the identity.
  const widgets = copy.widgets_values;
  if (
    copy.type === "ImageCropV2" &&
    Array.isArray(widgets) &&
    widgets.length === 5 &&
    widgets.slice(1).every((item) => Number.isFinite(item))
  )
    copy.widgets_values = widgets.slice(0, 1);
  return copy;
}

function authoredGraph(value: unknown): unknown {
  const graph = record(value);
  if (graph === undefined) return value;
  const copy: Json = { ...graph };
  for (const key of HOST_GRAPH_KEYS) delete copy[key];
  const extra = record(copy.extra);
  if (extra !== undefined) {
    const authored: Json = { ...extra };
    for (const key of HOST_EXTRA_KEYS) delete authored[key];
    // An `extra` that held only the host's keys is the same as none.
    if (Object.keys(authored).length === 0) delete copy.extra;
    else copy.extra = authored;
  }
  if (Array.isArray(copy.nodes))
    copy.nodes = byId(copy.nodes.map(authoredNode));
  if (Array.isArray(copy.links)) copy.links = byId(copy.links);
  const definitions = record(copy.definitions);
  if (definitions !== undefined && Array.isArray(definitions.subgraphs))
    copy.definitions = {
      ...definitions,
      subgraphs: definitions.subgraphs.map(authoredGraph),
    };
  return copy;
}

/**
 * What a serialized canvas holds as far as its user is concerned: node ids, types, positions, modes,
 * flags, colours, widget values, links, groups and subgraph definitions.
 *
 * CRITICAL: a change the user can make must change this value, because it is the only thing that
 * stands between their canvas and an overwrite. Leave out only what the host is known to write.
 */
export function canvasContentIdentity(serialized: unknown): string {
  return fingerprint(authoredGraph(withoutDerivedSlotTypes(serialized)));
}

// The modes under which the host replaces a widget's value when it queues a prompt, before or after
// the queue by the user's setting (`control_after_generate`).
const HOST_CONTROL_MODES = new Set([
  "randomize",
  "increment",
  "decrement",
  "increment-wrap",
]);

function blank(values: unknown, index: number): void {
  if (Array.isArray(values) && index >= 0 && index < values.length)
    values[index] = null;
}

/**
 * The content identity with the values the host rewrites at a queue left out, so that a film's canvas
 * is still recognized after its user ran it.
 *
 * IMPORTANT: for recognition only. Two canvases that differ in a seed are equal here, so it may never
 * decide a write: the put-back must not replace a canvas whose seed the user changed.
 */
function recognitionIdentity(serialized: unknown): string {
  const copy = record(snapshotGraph(serialized));
  if (copy === undefined) throw new Error("the canvas cannot be copied");
  // The seed the sampler reads, wherever the template holds it. A seed promoted to a subgraph
  // instance is stored there without its control value.
  for (const family of ["image_to_video", "reference_to_video"] as const)
    for (const anchor of locateCanvasAnchors(copy, family))
      for (const { node, index } of anchor.slots.noise_seed ?? [])
        blank(node.widgets_values, index);
  for (const scope of scopesOf(copy))
    for (const { widgets_values: values } of scope.nodes)
      if (Array.isArray(values))
        values.forEach((mode, index) => {
          if (HOST_CONTROL_MODES.has(mode as string)) blank(values, index - 1);
        });
  return canvasContentIdentity(copy);
}

/** The kept workflow could not be written back, so what the canvas holds is unknown. */
export class CanvasNotRestoredError extends Error {
  readonly code = "canvas_not_restored";
  constructor() {
    super("canvas_not_restored");
    this.name = "CanvasNotRestoredError";
  }
}

export function createUserCanvasKeeper() {
  type Kept = { source: unknown; left: Set<string>; recognized: Set<string> };
  // Memory only: never stored, logged or exported. One record per tab, replaced by the next film.
  const kept = new Map<object, Kept>();
  /** Whether `shown` is a segment's graph that this record's film left, run since or not. */
  const isFilms = (held: Kept, shown: () => unknown): boolean => {
    try {
      const graph = record(shown());
      // A user's own workflow saves elsewhere, so it is never taken for a film's.
      return (
        graph !== undefined &&
        isManagedSegmentGraph(graph) &&
        held.recognized.has(recognitionIdentity(graph))
      );
    } catch {
      return false;
    }
  };
  return {
    /** The canvas to write back over `shown`, or `undefined` where nothing may be written. */
    sourceFor(workflow: object, shown: unknown): unknown {
      const held = kept.get(workflow);
      if (held === undefined) return undefined;
      try {
        return held.left.has(canvasContentIdentity(shown))
          ? held.source
          : undefined;
      } catch {
        // A canvas whose identity cannot be read is no film's: the Start goes on as without one.
        return undefined;
      }
    },
    /**
     * One film that replaces `source`. The answer reports each canvas a child leaves. The film takes
     * the tab's record at its first report, so a Start that writes nothing changes nothing, and a
     * canvas restored to an earlier child's is still one of the film's.
     */
    film(workflow: object, source: unknown): (shown: unknown) => void {
      const own: Kept = { source, left: new Set(), recognized: new Set() };
      return (shown) => {
        own.left.add(canvasContentIdentity(shown));
        kept.set(workflow, own);
        try {
          own.recognized.add(recognitionIdentity(shown));
        } catch {
          // Only a later run of it goes unrecognized; the put-back reads the record above.
          return;
        }
      };
    },
    /** Whether the tab shows a segment's graph that a film left on it, run since or not. */
    leftByFilm(workflow: object, shown: () => unknown): boolean {
      // The canvas is read only on a tab that a film wrote into.
      const held = kept.get(workflow);
      return held !== undefined && isFilms(held, shown);
    },
    /**
     * The workflow a film replaced, where the tab still shows that film's canvas, run since or
     * not. For the record only: `sourceFor` alone says what may be written back.
     */
    replacedBy(workflow: object, shown: unknown): unknown {
      const held = kept.get(workflow);
      return held !== undefined && isFilms(held, () => shown)
        ? held.source
        : undefined;
    },
    /** Forgets the tabs that are no longer open. */
    forgetClosed(openWorkflows: unknown): void {
      if (!Array.isArray(openWorkflows)) return;
      for (const workflow of [...kept.keys()])
        if (!openWorkflows.includes(workflow)) kept.delete(workflow);
    },
  };
}

/** Writes the kept canvas back on the tab it came from, as a write of this extension's own. */
export async function putBackCanvas(
  app: AppModeApp,
  source: unknown,
  workflow: object,
  beginConfigure: OwnedGraphConfigure,
): Promise<void> {
  const authority = captureGraphWriteAuthority(app, beginConfigure);
  // The host is handed a copy: it may write into the object it loads.
  const candidate = snapshotGraph(source);
  if (authority.workflow !== workflow || candidate === undefined)
    throw new AppModeError(
      "stale_graph",
      "the workflow changed before its canvas could be put back",
    );
  await writeValidatedGraph(app, candidate, authority);
}
