import { createHash } from "node:crypto";

import { INPUT_GEOMETRY_ROUTE } from "../../../src/host/inputGeometry";
import { MANAGED_SEQUENCE_ROUTE } from "../../../src/host/managedSequenceClient";
import type { NativeFramePrompt } from "./frameModeSequence";

// Pure, Playwright-free readers for the visual Ref2VA host rows. They are adapted from the frame
// precedent in frameModeSequence.ts (parity traversal) and re-derived for the reference anchor,
// because that precedent requires exactly one MiniMaxH3ImageToVideo and no reference inputs.

/** H1 then H2. Both rows use the public fixed-5 allocation and the full retained reference set. */
export const visualSequenceRows = [
  {
    id: "vref-image-10",
    target: 10,
    policy: "fixed_5",
    durations: [5, 5],
    modes: ["ref2va", "ref2va"],
    images: 1,
    videos: 0,
  },
  {
    id: "vref-imagevideo-15",
    target: 15,
    policy: "fixed_5",
    durations: [5, 5, 5],
    modes: ["ref2va", "ref2va", "ref2va"],
    images: 1,
    videos: 1,
  },
] as const;

export type VisualSequenceRow = (typeof visualSequenceRows)[number];

export const VISUAL_ANCHOR_CLASS = "MiniMaxH3ReferenceToVideo";
const REQUEST_CLASS = "comfyui_h3_context.H3Context.Request";
const REGISTRY_CLASS = "comfyui_h3_context.H3Context.ReferenceRegistry";
const SHELL_CLASS = "comfyui_h3_context.H3Context.ProductShell";

/** Bind generated local copies to the already validated project-relative evidence identity. */
export function visualSequenceMediaRoot(evidenceRelative: string): string {
  if (
    !evidenceRelative ||
    evidenceRelative.startsWith("/") ||
    /^[a-z]:/i.test(evidenceRelative) ||
    evidenceRelative.includes("\\") ||
    evidenceRelative.includes("\0") ||
    evidenceRelative
      .split("/")
      .some((part) => !part || part === "." || part === "..")
  )
    throw new Error("canonical project-relative evidence path required");
  // IMPORTANT: fixed row directories collide across windows; keep the full frozen identity
  // and exclusive leaf creation so a new run cannot reuse or overwrite an old original.
  const namespace = createHash("sha256")
    .update(evidenceRelative, "utf8")
    .digest("hex");
  return `.tmp/visual-sequence-generated/${namespace}`;
}

/** The native frame lattice: the smallest length of the form 17k+5 that holds the clip. */
export function visualLatticeFrames(seconds: number): number {
  return Math.ceil((seconds * 24 - 5) / 17) * 17 + 5;
}

type Value =
  null | boolean | number | string | Value[] | { [key: string]: Value };

const refuse = (): never => {
  throw new Error("invalid native parity graph");
};

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

const linkOf = (value: unknown): [string, number] | null =>
  Array.isArray(value) &&
  value.length === 2 &&
  (typeof value[0] === "string" ||
    (Number.isSafeInteger(value[0]) && (value[0] as number) >= 0)) &&
  Number.isSafeInteger(value[1]) &&
  (value[1] as number) >= 0
    ? [String(value[0]), value[1] as number]
    : null;

function validPrompt(prompt: unknown): NativeFramePrompt {
  if (!record(prompt) || Object.keys(prompt).length > 2048) return refuse();
  for (const node of Object.values(prompt))
    if (
      !record(node) ||
      typeof node.class_type !== "string" ||
      !record(node.inputs) ||
      Object.keys(node.inputs).length > 128
    )
      return refuse();
  return prompt as NativeFramePrompt;
}

