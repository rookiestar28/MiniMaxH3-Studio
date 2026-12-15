import { createHash } from "node:crypto";

// The pure checks of the continuous-sequence host journey (`journeys/host/continuousSequence.spec.ts`).
// Each one reads a value the supplied host or the product returned after a UI step. They live here so
// that `tests/continuousSequenceChecks.test.ts` runs them offline, in the shapes a Windows host and the
// product's own codecs give, before a booked host window does.

export const ANCHOR = "MiniMaxH3ImageToVideo";
export const TAIL = "comfyui_h3_context.H3Context.SequenceContinuationTail";
export const FINISH = "comfyui_h3_context.H3Context.SequenceContinuationFinish";
export const GUIDE = "MiniMaxH3AddGuide";
export const PIN_FRAMES = 39;
// The editor import takes at most three entries: MAX_PRODUCTION_AUTHORING_IMPORT_ENTRIES in
// core/production_authoring_import.py, mirrored by productionAuthoringImportCodec.ts and by the
// workbench's selection gate (ProductionWorkbench.tsx, `readySelection.length > 3`). A journey that
// selects every segment of a longer sequence waits forever for a disabled import, so it imports the
// first IMPORT_ENTRY_LIMIT originals. Never raise this to the segment count.
export const IMPORT_ENTRY_LIMIT = 3;

export const ROWS = {
  "cut-reference": {
    joins: "cuts",
    boundaries: ["cut", "cut"],
    tails: [0, 0, 0],
    finishes: [0, 0, 0],
    guides: [0, 0, 0],
  },
  joined: {
    joins: "continuous",
    boundaries: ["continuation_v1", "continuation_v1"],
    tails: [0, 1, 1],
    finishes: [1, 1, 1],
    guides: [0, 1, 1],
  },
} as const;
export type RowName = keyof typeof ROWS;
/** What a row expects: its join setting, the join of each boundary, and the splice's nodes per child. */
export type Row = Readonly<{
  joins: "continuous" | "cuts";
  boundaries: readonly ("cut" | "continuation_v1")[];
  tails: readonly number[];
  finishes: readonly number[];
  guides: readonly number[];
}>;

/** The row whose plan its fixture names (schema V2): any segment count, shots and joins. */
export const PLANNED_ROW = "planned";

/**
 * A planned row's expectations, derived from the joins its proposal must hold.
 *
 * The splice's rule (`core/sequence_continuation.py`, the handle binding): a child that starts with
 * `continuation_v1` consumes its predecessor's tail (one Tail and one guide node), and a child holds a
 * Finish node when it trims a pinned head or its successor needs its tail recorded. The two fixed rows
 * in `ROWS` are exactly this rule over three segments; `continuousSequenceChecks.test.ts` pins that.
 */
export function plannedRow(
  joins: "continuous" | "cuts",
  boundaries: readonly ("cut" | "continuation_v1")[],
): Row {
  const starts = ["cut", ...boundaries];
  const joined = (index: number) => starts[index] === "continuation_v1";
  return {
    joins,
    boundaries: [...boundaries],
    tails: starts.map((_, index) => (joined(index) ? 1 : 0)),
    finishes: starts.map((_, index) =>
      joined(index) || joined(index + 1) ? 1 : 0,
    ),
    guides: starts.map((_, index) => (joined(index) ? 1 : 0)),
  };
}

export type StoryboardShot = Readonly<{
  text: string;
  startMilliseconds: number;
  endMilliseconds: number;
  hardBoundary: boolean;
}>;

/** A row's plan, whatever the fixture's schema: the shots typed into the storyboard and what must follow. */
export type RowPlan = Readonly<{
  shots: readonly StoryboardShot[];
  targetSeconds: number;
  policy: string;
  durations: readonly number[];
  row: Row;
}>;

const MAX_SHOT_TEXT = 8_192;
const JOINS = new Set(["cut", "continuation_v1"]);

