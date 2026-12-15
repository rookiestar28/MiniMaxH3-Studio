import { createHash } from "node:crypto";

import { segmentSeed } from "../../../src/host/segmentSeed";
import {
  FINISH,
  GUIDE,
  PIN_FRAMES,
  TAIL,
  type QueuedNode,
} from "./continuousSequenceChecks";

// The pure checks of the reference-film host journey (`journeys/host/referenceFilm.spec.ts`): a
// text-only long film that runs on reference mode, through the product's own UI. Each one reads a
// value the host or the product returned after a UI step. They live here so that
// `tests/referenceFilmChecks.test.ts` runs them offline, in the shapes the product's own builders
// give, before a booked host window does.

export const REFERENCE_NODE = "MiniMaxH3ReferenceToVideo";
export const STILL_SAVE_NODE = "save";
// The managed route's own inclusive ceilings (managedSequenceClient.ts); a count over them is
// refused by the product before it reaches the queue, so a recorded maximum can only sit at or
// under them. The journey records the maxima next to the plan's estimates.
export const OWNED_NODE_CEILING = 32;
export const OWNED_LINK_CEILING = 40;

export const FILM_FIXTURE_SCHEMA = "ReferenceFilmHostFixtureV1";
export type FilmKind = "text" | "user_reference";
export type FilmShot = Readonly<{
  text: string;
  startMilliseconds: number;
  endMilliseconds: number;
  hardBoundary: boolean;
}>;
export type FilmPlan = Readonly<{
  film: string;
  kind: FilmKind;
  targetSeconds: number;
  policy: string;
  shots: readonly FilmShot[];
  durations: readonly number[];
  /** The join of each boundary the product's planner must propose, in order. */
  boundaries: readonly ("cut" | "continuation_v1")[];
  /** Which text ran and why, as the run's README records it (never the text itself). */
  textRun: string;
}>;

const MAX_SHOT_TEXT = 8_192;
const FILM_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The film a fixture names, or null when the fixture does not fit: shots tile 0 to the target. */
export function filmPlan(value: unknown): FilmPlan | null {
  const fixture = value as Record<string, unknown> | null;
  if (fixture === null || typeof fixture !== "object") return null;
  const { film, kind, targetSeconds, policy, shots, durations, boundaries } =
    fixture;
  if (
    fixture.schema !== FILM_FIXTURE_SCHEMA ||
    typeof film !== "string" ||
    !FILM_KEY.test(film) ||
    (kind !== "text" && kind !== "user_reference") ||
    !Number.isSafeInteger(targetSeconds) ||
    typeof policy !== "string" ||
    typeof fixture.textRun !== "string" ||
    !Array.isArray(durations) ||
    durations.length < 2 ||
    durations.length > 15 ||
    !durations.every((item) => Number.isSafeInteger(item) && item > 0) ||
    durations.reduce((sum: number, item: number) => sum + item, 0) !==
      targetSeconds ||
    !Array.isArray(boundaries) ||
    boundaries.length !== durations.length - 1 ||
    !boundaries.every((item) => item === "cut" || item === "continuation_v1") ||
    !Array.isArray(shots) ||
    shots.length < 1 ||
    shots.length > 32
  )
    return null;
  let edge = 0;
  for (const shot of shots as Array<Record<string, unknown>>) {
    if (
      shot === null ||
      typeof shot !== "object" ||
      typeof shot.text !== "string" ||
      shot.text.length < 1 ||
      shot.text.length > MAX_SHOT_TEXT ||
      shot.startMilliseconds !== edge ||
      !Number.isSafeInteger(shot.endMilliseconds) ||
      (shot.endMilliseconds as number) <= edge ||
      typeof shot.hardBoundary !== "boolean"
    )
      return null;
    edge = shot.endMilliseconds as number;
  }
  if (edge !== (targetSeconds as number) * 1000) return null;
  return {
    film,
    kind,
    targetSeconds: targetSeconds as number,
    policy,
    shots: shots as FilmShot[],
    durations,
    boundaries,
    textRun: fixture.textRun,
  };
}

/** The shot boundaries of a plan, in milliseconds: every boundary the product must keep as a cut. */
export function shotChangeMilliseconds(plan: FilmPlan): number[] {
  return plan.shots.slice(1).map((shot) => shot.startMilliseconds);
}