/** Content-free parity plus the synthetic authored intent, retained only in worker memory. */
export function visualNativeSelection(promptValue: unknown) {
  const prompt = validPrompt(promptValue);
  const entries = Object.entries(prompt);
  const nodes = entries.map(([, node]) => node);
  const anchors = nodes.filter(
    (node) => node.class_type === VISUAL_ANCHOR_CLASS,
  );
  const requests = nodes.filter((node) => node.class_type === REQUEST_CLASS);
  if (
    anchors.length !== 1 ||
    requests.length !== 1 ||
    typeof requests[0]!.inputs.user_intent !== "string"
  )
    throw new Error("one real native anchor and Context intent are required");
  let visited = 0;
  let stringBytes = 0;
  const enter = (depth: number) => {
    if (depth > 64 || ++visited > 8192) refuse();
  };
  const text = (value: string) => {
    stringBytes += Buffer.byteLength(value, "utf8");
    return stringBytes <= 1024 * 1024 ? value : refuse();
  };
  const literal = (value: unknown, depth: number): Value => {
    enter(depth);
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number")
      return Number.isFinite(value) ? value : refuse();
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) {
      if (value.length > 8192 || Object.keys(value).length !== value.length)
        return refuse();
      return value.map((item) => literal(item, depth + 1));
    }
    if (!record(value) || Object.keys(value).length > 128) return refuse();
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [text(key), literal(value[key], depth + 1)]),
    );
  };
  const visiting = new Set<string>();
  const nodeValue = (id: string, depth: number): Value => {
    enter(depth);
    if (!Object.hasOwn(prompt, id) || visiting.has(id)) return refuse();
    const node = prompt[id]!;
    visiting.add(id);
    try {
      return {
        class_type: literal(node.class_type, depth + 1),
        inputs: Object.fromEntries(
          Object.keys(node.inputs)
            .sort()
            .map((key) => [text(key), inputValue(node.inputs[key], depth + 1)]),
        ),
      };
    } finally {
      visiting.delete(id);
    }
  };
  const inputValue = (value: unknown, depth: number): Value => {
    enter(depth);
    if (!Array.isArray(value))
      return { kind: "literal", value: literal(value, depth + 1) };
    const link = linkOf(value);
    if (link === null) return refuse();
    // CRITICAL: compiled IDs are graph-local. Compare every upstream input and output slot;
    // copying IDs rejects remapped graphs and misses upstream size drift.
    return {
      kind: "connection",
      node: nodeValue(link[0], depth + 1),
      outputSlot: link[1],
    };
  };
  const ordered = (values: Value[]): Value[] =>
    values.sort((left, right) => {
      const a = JSON.stringify(left),
        b = JSON.stringify(right);
      return a < b ? -1 : a > b ? 1 : 0;
    });
  return {
    intent: text(requests[0]!.inputs.user_intent),
    // Every weight or model loader is part of the source: a managed child that resolved a different
    // asset would otherwise hide behind identical geometry.
    models: ordered(
      entries
        .filter(([, node]) =>
          /Loader(?:ModelOnly|Simple)?$/.test(node.class_type),
        )
        .map(([id]) => nodeValue(id, 0)),
    ),
    seeds: ordered(
      nodes.flatMap((node) =>
        Object.entries(node.inputs)
          .filter(([key]) => key === "seed" || key === "noise_seed")
          .map(([key, value]): Value => [
            text(node.class_type),
            text(key),
            inputValue(value, 0),
          ]),
      ),
    ),
    width: inputValue(anchors[0]!.inputs.width, 0),
    height: inputValue(anchors[0]!.inputs.height, 0),
    length: inputValue(anchors[0]!.inputs.length, 0),
  };
}

export type VisualNativeSelection = ReturnType<typeof visualNativeSelection>;

/**
 * The closed evidence form of the anchor length: a numeric literal, an upstream connection (kind only,
 * never its subgraph) or `other`, which the collector refuses instead of coercing.
 */
export function visualAnchorLength(selection: VisualNativeSelection): {
  kind: "literal" | "connection" | "other";
  value: number | null;
} {
  const length = selection.length;
  if (length !== null && typeof length === "object" && !Array.isArray(length)) {
    if (length.kind === "literal" && typeof length.value === "number")
      return { kind: "literal", value: length.value };
    if (length.kind === "connection")
      return { kind: "connection", value: null };
  }
  return { kind: "other", value: null };
}

/** Only closed booleans cross the evidence boundary; selection values stay in memory. */
export function visualNativeParityFields(
  expected: VisualNativeSelection,
  actual: VisualNativeSelection,
) {
  return Object.fromEntries(
    (["intent", "models", "seeds", "width", "height", "length"] as const).map(
      (key) => [
        key,
        JSON.stringify(expected[key]) === JSON.stringify(actual[key]),
      ],
    ),
  ) as Record<
    "intent" | "models" | "seeds" | "width" | "height" | "length",
    boolean
  >;
}

/**
 * Closed counters over the compiled native child: the ordered reference endpoints the anchor
 * consumes, the loaders behind them and every soundtrack or audio connection. No locator, prompt
 * text or fingerprint is read.
 */