/**
 * The row's plan from its fixture, or null when the fixture does not fit the row.
 *
 * V1 (rows `cut-reference` and `joined`, A4) is one shot across the chain and three segments, with the
 * row's joins from `ROWS`. V2 (row `planned`) names its shots, join setting and expected joins; the
 * shots tile the target from 0 without a gap, and a Cuts plan expects only cuts.
 */
export function rowPlan(rowName: string, value: unknown): RowPlan | null {
  const fixture = value as Record<string, unknown> | null;
  if (fixture === null || typeof fixture !== "object") return null;
  const target = fixture.targetSeconds;
  const durations = fixture.durations;
  if (
    !Number.isSafeInteger(target) ||
    typeof fixture.policy !== "string" ||
    !Array.isArray(durations) ||
    !durations.every(
      (seconds) => Number.isSafeInteger(seconds) && seconds > 0,
    ) ||
    durations.reduce((sum: number, seconds: number) => sum + seconds, 0) !==
      target
  )
    return null;
  const text = (item: unknown) =>
    typeof item === "string" &&
    item.length >= 1 &&
    item.length <= MAX_SHOT_TEXT;
  if (fixture.schema === "ContinuousSequenceHostFixtureV1") {
    if (!(rowName in ROWS) || durations.length !== 3 || !text(fixture.shotText))
      return null;
    return {
      shots: [
        {
          text: fixture.shotText as string,
          startMilliseconds: 0,
          endMilliseconds: (target as number) * 1000,
          hardBoundary: false,
        },
      ],
      targetSeconds: target as number,
      policy: fixture.policy,
      durations,
      row: ROWS[rowName as RowName],
    };
  }
  if (
    fixture.schema !== "ContinuousSequenceHostFixtureV2" ||
    rowName !== PLANNED_ROW
  )
    return null;
  const { shots, joins, boundaries } = fixture;
  if (
    (joins !== "continuous" && joins !== "cuts") ||
    !Array.isArray(boundaries) ||
    boundaries.length !== durations.length - 1 ||
    durations.length < 3 ||
    durations.length > 15 ||
    !boundaries.every((join) => JOINS.has(join as string)) ||
    (joins === "cuts" && boundaries.some((join) => join !== "cut")) ||
    !Array.isArray(shots) ||
    shots.length < 1
  )
    return null;
  let edge = 0;
  for (const shot of shots as Array<Record<string, unknown>>) {
    if (
      shot === null ||
      typeof shot !== "object" ||
      !text(shot.text) ||
      shot.startMilliseconds !== edge ||
      !Number.isSafeInteger(shot.endMilliseconds) ||
      (shot.endMilliseconds as number) <= edge ||
      typeof shot.hardBoundary !== "boolean"
    )
      return null;
    edge = shot.endMilliseconds as number;
  }
  if (edge !== (target as number) * 1000) return null;
  return {
    shots: shots as StoryboardShot[],
    targetSeconds: target as number,
    policy: fixture.policy,
    durations,
    row: plannedRow(joins, boundaries as ("cut" | "continuation_v1")[]),
  };
}

/** The boundary of each segment after the first, in milliseconds of the plan. */
export function boundaryMilliseconds(durations: readonly number[]): number[] {
  const edges: number[] = [];
  let elapsed = 0;
  for (const seconds of durations.slice(0, -1)) {
    elapsed += seconds * 1000;
    edges.push(elapsed);
  }
  return edges;
}

/** "1, 2 and 3": the ordinals 1 to n in words. */
export function ordinalWords(count: number): string {
  const ordinals = Array.from({ length: count }, (_, index) =>
    String(index + 1),
  );
  return ordinals.length < 2
    ? ordinals.join("")
    : `${ordinals.slice(0, -1).join(", ")} and ${ordinals[ordinals.length - 1]}`;
}

export type QueuedNode = {
  class_type: string;
  inputs: Record<string, unknown>;
};