export type QueuedKind = "still" | "child" | "other";

/** A queued API prompt as the journey tells it: the one-frame still, a segment child, or neither. */
export function classifyQueued(prompt: Record<string, QueuedNode>): QueuedKind {
  const nodes = Object.values(prompt);
  if (nodes.some((node) => node.class_type === REFERENCE_NODE)) return "child";
  const save = prompt[STILL_SAVE_NODE];
  if (
    save !== undefined &&
    save.class_type === "SaveImage" &&
    !nodes.some((node) => node.class_type === "SaveVideo")
  )
    return "still";
  return "other";
}

const isLink = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === "string" &&
  Number.isSafeInteger(value[1]);

/** Node and link counts of an API prompt: a link is an input holding `[node id, slot]`. */
export function graphCounts(prompt: Record<string, QueuedNode>) {
  let links = 0;
  for (const node of Object.values(prompt))
    for (const value of Object.values(node.inputs))
      if (isLink(value)) links += 1;
  return { nodes: Object.keys(prompt).length, links };
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** The content-free summary of one queued reference child: counts, numbers, booleans and digests. */
export function summarizeReferenceChild(prompt: Record<string, QueuedNode>) {
  const nodes = Object.values(prompt);
  const ofType = (type: string) =>
    nodes.filter((node) => node.class_type === type);
  const reference = ofType(REFERENCE_NODE)[0];
  const refKeys = (prefix: string) =>
    Object.keys(reference?.inputs ?? {}).filter((key) =>
      key.startsWith(prefix),
    );
  // The card is the one picture the child's reference input names, through the image loader.
  const imageLoaders = ofType("LoadImage");
  const cardNames = imageLoaders
    .map((node) => node.inputs.image)
    .filter((name): name is string => typeof name === "string");
  return {
    references: ofType(REFERENCE_NODE).length,
    refImageInputs: refKeys("ref_images").length,
    refVideoInputs: refKeys("ref_videos").length,
    imageLoaders: imageLoaders.length,
    videoLoaders: ofType("LoadVideo").length,
    cardNameSha256: cardNames.map(sha),
    tails: ofType(TAIL).length,
    finishes: ofType(FINISH).length,
    guides: ofType(GUIDE).length,
    guideFrames: ofType(GUIDE).map((node) => node.inputs.frame_idx ?? null),
    seeds: ofType("RandomNoise")
      .map((node) => node.inputs.noise_seed)
      .filter((seed): seed is number => Number.isSafeInteger(seed)),
    steps: ofType("BasicScheduler").map((node) => node.inputs.steps ?? null),
    loras: ofType("LoraLoaderModelOnly").length,
  };
}
export type ReferenceChildSummary = ReturnType<typeof summarizeReferenceChild>;

/**
 * A14c: the children of a long film, in order, each queued its own seed. Child `k` (1-based)
 * must hold exactly one noise seed and it must equal `segmentSeed(first child's seed, k - 1)`, so
 * the seeds are pairwise distinct and the first child keeps the template's. A film cut at every
 * boundary is held to the same rule: its children are not joined, and they still differ. The reasons
 * name a child and never a seed.
 */
export function childSeedProblems(
  children: readonly ReferenceChildSummary[],
): string[] {
  const problems: string[] = [];
  const first = children[0]?.seeds[0];
  const seen = new Set<number>();
  for (const [index, child] of children.entries()) {
    const ordinal = index + 1;
    if (child.seeds.length !== 1) {
      problems.push(`child ${ordinal}: ${child.seeds.length} noise seeds`);
      continue;
    }
    const seed = child.seeds[0]!;
    let expected: number | null = null;
    try {
      expected = first === undefined ? null : segmentSeed(first, index);
    } catch {
      expected = null;
    }
    if (seed !== expected)
      problems.push(`child ${ordinal}: the seed is not its own position's`);
    if (seen.has(seed)) problems.push(`child ${ordinal}: a seed shared`);
    seen.add(seed);
  }
  return problems;
}

/**
 * What every child of a ready film must hold: one reference node, its references (the card as the
 * one image and no video for a text film; the user's one image and one video for a film with
 * references of its own), and the splice's nodes by the boundary before it and after it.
 */
export function referenceChildProblems(
  children: readonly ReferenceChildSummary[],
  boundaries: readonly ("cut" | "continuation_v1")[],
  references: "card" | "user_image_and_video" = "card",
): string[] {
  const video = references === "user_image_and_video" ? 1 : 0;
  const problems: string[] = [];
  const cards = new Set<string>();
  for (const [index, child] of children.entries()) {
    const ordinal = index + 1;
    const joined = index > 0 && boundaries[index - 1] === "continuation_v1";
    const captured = boundaries[index] === "continuation_v1";
    if (child.references !== 1) problems.push(`child ${ordinal}: references`);
    if (child.refImageInputs !== 1 || child.imageLoaders !== 1)
      problems.push(`child ${ordinal}: the card is not its one image`);
    if (child.refVideoInputs !== video || child.videoLoaders !== video)
      problems.push(
        video === 0
          ? `child ${ordinal}: a reference video`
          : `child ${ordinal}: the user's reference video is not its one video`,
      );
    if (child.tails !== (joined ? 1 : 0))
      problems.push(`child ${ordinal}: tails ${child.tails}`);
    if (child.guides !== (joined ? 1 : 0))
      problems.push(`child ${ordinal}: guides ${child.guides}`);
    if (child.finishes !== (joined || captured ? 1 : 0))
      problems.push(`child ${ordinal}: finishes ${child.finishes}`);
    for (const name of child.cardNameSha256) cards.add(name);
  }
  // One image for the whole film: every child names the same file.
  if (cards.size !== 1) problems.push(`card names: ${cards.size} distinct`);
  return problems;
}

/**
 * The managed route's own record of each child (its execution), read against the plan: no degrade,
 * the join the plan names, and a pin of PIN_FRAMES where a child continues its predecessor.
 */
export function referenceExecutionProblems(
  byOrdinal: ReadonlyMap<number, Record<string, unknown>>,
  boundaries: readonly ("cut" | "continuation_v1")[],
): string[] {
  const problems: string[] = [];
  for (const [index, join] of ["cut", ...boundaries].entries()) {
    const ordinal = index + 1;
    const execution = byOrdinal.get(ordinal);
    if (execution === undefined) {
      problems.push(`child ${ordinal}: no execution`);
      continue;
    }
    if (Object.hasOwn(execution, "degraded_join_reason"))
      problems.push(`child ${ordinal}: degraded`);
    if ((execution.join_policy ?? "cut") !== join)
      problems.push(`child ${ordinal}: ran ${String(execution.join_policy)}`);
    if (
      join === "continuation_v1" &&
      (execution.pin_frames !== PIN_FRAMES ||
        execution.head_trim_frames !== PIN_FRAMES)
    )
      problems.push(`child ${ordinal}: pin or trim is not ${PIN_FRAMES}`);
  }
  return problems;
}

/** The owned-ID counts of one `bind_prepared_child` observation, or null when it holds none. */
export function ownedCounts(observation: unknown) {
  const graph = observation as {
    owned_node_ids?: unknown;
    owned_link_ids?: unknown;
  } | null;
  if (
    graph === null ||
    typeof graph !== "object" ||
    !Array.isArray(graph.owned_node_ids) ||
    !Array.isArray(graph.owned_link_ids)
  )
    return null;
  return {
    nodes: graph.owned_node_ids.length,
    links: graph.owned_link_ids.length,
  };
}

/** The recorded maxima, and whether every count sits at or under the inclusive ceilings. */
export function censusVerdict(
  counts: readonly { nodes: number; links: number }[],
) {
  const nodes = Math.max(0, ...counts.map((entry) => entry.nodes));
  const links = Math.max(0, ...counts.map((entry) => entry.links));
  return {
    cases: counts.length,
    maxNodes: nodes,
    maxLinks: links,
    withinCeilings:
      counts.length > 0 &&
      nodes <= OWNED_NODE_CEILING &&
      links <= OWNED_LINK_CEILING,
  };
}

export const sha256Prefixed = (value: string) => `sha256:${sha(value)}`;

// Members whose values may name a handle, a private identifier, a file or authored text.
const HASHED_KEY =
  /(handle|prompt|intent|text|script|token|label|name|path|url)$|(^|_)ids?$|Ids?$/i;
const PATH_LIKE =
  /^[A-Za-z]:[\\/]|^\\\\|^\/(?:[A-Za-z0-9_.-]+\/)+|https?:\/\/|[\\/][^\\/\s]+\.(mp4|mkv|webm|wav|png|json)$/i;

export const REDACTIONS = [
  "values of members named *handle, *prompt, *intent, *text, *script, *token, *label, *name, *path, *url, *id and *ids are replaced by their sha256 (fingerprints kept as they are)",
  "any other string that looks like a path, a file name or a URL is replaced by '[path redacted]' and counted in pathRedactions",
];

/**
 * The closed content check every stored response body passes before it is written: the same rule
 * as the continuous-sequence journey's, so the two journeys' records read alike.
 */
export function contentChecked(
  value: unknown,
  counts: { paths: number },
): unknown {
  if (Array.isArray(value))
    return value.map((item) => contentChecked(item, counts));
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && PATH_LIKE.test(value)) {
      counts.paths += 1;
      return "[path redacted]";
    }
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const hashed = (entry: unknown) =>
      typeof entry === "string" && !entry.startsWith("sha256:")
        ? sha256Prefixed(entry)
        : entry;
    if (HASHED_KEY.test(key) && typeof item === "string")
      result[key] = hashed(item);
    else if (
      HASHED_KEY.test(key) &&
      Array.isArray(item) &&
      item.every((entry) => typeof entry === "string")
    )
      result[key] = item.map(hashed);
    else result[key] = contentChecked(item, counts);
  }
  return result;
}