export function visualReferenceFields(
  promptValue: unknown,
  expected: Readonly<{ images: number; videos: number }>,
) {
  const prompt = validPrompt(promptValue);
  const nodes = Object.values(prompt);
  const anchors = nodes.filter(
    (node) => node.class_type === VISUAL_ANCHOR_CLASS,
  );
  if (anchors.length !== 1)
    throw new Error("one real native anchor is required");
  const anchor = anchors[0]!;
  const names = Object.keys(anchor.inputs);
  const imageNames = names
    .filter((name) => name.startsWith("ref_images."))
    .sort();
  const videoNames = names
    .filter((name) => name.startsWith("ref_videos."))
    .sort();
  const classOf = (id: string) => prompt[id]?.class_type;
  const image = (value: unknown): boolean => {
    const link = linkOf(value);
    if (link === null || link[1] !== 0) return false;
    if (classOf(link[0]) === "LoadImage") return true;
    // An explicit crop keeps its own node between the loader and the anchor.
    if (classOf(link[0]) !== "ImageCropV2") return false;
    const source = linkOf(prompt[link[0]]!.inputs.image);
    return (
      source !== null && source[1] === 0 && classOf(source[0]) === "LoadImage"
    );
  };
  const video = (value: unknown): boolean => {
    const link = linkOf(value);
    if (
      link === null ||
      link[1] !== 0 ||
      classOf(link[0]) !== "GetVideoComponents"
    )
      return false;
    const source = linkOf(prompt[link[0]]!.inputs.video);
    return (
      source !== null && source[1] === 0 && classOf(source[0]) === "LoadVideo"
    );
  };
  const count = (type: string) =>
    nodes.filter((node) => node.class_type === type).length;
  const components = new Set(
    Object.entries(prompt)
      .filter(([, node]) => node.class_type === "GetVideoComponents")
      .map(([id]) => id),
  );
  // A soundtrack is any link from a components output 1, or any audio-named input anywhere.
  const soundtrackLinks = nodes.reduce(
    (total, node) =>
      total +
      Object.values(node.inputs).filter((value) => {
        const link = linkOf(value);
        return link !== null && link[1] === 1 && components.has(link[0]);
      }).length,
    0,
  );
  const audioInputs = nodes.reduce(
    (total, node) =>
      total +
      Object.keys(node.inputs).filter((name) =>
        /^(?:paired_audios|audios|ref_audios|ref_video_audios)(?:\.|$)/.test(
          name,
        ),
      ).length,
    0,
  );
  const fields = {
    nativeAnchors: anchors.length,
    registryNodes: count(REGISTRY_CLASS),
    imageRefs: imageNames.length,
    videoRefs: videoNames.length,
    imageEndpointsExact: imageNames.every((name) => image(anchor.inputs[name])),
    videoEndpointsExact: videoNames.every((name) => video(anchor.inputs[name])),
    imageLoaders: count("LoadImage"),
    videoLoaders: count("LoadVideo"),
    audioLoaders: count("LoadAudio"),
    cropNodes: count("ImageCropV2"),
    componentNodes: components.size,
    soundtrackLinks,
    audioInputs,
  };
  return {
    ...fields,
    expectedImages: expected.images,
    expectedVideos: expected.videos,
    countsMatch:
      fields.imageRefs === expected.images &&
      fields.videoRefs === expected.videos &&
      fields.imageLoaders === expected.images &&
      fields.videoLoaders === expected.videos &&
      fields.componentNodes === expected.videos,
  };
}

export type VisualReferenceFields = ReturnType<typeof visualReferenceFields>;

/** A reference child is complete only when counts, endpoints and silence all hold. */
export function visualReferenceFieldsHold(
  fields: VisualReferenceFields,
): boolean {
  return (
    fields.nativeAnchors === 1 &&
    fields.countsMatch &&
    fields.imageEndpointsExact &&
    fields.videoEndpointsExact &&
    fields.soundtrackLinks === 0 &&
    fields.audioInputs === 0 &&
    fields.audioLoaders === 0
  );
}

const CONTEXT_CLOSURE_CLASSES = new Set(
  [
    "Request",
    "Plan",
    "Compiler",
    "Validator",
    "NativeH3Adapter",
    "ProductShell",
    "ReferenceRegistry",
  ]
    .map((name) => `comfyui_h3_context.H3Context.${name}`)
    .concat([
      "PrimitiveFloat",
      "PrimitiveInt",
      "ComfyMathExpression",
      "LoadImage",
      "LoadVideo",
      "ImageCropV2",
    ]),
);