/** The content-free summary of one queued child graph: node counts, numbers and booleans only. */
export function summarizeChild(prompt: Record<string, QueuedNode>) {
  const nodes = Object.values(prompt);
  const ofType = (type: string) =>
    nodes.filter((node) => node.class_type === type);
  const handlePresence = (type: string) =>
    ofType(type).flatMap((node) =>
      Object.entries(node.inputs)
        .filter(([key]) => /handle/i.test(key))
        .map(([, item]) => typeof item === "string" && item.length > 0),
    );
  const anchor = ofType(ANCHOR)[0];
  return {
    anchors: ofType(ANCHOR).length,
    // Only a spliced (pinned) slot holds a literal `length`; elsewhere it is a link, so null.
    anchorLength: Number.isSafeInteger(anchor?.inputs.length)
      ? (anchor!.inputs.length as number)
      : null,
    anchorWidth: anchor?.inputs.width ?? null,
    anchorHeight: anchor?.inputs.height ?? null,
    tails: ofType(TAIL).length,
    finishes: ofType(FINISH).length,
    guides: ofType(GUIDE).length,
    guideFrames: ofType(GUIDE).map((node) => node.inputs.frame_idx ?? null),
    tailHandlePresent: handlePresence(TAIL),
    finishHandlePresent: handlePresence(FINISH),
    seeds: ofType("RandomNoise")
      .map((node) => node.inputs.noise_seed)
      .filter((seed) => Number.isSafeInteger(seed)),
    steps: ofType("BasicScheduler").map((node) => node.inputs.steps ?? null),
    loras: ofType("LoraLoaderModelOnly").length,
  };
}
export type ChildSummary = ReturnType<typeof summarizeChild>;

/** Every `asset_id` with a `source_frame_count` anywhere in one response body. */
export function assetFrameCounts(
  value: unknown,
  into: Map<string, number>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) assetFrameCounts(item, into);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.asset_id === "string" &&
    Number.isSafeInteger(entry.source_frame_count)
  )
    into.set(entry.asset_id, entry.source_frame_count as number);
  for (const item of Object.values(entry)) assetFrameCounts(item, into);
}

/** Whether the model-free Context bootstrap's history entry has published its workspace output. */
export function bootstrapPublished(entry: unknown): boolean {
  const outputs = (entry as { outputs?: Record<string, unknown> } | undefined)
    ?.outputs;
  const node = outputs?.["6"] as { sidebar_workspace?: unknown[] } | undefined;
  return node?.sidebar_workspace?.[0] !== undefined;
}

const NAME_PART = /^[A-Za-z0-9_.-]+$/;

/**
 * A published name in its closed character set, with the subfolder in its "/" form.
 *
 * GUARD: ComfyUI derives `subfolder` with `os.path.normpath` (`folder_paths.get_save_image_path`), so a
 * Windows host names `video\h3-context\…`. Only the separator is tolerant: after "\" becomes "/", every
 * part must be a plain name, so `..` and `.`, an empty part (`a//b`, a leading or trailing "/", and
 * so a UNC `\\server`), a drive letter or any colon are all still refused. Checking the raw value
 * instead rejects every Windows host (row a4-cut-r2); dropping the part check would let a path escape.
 */
export function publishedName(filename: string, subfolder: string): string {
  const slashed = subfolder.replaceAll("\\", "/");
  const plain = (part: string) =>
    NAME_PART.test(part) && part !== "." && part !== "..";
  if (!plain(filename) || (slashed !== "" && !slashed.split("/").every(plain)))
    throw new Error("a published name is outside the closed character set");
  return slashed;
}

export type ChildPublication = Readonly<{
  /** The host's own values, for `/view`. */
  view: Readonly<{ filename: string; subfolder: string; type: "output" }>;
  /** The relative name kept in the observation, always with "/". */
  video: string;
  executionStartMs: number | null;
  executionEndMs: number | null;
}>;