/**
 * The product's own fixed opening of a compiled `summary` when no task relationship is declared
 * (`comfyui_h3_context/core/rendering.py`). If the product rewords it, the check below fails
 * loudly, which is the safe direction.
 */
export const SUMMARY_RELATIONSHIP_SENTENCE =
  "The task relationship is not explicitly declared.";

/**
 * The opening a plain reference image or video gives a compiled `summary` since the reference
 * generation task is declared (the product's `_full_task_types`; a film made of references only
 * never carries another task).
 */
export const SUMMARY_TASK_OPENING = "[reference generation]";

const squeeze = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * The text of a queued child's compiled `summary` field, or null when the prompt holds no compiled
 * prompt document (the Context's override node carries it as `prompt_text`).
 */
export function compiledSummary(
  prompt: Record<string, QueuedNode>,
): string | null {
  for (const node of Object.values(prompt)) {
    if (!node.class_type.endsWith(".AuditOverride")) continue;
    const text = node.inputs.prompt_text;
    if (typeof text !== "string") continue;
    const lines = text.split("\n");
    const start = lines.findIndex((line) => line.startsWith("summary:"));
    if (start < 0) return null;
    const body = [lines[start]!.slice("summary:".length)];
    for (const line of lines.slice(start + 1)) {
      if (line.trim() === "") break;
      body.push(line);
    }
    return squeeze(body.join(" "));
  }
  return null;
}

/**
 * Why a queued child's compiled summary is not the film's own, or null. GUARD: after the product's
 * fixed opening sentence, the summary must be `N/A`, empty, or text found in one of the fixture's
 * shots. The summary is the idea field's text, and it reaches the model as part of every child's
 * prompt: a film that typed a stock sentence about a coloured sculpture there got a coloured
 * sculpture (the A11 review of the user-reference film, 2026-12-13). The reason never quotes the text.
 */
export function compiledSummaryProblem(
  prompt: Record<string, QueuedNode>,
  fixtureTexts: readonly string[],
): string | null {
  const summary = compiledSummary(prompt);
  if (summary === null) return "no compiled summary";
  const opening = [SUMMARY_RELATIONSHIP_SENTENCE, SUMMARY_TASK_OPENING].find(
    (start) => summary.startsWith(start),
  );
  const rest = squeeze(
    opening === undefined ? summary : summary.slice(opening.length),
  );
  if (rest === "" || rest === "N/A") return null;
  return fixtureTexts.some((text) => squeeze(text).includes(rest))
    ? null
    : "the compiled summary carries text outside the film's fixture";
}