/**
 * The model-free Context run derived from the canvas the sidebar prepared: the ProductShell closure,
 * with its loaders, and nothing that can load a weight. The native anchor and every native node
 * outside the closure are dropped; any other class inside it stops the row.
 */
export function visualContextOnlyPrompt(compiled: unknown): {
  prompt: NativeFramePrompt;
  shellId: string;
} {
  const nodes = validPrompt(compiled);
  const shells = Object.entries(nodes).filter(
    ([, node]) => node.class_type === SHELL_CLASS,
  );
  if (shells.length !== 1) throw new Error("one original shell is required");
  const keep = new Set<string>();
  const visit = (id: string): void => {
    if (keep.has(id)) return;
    const node = nodes[id];
    if (
      !node ||
      !CONTEXT_CLOSURE_CLASSES.has(node.class_type) ||
      keep.size >= 128
    )
      throw new Error(
        "model-free Context bootstrap contains an execution node",
      );
    keep.add(id);
    for (const value of Object.values(node.inputs)) {
      const link = linkOf(value);
      if (link !== null) visit(link[0]);
    }
  };
  visit(shells[0]![0]);
  const prompt = Object.fromEntries(
    Object.entries(nodes).filter(([id]) => keep.has(id)),
  ) as NativeFramePrompt;
  if (!Object.values(prompt).some((node) => node.class_type === REGISTRY_CLASS))
    throw new Error("the Context closure has no reference registry");
  return { prompt, shellId: shells[0]![0] };
}

export const visualStages = [
  "bootstrap",
  "planning",
  "readiness",
  "start",
  "children",
  "assembly",
  "capture",
  "complete",
] as const;
export type VisualStage = (typeof visualStages)[number];

export const visualDispositions = [
  "PASS",
  "FAIL",
  "INCONCLUSIVE",
  "CAPTURE_GAP",
] as const;
export type VisualDisposition = (typeof visualDispositions)[number];

export type VisualOutcomeInput = Readonly<{
  stage: VisualStage;
  /** The authorize response was observed with status 200. */
  startAccepted: boolean;
  /** The proposal showed blockers before import. */
  admissionRefused: boolean;
  /** `data-h3-nle-parent-state`, or null when the panel was not readable. */
  parentState: string | null;
  /** `data-code` of the sequence failure chip, or null when absent. */
  failureCode: string | null;
  /** `artifactState` of every projected child, in order. */
  childStates: readonly string[];
  assemblyState: string | null;
  /** A required oracle lost coverage: attribution unavailable, observer overflow or a missing read. */
  captureGap: boolean;
  cleanupErrors: readonly string[];
  primaryFailed: boolean;
  expectedChildren: number;
  /** The status of a refused template variant, or null when the variant was applied or not read. */
  templateRefused: VisualRefusedTemplateStatus | null;
  /** A queued child lacked the acceleration LoRA or ran more steps than the owner allows. */
  accelerationFailed: boolean;
}>;

export type VisualOutcome = Readonly<{
  category:
    | "success"
    | "template_precondition"
    | "acceleration_missing"
    | "admission_refusal"
    | "preparation_failure"
    | "start_refusal"
    | "prepared_child_failure"
    | "child_execution_failure"
    | "paused_or_cancelled"
    | "assembly_failure"
    | "capture_gap"
    | "teardown_failure"
    | "unclassified";
  disposition: VisualDisposition;
}>;

const PARENT_STATES = new Set([
  "authorized",
  "active",
  "paused_client_absent",
  "paused_unknown_ownership",
  "paused_canvas_drift",
  "paused_failure",
  "cancelled",
  "succeeded",
]);
const PREPARED_CHILD_CODES = new Set([
  "sequence_media_changed",
  "sequence_media_unavailable",
]);

/**
 * The positive-row classifier of the section 8.2 table. Every combination it does not recognise is
 * CAPTURE_GAP, so a new outcome stops the row for classification and is never coerced into an
 * expected refusal. The primary product outcome is decided before the cleanup status, and the two
 * stay independent: a clean success with a failed teardown is not a PASS.
 */