/** A child's one published video and its run window, from its `/history` entry. */
export function childPublication(entry: unknown): ChildPublication {
  const history = entry as
    | {
        status?: { status_str?: unknown; messages?: unknown };
        outputs?: unknown;
      }
    | undefined;
  if (history?.status?.status_str !== "success")
    throw new Error("the child's history entry is not a success");
  const outputs: Array<{ filename: string; subfolder: string; type: string }> =
    [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value === null || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    if (
      typeof item.filename === "string" &&
      item.filename.endsWith(".mp4") &&
      item.type === "output" &&
      typeof item.subfolder === "string"
    )
      outputs.push(item as (typeof outputs)[number]);
    Object.values(item).forEach(visit);
  };
  visit(history.outputs);
  const unique = [
    ...new Map(outputs.map((item) => [JSON.stringify(item), item])).values(),
  ];
  if (unique.length !== 1)
    throw new Error(
      `the child published ${unique.length} videos, not exactly one`,
    );
  const name = unique[0]!;
  const subfolder = publishedName(name.filename, name.subfolder);
  const messages: Array<[string, { timestamp?: unknown }]> = Array.isArray(
    history.status.messages,
  )
    ? (history.status.messages as Array<[string, { timestamp?: unknown }]>)
    : [];
  const at = (kind: string) => {
    const stamp = messages.find(([event]) => event === kind)?.[1]?.timestamp;
    return Number.isSafeInteger(stamp) ? (stamp as number) : null;
  };
  return {
    view: {
      filename: name.filename,
      subfolder: name.subfolder,
      type: "output",
    },
    video: subfolder ? `${subfolder}/${name.filename}` : name.filename,
    executionStartMs: at("execution_start"),
    executionEndMs: at("execution_success"),
  };
}