export function classifyVisualHostOutcome(
  input: VisualOutcomeInput,
): VisualOutcome {
  const unclassified: VisualOutcome = {
    category: "unclassified",
    disposition: "CAPTURE_GAP",
  };
  if (
    !visualStages.includes(input.stage) ||
    (input.parentState !== null && !PARENT_STATES.has(input.parentState)) ||
    (input.failureCode !== null &&
      !/^[a-z][a-z0-9_]{0,63}$/.test(input.failureCode)) ||
    (input.templateRefused !== null &&
      !visualRefusedTemplateStatuses.includes(input.templateRefused))
  )
    return unclassified;
  const success =
    !input.primaryFailed &&
    // A refused template or a child without the acceleration is never a pass, whatever else held.
    input.templateRefused === null &&
    !input.accelerationFailed &&
    input.stage === "complete" &&
    input.startAccepted &&
    input.parentState === "succeeded" &&
    input.failureCode === null &&
    input.childStates.length === input.expectedChildren &&
    input.childStates.every((state) => state === "complete") &&
    input.assemblyState === "succeeded";
  if (success) {
    if (input.captureGap)
      return { category: "capture_gap", disposition: "INCONCLUSIVE" };
    if (input.cleanupErrors.length > 0)
      return { category: "teardown_failure", disposition: "FAIL" };
    return { category: "success", disposition: "PASS" };
  }
  if (!input.primaryFailed) return unclassified;
  // The host served a template other than the frozen one, or its structure no longer matches: the
  // row never tested the product, so it is neither a product failure nor a pass.
  if (input.templateRefused !== null)
    return input.stage === "bootstrap" && !input.startAccepted
      ? { category: "template_precondition", disposition: "INCONCLUSIVE" }
      : unclassified;
  if (input.accelerationFailed)
    return input.stage === "children" && input.startAccepted
      ? { category: "acceleration_missing", disposition: "FAIL" }
      : unclassified;
  if (input.admissionRefused)
    return { category: "admission_refusal", disposition: "FAIL" };
  if (!input.startAccepted)
    return input.stage === "start"
      ? { category: "start_refusal", disposition: "FAIL" }
      : input.stage === "bootstrap" ||
          input.stage === "planning" ||
          input.stage === "readiness"
        ? { category: "preparation_failure", disposition: "FAIL" }
        : unclassified;
  if (input.parentState === "paused_failure") {
    return input.failureCode !== null &&
      PREPARED_CHILD_CODES.has(input.failureCode)
      ? { category: "prepared_child_failure", disposition: "FAIL" }
      : { category: "child_execution_failure", disposition: "FAIL" };
  }
  if (
    input.parentState !== null &&
    input.parentState !== "active" &&
    input.parentState !== "succeeded"
  )
    return { category: "paused_or_cancelled", disposition: "FAIL" };
  if (input.stage === "children")
    return { category: "child_execution_failure", disposition: "FAIL" };
  if (input.stage === "assembly" || input.stage === "capture")
    return { category: "assembly_failure", disposition: "FAIL" };
  return unclassified;
}

export const censusFamilies = [
  "prompt",
  "managed_sequence",
  "planning",
  "production",
  "identity",
  "history",
  "view",
  "other",
] as const;
export type CensusFamily = (typeof censusFamilies)[number];

const PLANNING_ROUTE = "/h3-context/v1/production/planning/action";
const PRODUCTION_ROUTE = "/h3-context/v1/production/action";

export function censusFamily(pathname: string): CensusFamily {
  const path = pathname.replace(/^\/api(?=\/)/, "");
  if (path === "/prompt") return "prompt";
  if (path === MANAGED_SEQUENCE_ROUTE) return "managed_sequence";
  if (path === PLANNING_ROUTE) return "planning";
  if (path === PRODUCTION_ROUTE) return "production";
  if (path === INPUT_GEOMETRY_ROUTE) return "identity";
  if (path.startsWith("/history")) return "history";
  if (path === "/view") return "view";
  return "other";
}

/**
 * The measured request volume of one row. Before Start only uncapped aggregate counts over the closed
 * family and method key set are kept; after Start each request is one bounded row. No URL, query,
 * locator, prompt text or body ever enters it.
 */
export function createRequestCensus(
  limits: Readonly<{ entries: number; bytes: number }> = {
    entries: 512,
    bytes: 65_536,
  },
) {
  const methods = new Set(["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS"]);
  const before = new Map<string, number>();
  const rows: Array<{ family: CensusFamily; method: string; at: number }> = [];
  let afterStart = false;
  let total = 0;
  let bytes = 0;
  let overflow = false;
  return {
    markStart() {
      afterStart = true;
    },
    observe(method: string, pathname: string, at: number) {
      const family = censusFamily(pathname);
      const key = `${family}:${methods.has(method) ? method : "OTHER"}`;
      if (!afterStart) {
        before.set(key, (before.get(key) ?? 0) + 1);
        return;
      }
      total += 1;
      const row = {
        family,
        method: methods.has(method) ? method : "OTHER",
        at: Math.max(0, Math.round(at)),
      };
      const cost = JSON.stringify(row).length;
      if (rows.length >= limits.entries || bytes + cost > limits.bytes) {
        overflow = true;
        return;
      }
      rows.push(row);
      bytes += cost;
    },
    report() {
      return {
        beforeStart: Object.fromEntries([...before.entries()].sort()),
        afterStartTotal: total,
        afterStartRows: rows.length,
        afterStartBytes: bytes,
        overflow,
        limits,
        rows,
      };
    },
  };
}

/** The pinned official Ref2VA template, as the supplied host serves it. */
export const VISUAL_TEMPLATE_NAME = "video_minimax_h3_r2v";
export const VISUAL_TEMPLATE_PATH = `/templates/${VISUAL_TEMPLATE_NAME}.json`;
/** The one basename the official asset manifest accepts for the reference acceleration LoRA. */
export const LIGHTNING_LORA_BASENAME =
  "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors";
/**
 * The acceleration LoRA basenames the official asset contract accepts for each mode family, written out
 * here on purpose: the host-side reader is an independent oracle, so it must not import the product's own
 * decision code or the contract file it would be checking.
 *
 * CRITICAL: the reference family accepts one file and the image family two, and a `t2va` run takes the
 * image family's. A reader that compares every family against the reference file refuses a correct
 * single-clip run, and the queue guard then aborts it before it starts.
 */
export const OFFICIAL_TURBO_BASENAMES = {
  image_to_video: [
    "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors",
    "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors",
  ],
  reference_to_video: [LIGHTNING_LORA_BASENAME],
} as const satisfies Readonly<Record<string, readonly string[]>>;
/** The ceiling on sampling steps for every supplied-host generation. */
export const LIGHTNING_MAX_STEPS = 8;
const LIGHTNING_TITLE = "Boolean (Enable Lightning LoRA)";
const TEMPLATE_CHANGE = /^nodes\[\d+\]\.widgets_values\[0\]$/;

export const visualRefusedTemplateStatuses = [
  "base_mismatch",
  "structure_refused",
  "unavailable",
] as const;
export type VisualRefusedTemplateStatus =
  (typeof visualRefusedTemplateStatuses)[number];
export type VisualTemplateStatus = "applied" | VisualRefusedTemplateStatus;

/** Closed evidence of the one in-page template variant; no template content crosses the boundary. */
export type VisualTemplateVariantObservation = Readonly<{
  status: VisualTemplateStatus;
  name: typeof VISUAL_TEMPLATE_NAME;
  originalSHA256: string | null;
  variedSHA256: string | null;
  changedPaths: readonly string[];
  /** ComfySwitchNode `switch` inputs the Boolean feeds; the template wires exactly two. */
  switchLinks: number;
}>;

const sha256Of = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Every path at which two parsed documents differ. Bounded, so a hostile body cannot stall the page. */
function changedPaths(before: unknown, after: unknown): string[] {
  const found: string[] = [];
  let visited = 0;
  const walk = (left: unknown, right: unknown, path: string, depth: number) => {
    if (depth > 64 || ++visited > 65_536) throw new Error("template too deep");
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) found.push(path);
      else
        left.forEach((item, index) =>
          walk(item, right[index], `${path}[${index}]`, depth + 1),
        );
      return;
    }
    if (record(left) && record(right)) {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)]))
        walk(
          left[key],
          right[key],
          path === "" ? key : `${path}.${key}`,
          depth + 1,
        );
      return;
    }
    if (!Object.is(left, right)) found.push(path);
  };
  walk(before, after, "", 0);
  return found;
}

/** The status of a template the host could not serve at all. */
export function unavailableTemplateVariant(): VisualTemplateVariantObservation {
  return {
    status: "unavailable",
    name: VISUAL_TEMPLATE_NAME,
    originalSHA256: null,
    variedSHA256: null,
    changedPaths: [],
    switchLinks: 0,
  };
}