/** The joins each child ran, against the row; an empty list passes. */
export function executionJoinProblems(
  byOrdinal: ReadonlyMap<number, Record<string, unknown>>,
  row: Row,
): string[] {
  const problems: string[] = [];
  for (const [index, join] of ["cut", ...row.boundaries].entries()) {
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

/**
 * The continuity column after a managed assembly; an empty list passes.
 *
 * GUARD: the managed path keeps the legacy continuity map closed (plan F13, revision 7): it never fills
 * `continuity_receipts`, and the server's own set has no `continuation_v1`. So this column never shows a
 * managed join, for a cut plan or a continuous one, and every segment projects `unavailable`. A join's
 * evidence is the receipt chain instead: the imported plan's receipt schemas, the children's executions
 * with no degrade, no `production_cut_drift`, and the assembly's own receipt fingerprints, which the
 * server binds before it lets the assembly succeed. Expecting the row's joins here fails every row.
 */
export function continuityProblems(
  segments: ReadonlyArray<{ ordinal: number; continuityState: string }>,
): string[] {
  return segments
    .filter((segment) => segment.continuityState !== "unavailable")
    .map((segment) => `segment ${segment.ordinal}: ${segment.continuityState}`);
}

/**
 * The server's fingerprint of one plan boundary receipt: sha256 of its compact, key-sorted UTF-8 JSON
 * (`core/canonical.py` `canonical_bytes`, `ensure_ascii=False`). Closed to the receipt's own member
 * types, so a float or a nested value never takes a JavaScript serialisation the server would not.
 */
export function receiptFingerprint(wire: Record<string, unknown>): string {
  const members = Object.keys(wire)
    .sort()
    .map((key) => {
      const value = wire[key];
      if (
        typeof value !== "string" &&
        typeof value !== "boolean" &&
        !Number.isSafeInteger(value)
      )
        throw new Error("a receipt member is outside the canonical subset");
      return `${JSON.stringify(key)}:${JSON.stringify(value)}`;
    });
  return `sha256:${createHash("sha256")
    .update(`{${members.join(",")}}`, "utf8")
    .digest("hex")}`;
}

export type ImportedOriginal = Readonly<{
  ordinal: number;
  importedFrames: number | null;
  deliveredFrames: number | null;
  generatedFrames: number | null;
  expectedFrames: number | null;
  anchorLength: number | null;
}>;

/**
 * The frames a child generated: the prepared context's `generated_frames` when it has one (every slot
 * that touches a join), else the slot's own frame count (a cut slot keeps its graph, whose native
 * `length` is the duration's frame count). The queued anchor's `length` is a link on an unspliced
 * slot, so it never serves as the source (row a4-cut-r2 recorded it as null).
 */
export function generatedFrames(
  preparedGeneratedFrames: number | null | undefined,
  slotFrameCount: number | null | undefined,
): number | null {
  const value = preparedGeneratedFrames ?? slotFrameCount;
  return Number.isSafeInteger(value) ? (value as number) : null;
}

/** No replayed head in the editor import of the originals; an empty list passes. */
export function importedOriginalProblems(
  originals: readonly ImportedOriginal[],
  row: Row,
): string[] {
  const problems: string[] = [];
  const count = Math.min(row.tails.length, IMPORT_ENTRY_LIMIT);
  const ordinals = Array.from({ length: count }, (_, index) => index + 1);
  if (originals.map((original) => original.ordinal).join() !== ordinals.join())
    problems.push(
      `the imported originals are not segments ${ordinalWords(count)}`,
    );
  for (const original of originals) {
    const joined =
      original.ordinal > 1 &&
      row.boundaries[original.ordinal - 2] === "continuation_v1";
    const label = `segment ${original.ordinal}`;
    if (original.generatedFrames === null)
      problems.push(`${label}: no generated frame count`);
    else if (
      original.deliveredFrames !==
      original.generatedFrames - (joined ? PIN_FRAMES : 0)
    )
      problems.push(`${label}: delivered frames are not generated minus pin`);
    if (original.importedFrames !== original.deliveredFrames)
      problems.push(`${label}: imported frames differ from delivered`);
    if (
      original.expectedFrames !== null &&
      original.expectedFrames !== original.deliveredFrames
    )
      problems.push(`${label}: delivered frames differ from expected`);
    if (
      original.anchorLength !== null &&
      original.anchorLength !== original.generatedFrames
    )
      problems.push(`${label}: the queued anchor length differs`);
  }
  return problems;
}

/**
 * What the Production workbench shows at segments 2 and 3 of a row once the selection changes have
 * dropped the plan: each boundary's mark (`data-state`, the relation's code) and the label its spine
 * name ends with. A join is the PREDECESSOR relation, marked `native_handoff` and named by its run as
 * the join; a cut is the CUT relation, marked and named `cut`.
 */
export function spineBoundaries(row: Row) {
  return row.boundaries.map((boundary) =>
    boundary === "continuation_v1"
      ? ({ mark: "native_handoff", label: "continuation_v1" } as const)
      : ({ mark: "cut", label: "cut" } as const),
  );
}

/**
 * The one label code whose label, in some locale, ends a spine's name; null when none does or more
 * than one does. The boundary is the last part of the name, and the continuity part before it can
 * carry the same words, so only the ending is read.
 */
export function spineEnding(
  name: string,
  labels: Readonly<Record<string, readonly string[]>>,
): string | null {
  const endings = Object.entries(labels)
    .filter(([, inLocales]) => inLocales.some((label) => name.endsWith(label)))
    .map(([code]) => code);
  return endings.length === 1 ? endings[0]! : null;
}

type AssemblyOfferProjection = Readonly<{
  allowedActions: readonly string[];
  assembly: Readonly<{
    state: string;
    failureCode: string | null;
    capabilityFingerprint: string | null;
  }>;
}>;

/**
 * What the server answered about assembling the sequence: whether it offers the action, and the
 * assembly projection's state, failure code and capability. The Assemble control is enabled only
 * when the action is offered, and the server offers it only with an assembly capability, which
 * needs an authorized media runtime (`media_runtime_not_authorized` otherwise).
 */
export function assemblyOffer(projection: AssemblyOfferProjection) {
  return {
    offered: projection.allowedActions.includes("assemble_sequence"),
    state: projection.assembly.state,
    failureCode: projection.assembly.failureCode,
    capability: projection.assembly.capabilityFingerprint !== null,
  };
}

/** Null when the server offers assembly; otherwise one line naming the server's reason. */
export function assemblyBlocker(
  projection: AssemblyOfferProjection,
): string | null {
  const offer = assemblyOffer(projection);
  if (offer.offered) return null;
  return `assembly not offered: state ${offer.state}, failure ${offer.failureCode ?? "none"}, capability ${offer.capability ? "present" : "absent"}`;
}

/**
 * The sequence chip states (`data-state` of `[data-h3-nle-status="sequence"]`, copy in `nleCopy.ts`)
 * in which the managed sequence has stopped on trouble and will not reach `finished` by itself. A
 * child whose prompt ends in `execution_error` pauses the sequence as `failed` without setting the
 * request failure marker, so a journey that waits only for that marker waits out its whole poll.
 */
export const SEQUENCE_STOP_STATES = [
  "failed",
  "paused_unknown_ownership",
  "recovery_unavailable_or_expired",
] as const;
export type SequenceStopState = (typeof SEQUENCE_STOP_STATES)[number];

export function isSequenceStopState(
  state: string | null,
): state is SequenceStopState {
  return (SEQUENCE_STOP_STATES as readonly (string | null)[]).includes(state);
}

const CLOSED_CODE = /^[a-z][a-z0-9_]{0,79}$/;
const NODE_NAME = /^[A-Za-z0-9_.:-]{1,160}$/;

/**
 * One line naming a child's execution error from its `/history` entry, or null when the entry
 * records none: node id, node type, exception type (each type by its last dotted name) and the
 * exception message. Only those four fields are read. The prompt, `current_inputs`,
 * `current_outputs` and the traceback can hold prompt text, widget values or payloads, and are never
 * read. The message is printed only when it is a closed code, as the continuation nodes raise;
 * any other message is withheld and only its length is given.
 */
export function childExecutionError(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null) return null;
  const status = (entry as { status?: unknown }).status;
  if (typeof status !== "object" || status === null) return null;
  const messages = (status as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return null;
  let error: Record<string, unknown> | null = null;
  for (const message of messages) {
    if (
      Array.isArray(message) &&
      message[0] === "execution_error" &&
      typeof message[1] === "object" &&
      message[1] !== null
    )
      error = message[1] as Record<string, unknown>;
  }
  if (error === null) return null;
  const name = (value: unknown, short: boolean) =>
    typeof value !== "string" || !NODE_NAME.test(value)
      ? "unreadable"
      : short
        ? value.slice(value.lastIndexOf(".") + 1)
        : value;
  const raw = error.exception_message;
  const text = typeof raw === "string" ? raw.trim() : null;
  const message =
    text === null
      ? "no message"
      : CLOSED_CODE.test(text)
        ? text
        : `message withheld (${text.length} characters)`;
  return `${name(error.node_id, false)} ${name(error.node_type, true)} ${name(error.exception_type, true)} ${message}`;
}

/** The journey's one-line error when the sequence stops on trouble, naming each queued child. */
export function sequenceStopMessage(
  state: SequenceStopState,
  childErrors: readonly (string | null)[],
): string {
  const children =
    childErrors.length === 0
      ? "no child was queued"
      : childErrors
          .map(
            (line, index) =>
              `child ${index + 1}: ${line ?? "no execution error"}`,
          )
          .join("; ");
  return `managed sequence stopped: state ${state}; ${children}`;
}