/**
 * The owner-directed variant of the pinned template: its only change is the default of the
 * "Enable Lightning LoRA" Boolean, which the model switch and the steps switch follow by link. The
 * served bytes must hash to the frozen original and the parsed difference of the variant must be
 * exactly that one value, so an unexpected host template stops the row instead of being run.
 */
export function visualTemplateVariant(
  raw: Uint8Array,
  expectedSHA256: string,
): {
  observation: VisualTemplateVariantObservation;
  body: string | null;
} {
  const originalSHA256 = sha256Of(raw);
  const refused = (status: VisualTemplateStatus) => ({
    observation: {
      ...unavailableTemplateVariant(),
      status,
      originalSHA256,
    },
    body: null,
  });
  if (
    !/^[0-9a-f]{64}$/.test(expectedSHA256) ||
    originalSHA256 !== expectedSHA256
  )
    return refused("base_mismatch");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    const parsed: unknown = JSON.parse(text);
    if (
      !record(parsed) ||
      !Array.isArray(parsed.nodes) ||
      !Array.isArray(parsed.links)
    )
      return refused("structure_refused");
    const nodes = parsed.nodes as unknown[];
    const matches = nodes.flatMap((node, index) =>
      record(node) &&
      node.type === "PrimitiveBoolean" &&
      node.title === LIGHTNING_TITLE
        ? [index]
        : [],
    );
    if (matches.length !== 1) return refused("structure_refused");
    const index = matches[0]!;
    const toggle = nodes[index] as Record<string, unknown>;
    if (
      !Array.isArray(toggle.widgets_values) ||
      toggle.widgets_values.length !== 1 ||
      toggle.widgets_values[0] !== false
    )
      return refused("structure_refused");
    const byId = new Map<unknown, Record<string, unknown>>();
    for (const item of nodes) if (record(item)) byId.set(item.id, item);
    const switchLinks = (parsed.links as unknown[]).filter((edge) => {
      if (!Array.isArray(edge) || edge[1] !== toggle.id) return false;
      const target = byId.get(edge[3]);
      const port = Array.isArray(target?.inputs)
        ? (target.inputs as unknown[])[Number(edge[4])]
        : undefined;
      return (
        target?.type === "ComfySwitchNode" &&
        record(port) &&
        port.name === "switch"
      );
    }).length;
    // CRITICAL: the Boolean must drive exactly the model switch and the steps switch. A value that
    // is not wired to both would queue the LoRA without its 4 steps, or 4 steps without the LoRA.
    if (switchLinks !== 2) return refused("structure_refused");
    const varied = JSON.parse(text) as {
      nodes: Array<{ widgets_values: unknown[] }>;
    };
    varied.nodes[index]!.widgets_values[0] = true;
    const body = JSON.stringify(varied);
    // The difference is read from the serialized variant, so the round trip is part of the proof.
    const paths = changedPaths(parsed, JSON.parse(body));
    if (paths.length !== 1 || !TEMPLATE_CHANGE.test(paths[0]!))
      return refused("structure_refused");
    return {
      observation: {
        status: "applied",
        name: VISUAL_TEMPLATE_NAME,
        originalSHA256,
        variedSHA256: sha256Of(Buffer.from(body, "utf8")),
        changedPaths: paths,
        switchLinks,
      },
      body,
    };
  } catch {
    return refused("structure_refused");
  }
}

/** Closed evidence that one compiled child runs the acceleration LoRA with few steps. */
export type VisualAccelerationFields = Readonly<{
  guiders: number;
  schedulers: number;
  /** The scalar the guider's model switch follows, or null when it cannot be resolved. */
  switchValue: boolean | null;
  /** The switch path from the guider's model input ends at a LoraLoaderModelOnly. */
  loraOnGuiderPath: boolean;
  /** That loader's file has the basename the official asset manifest accepts. */
  loraWeightOfficial: boolean;
  loraStrengthOne: boolean;
  /** The scalar the steps switch follows, or null when it cannot be resolved. */
  stepsSwitchValue: boolean | null;
  /** The sampling steps the scheduler resolves to, or null when they cannot be resolved. */
  steps: number | null;
}>;

/** A literal, or the `value` of the primitive node a link points to; undefined when unreadable. */
function primitiveOf(prompt: NativeFramePrompt, input: unknown): unknown {
  let cursor = input;
  for (let hop = 0; hop < 8; hop++) {
    const link = linkOf(cursor);
    if (link === null) return cursor;
    const node = prompt[link[0]];
    if (node === undefined || link[1] !== 0) return undefined;
    if (Object.hasOwn(node.inputs, "value")) cursor = node.inputs.value;
    else if (Object.hasOwn(node.inputs, "values.a"))
      cursor = node.inputs["values.a"];
    else return undefined;
  }
  return undefined;
}

/** Follow ComfySwitchNode branches by their scalar controls; the first control met is returned. */
function throughSwitches(
  prompt: NativeFramePrompt,
  input: unknown,
): { control: boolean | null; cursor: unknown } {
  let control: boolean | null = null;
  let cursor: unknown = input;
  for (let hop = 0; hop < 16; hop++) {
    const link = linkOf(cursor);
    const node = link === null ? undefined : prompt[link[0]];
    if (node === undefined || node.class_type !== "ComfySwitchNode")
      return { control, cursor };
    const picked = primitiveOf(prompt, node.inputs.switch);
    if (typeof picked !== "boolean") return { control, cursor: undefined };
    control ??= picked;
    cursor = picked ? node.inputs.on_true : node.inputs.on_false;
  }
  return { control, cursor: undefined };
}

/**
 * The acceleration read of one compiled prompt: the LoRA on the guider's model path and the steps.
 * `accepted` names the loader basenames that count as the official weight; it defaults to the reference
 * family's file, which is what the managed Ref2VA rows read.
 */
export function visualAccelerationFields(
  promptValue: unknown,
  accepted: readonly string[] = [LIGHTNING_LORA_BASENAME],
): VisualAccelerationFields {
  const prompt = validPrompt(promptValue);
  const nodes = Object.values(prompt);
  const guiders = nodes.filter((node) => node.class_type === "BasicGuider");
  const schedulers = nodes.filter(
    (node) => node.class_type === "BasicScheduler",
  );
  let switchValue: boolean | null = null;
  let lora: NativeFramePrompt[string] | undefined;
  if (guiders.length === 1) {
    const path = throughSwitches(prompt, guiders[0]!.inputs.model);
    switchValue = path.control;
    const link = linkOf(path.cursor);
    const node = link === null ? undefined : prompt[link[0]];
    if (node?.class_type === "LoraLoaderModelOnly") lora = node;
  }
  let stepsSwitchValue: boolean | null = null;
  let steps: number | null = null;
  if (schedulers.length === 1) {
    const path = throughSwitches(prompt, schedulers[0]!.inputs.steps);
    stepsSwitchValue = path.control;
    const value = primitiveOf(prompt, path.cursor);
    steps = Number.isSafeInteger(value) ? (value as number) : null;
  }
  const name = lora?.inputs.lora_name;
  return {
    guiders: guiders.length,
    schedulers: schedulers.length,
    switchValue,
    loraOnGuiderPath: lora !== undefined,
    // Only a closed boolean crosses the evidence boundary, never the host's folder or file name.
    loraWeightOfficial:
      typeof name === "string" &&
      accepted.includes(
        name.replaceAll("\\", "/").split("/").at(-1)!.toLowerCase(),
      ),
    loraStrengthOne: lora?.inputs.strength_model === 1,
    stepsSwitchValue,
    steps,
  };
}

/** What the owner requires of one compiled child: the LoRA on the model path and 1 to 8 steps. */
export function visualAccelerationHolds(
  fields: VisualAccelerationFields,
): boolean {
  return (
    fields.guiders === 1 &&
    fields.schedulers === 1 &&
    fields.switchValue === true &&
    fields.stepsSwitchValue === true &&
    fields.loraOnGuiderPath &&
    fields.loraWeightOfficial &&
    fields.loraStrengthOne &&
    fields.steps !== null &&
    fields.steps >= 1 &&
    fields.steps <= LIGHTNING_MAX_STEPS
  );
}

/**
 * The same requirement with the step count fixed: what a run that the product itself accelerated must
 * show. A run at fewer steps than the setting is wrong here even though the ceiling allows it.
 */
export function visualAccelerationHoldsAt(
  fields: VisualAccelerationFields,
  steps: number,
): boolean {
  return visualAccelerationHolds(fields) && fields.steps === steps;
}
