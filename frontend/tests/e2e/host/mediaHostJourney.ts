// Shared plumbing for the Linux media-tools host journey. The model-free Production terminal
// (queue-call projection, held history read, late artifact event) is copied, not moved, from the
// existing Production import host journey, whose spec stays untouched: no offline gate runs a
// host spec, so an edit there could not be verified before a host run.
//
// CRITICAL: everything here is test plumbing. It adds no product route, flag or environment
// variable, and the queue override keeps a run model-free: the queued prompt holds only the
// Product shell node, never a loader, generator, source or SaveVideo node.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { expect, type Locator, type Page } from "./fixture";
import { sidebarCopy } from "../../../src/i18n/catalog";
import {
  awaitHostExecution,
  reportedArtifactNames,
  sampleProgress,
  watchHostExecution,
} from "./environment";

/** The two frozen clips R-6 names by digest and size; the spec refuses anything else. */
export const CLIP_FIXTURES = [
  {
    key: "primary",
    file: "m25_56_primary_motion_124f.mp4",
    sha256: "619bcdaa3f3d553efa8e20903cde47f101accd374dc1fae0b4845105a76d21f9", // pragma: allowlist secret
    bytes: 23_886,
    frames: 124,
  },
  {
    key: "secondary",
    file: "m25_56_secondary_motion_124f.mp4",
    sha256: "b93b4f1ba6dc048231d570486389d70436d05d2affb6a27c4fb708836a182159", // pragma: allowlist secret
    bytes: 102_969,
    frames: 124,
  },
] as const;

export type ClipFixture = (typeof CLIP_FIXTURES)[number];

export type ClipLocator = Readonly<{
  filename: string;
  subfolder: string;
  type: "output";
}>;

export const CLIP_LOCATOR_SUBFOLDER = "h3-context-linux-media-fixtures";
const CLIP_LOCATOR_NAME =
  /^h3-linux-media-(?:primary|secondary)-[a-z0-9-]{1,40}\.mp4$/;

/** A failure with a named reason; a missing input never reads as a skip. */
export function journeyFailure(reason: string): never {
  throw new Error(`R6 journey invariant failed: ${reason}`);
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "")
    journeyFailure(`input ${name} is not supplied`);
  return value;
}

function digestOf(path: string): { sha256: string; bytes: number } {
  const bytes = readFileSync(path);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: statSync(path).size,
  };
}

/** Checks one frozen clip in `directory` by digest and size; returns its absolute path. */
export function verifyClipFile(directory: string, clip: ClipFixture): string {
  const path = resolve(directory, clip.file);
  const found = digestOf(path);
  if (found.sha256 !== clip.sha256 || found.bytes !== clip.bytes)
    journeyFailure(`clip ${clip.key} does not match its frozen digest or size`);
  return path;
}

/** The runner copies each clip into the host output folder and names it in one JSON list. */
export function readClipLocators(raw: string): readonly ClipLocator[] {
  let wire: unknown;
  try {
    wire = JSON.parse(raw);
  } catch {
    return journeyFailure("the clip locator list is malformed");
  }
  if (!Array.isArray(wire) || wire.length !== CLIP_FIXTURES.length)
    return journeyFailure("the clip locator list must name both clips");
  return wire.map((entry, index) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const clip = CLIP_FIXTURES[index]!;
    if (
      Object.keys(record)
        .filter((key) => key !== "metadata")
        .sort()
        .join() !== "filename,subfolder,type" ||
      typeof record.filename !== "string" ||
      !CLIP_LOCATOR_NAME.test(record.filename) ||
      !record.filename.startsWith(`h3-linux-media-${clip.key}-`) ||
      record.subfolder !== CLIP_LOCATOR_SUBFOLDER ||
      record.type !== "output"
    )
      return journeyFailure(`the ${clip.key} clip locator is malformed`);
    return Object.freeze({
      filename: record.filename,
      subfolder: record.subfolder,
      type: "output" as const,
    });
  });
}

export type HostActionResponse = Readonly<{ status: number; body: unknown }>;

export async function postHostAction(
  page: Page,
  route: string,
  body: Readonly<Record<string, unknown>>,
): Promise<HostActionResponse> {
  // CRITICAL: the owned routes require a real same-origin browser request. APIRequestContext
  // omits the page's browser-origin metadata and is correctly refused by the host boundary.
  return await page.evaluate(
    async ({ routeValue, bodyValue }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      try {
        const response = await fetch(
          new URL(routeValue, location.origin).href,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(bodyValue),
            signal: controller.signal,
          },
        );
        const text = await response.text();
        return {
          status: response.status,
          body: text === "" ? null : (JSON.parse(text) as unknown),
        };
      } finally {
        clearTimeout(timer);
      }
    },
    { routeValue: route, bodyValue: body },
  );
}

export const MEDIA_FEATURES = [
  "import",
  "preview",
  "derivatives",
  "assembly",
  "render",
] as const;
const SETTLING_REASONS = new Set([
  "activating",
  "discovering",
  "discovery_in_progress",
]);

export type MediaRuntimeSample = Readonly<{
  status: number;
  schema: string;
  resolutionState: string;
  resolutionReason: string;
  sourceKind: string;
  features: Readonly<Record<string, string>>;
  reasons: Readonly<Record<string, string>>;
  actions: readonly string[];
  /** The raw wire text, kept for the no-leak scan; it is never printed. */
  wireText: string;
}>;

export async function readMediaRuntimeStatus(
  page: Page,
): Promise<MediaRuntimeSample> {
  const read = await page.evaluate(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(
        new URL("/h3-context/v1/media-runtime", location.origin).href,
        { credentials: "same-origin", signal: controller.signal },
      );
      return { status: response.status, text: await response.text() };
    } finally {
      clearTimeout(timer);
    }
  });
  const wire = JSON.parse(read.text) as Record<string, any>;
  const features: Record<string, string> = {};
  const reasons: Record<string, string> = {};
  for (const feature of MEDIA_FEATURES) {
    features[feature] = String(wire.features?.[feature]?.state ?? "");
    reasons[feature] = String(wire.features?.[feature]?.reason ?? "ready");
  }
  return {
    status: read.status,
    schema: String(wire.schema ?? ""),
    resolutionState: String(wire.resolution?.state ?? ""),
    resolutionReason: String(wire.resolution?.reason ?? ""),
    sourceKind: String(wire.resolution?.source_kind ?? ""),
    features,
    reasons,
    actions: Array.isArray(wire.actions) ? wire.actions.map(String) : [],
    wireText: read.text,
  };
}

const isSettling = (sample: MediaRuntimeSample): boolean =>
  sample.resolutionState === "discovering" ||
  Object.values(sample.reasons).some((reason) => SETTLING_REASONS.has(reason));

/**
 * A fresh start discovers and activates in the background; read until it settles. The poll is
 * bounded, and a status that is still settling at the bound is a named failure: a caller must
 * never continue with a sample that is still discovering.
 */
export async function settledMediaRuntimeStatus(
  page: Page,
): Promise<MediaRuntimeSample> {
  let sample = await readMediaRuntimeStatus(page);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && isSettling(sample)) {
    await page.waitForTimeout(1_000);
    sample = await readMediaRuntimeStatus(page);
  }
  if (isSettling(sample))
    return journeyFailure("media runtime did not settle within 120 s");
  return sample;
}

/** Strings that must never appear in a wire or a card: a host path, a home path, a tool name. */
export function leakedStrings(text: string, hostRoot: string): string[] {
  const found: string[] = [];
  if (text.includes(hostRoot)) found.push("host root");
  if (/(?:^|[^\w])(?:\/home\/|\/usr\/|\/opt\/|\/tmp\/)/.test(text))
    found.push("absolute path");
  if (/(?<![A-Za-z])[A-Za-z]:[\\/]/.test(text)) found.push("drive path");
  if (/\.exe\b/i.test(text)) found.push("executable name");
  return found;
}

/**
 * Installs the model-free queue override inside the page. Copied from the existing import host
 * journey; see the header comment for why it is copied.
 */
export async function installModelFreeQueue(): Promise<void> {
  type CompiledNode = {
    class_type?: unknown;
    inputs?: Record<string, unknown>;
  };
  type CompiledPrompt = {
    output?: Record<string, CompiledNode>;
    workflow?: unknown;
  };
  type QueueReceipt = {
    projectorCalls: number;
    fullEnvelopeCalls: number;
    queueCalls: number;
    projectionStable: boolean;
    queueMatchesProjection: boolean;
    delegatedUnchanged: boolean;
    queuedAssetFree: boolean;
    queuedSourceCount: number;
    queuedLoaderCount: number;
    queuedNativeGeneratorCount: number;
    queuedSinkCount: number;
    queuedProductShellCount: number;
    originalSinkNodeId: string;
  };
  const runtime = window as unknown as {
    comfyAPI: { api: { api: any } };
    __h3M2508ManagedExecutionProjection?: (
      compiled: CompiledPrompt,
    ) => CompiledPrompt;
    __h3M2508ExecutionIdentityTrace?: Array<Record<string, unknown>>;
    __h3M2332QueueReceipt?: QueueReceipt;
  };
  const api = runtime.comfyAPI.api.api;
  if (typeof api.queuePrompt !== "function")
    throw new Error("the public host queue seam is unavailable");
  // CRITICAL: install once per page. A second installation wraps the first wrapper, and that
  // first wrapper still holds the first run's receipt and projection baseline: it then rejects the
  // second run's identity ("the validated queue identity is not exact") before the host sees the
  // prompt, so only the first of several runs in one page ever starts. The receipt below keeps
  // counting across runs on purpose; the caller reads deltas. Tempting wrong edit: removing this
  // guard so that each run installs a fresh receipt.
  if (runtime.__h3M2332QueueReceipt !== undefined) return;
  const originalQueuePrompt = api.queuePrompt.bind(api);
  const loaders = new Set(["UNETLoader", "CLIPLoader", "LoraLoaderModelOnly"]);
  // The LoRA files the host lists, read from the same object_info the product reads. The
  // projector below derives how many LoRA loaders the host compile must keep from it.
  const loraListing = await (async (): Promise<readonly string[]> => {
    const response = await api.fetchApi("/object_info/LoraLoaderModelOnly");
    const body = (await response.json()) as {
      LoraLoaderModelOnly?: {
        input?: { required?: { lora_name?: unknown } };
      };
    };
    const combo = body.LoraLoaderModelOnly?.input?.required?.lora_name;
    if (!Array.isArray(combo) || !Array.isArray(combo[0]))
      throw new Error("the host LoRA listing is unreadable");
    return combo[0].filter(
      (entry: unknown): entry is string => typeof entry === "string",
    );
  })();
  // The product's own decision, read from the canvas it wrote: a LoRA loader it bypassed or
  // muted never reaches the host compile. A turbo file the host does not list is bypassed.
  const readCanvasLoras = (): Array<{ kept: boolean; value: unknown }> => {
    type CanvasNode = {
      type?: unknown;
      mode?: unknown;
      widgets?: Array<{ name?: unknown; value?: unknown }>;
    };
    type CanvasGraph = {
      _nodes?: CanvasNode[];
      subgraphs?: { values?: () => Iterable<CanvasGraph> };
    };
    const graph = (window as unknown as { app?: { graph?: CanvasGraph } }).app
      ?.graph;
    const scopes: CanvasGraph[] = [graph ?? {}];
    for (const scope of graph?.subgraphs?.values?.() ?? []) scopes.push(scope);
    return scopes
      .flatMap((scope) => scope._nodes ?? [])
      .filter((node) => node.type === "LoraLoaderModelOnly")
      .map((node) => ({
        kept: node.mode !== 2 && node.mode !== 4,
        value: node.widgets?.find((widget) => widget.name === "lora_name")
          ?.value,
      }));
  };
  const nativeGenerators = new Set([
    "MiniMaxH3ImageToVideo",
    "MiniMaxH3ReferenceToVideo",
  ]);
  const sources = new Set(["LoadImage", "LoadVideo"]);
  const allowedProjectionTypes = new Set([
    "comfyui_h3_context.H3Context.Request",
    "comfyui_h3_context.H3Context.Plan",
    "comfyui_h3_context.H3Context.Compiler",
    "comfyui_h3_context.H3Context.Validator",
    "comfyui_h3_context.H3Context.NativeH3Adapter",
    "comfyui_h3_context.H3Context.ProductShell",
    "comfyui_h3_context.H3Context.ReferenceRegistry",
    "PrimitiveFloat",
    "PrimitiveInt",
  ]);
  const canonicalJson = (candidate: unknown): string | null => {
    const seen = new WeakSet<object>();
    let members = 0;
    const visit = (value: unknown, depth: number): string | null => {
      members += 1;
      if (members > 4096 || depth > 32) return null;
      if (value === null) return "null";
      if (typeof value === "string" || typeof value === "boolean")
        return JSON.stringify(value);
      if (typeof value === "number")
        return Number.isFinite(value) ? JSON.stringify(value) : null;
      if (typeof value !== "object" || seen.has(value)) return null;
      seen.add(value);
      if (Array.isArray(value)) {
        if (value.length > 512) return null;
        const parts = value.map((entry) => visit(entry, depth + 1));
        return parts.some((entry) => entry === null)
          ? null
          : `[${parts.join(",")}]`;
      }
      const object = value as Record<string, unknown>;
      const keys = Object.keys(object).sort();
      if (keys.length > 256) return null;
      const parts = keys.map((key) => {
        const encoded = visit(object[key], depth + 1);
        return encoded === null ? null : `${JSON.stringify(key)}:${encoded}`;
      });
      return parts.some((entry) => entry === null)
        ? null
        : `{${parts.join(",")}}`;
    };
    return visit(candidate, 0);
  };
  // One receipt per page; a second run keeps counting, so the caller reads the deltas.
  const receipt: QueueReceipt = {
    projectorCalls: 0,
    fullEnvelopeCalls: 0,
    queueCalls: 0,
    projectionStable: true,
    queueMatchesProjection: false,
    delegatedUnchanged: false,
    queuedAssetFree: false,
    queuedSourceCount: 0,
    queuedLoaderCount: 0,
    queuedNativeGeneratorCount: 0,
    queuedSinkCount: 0,
    queuedProductShellCount: 0,
    originalSinkNodeId: "",
  };
  runtime.__h3M2332QueueReceipt = receipt;
  runtime.__h3M2508ExecutionIdentityTrace = [];
  let projectedCanonical: string | undefined;

  // CRITICAL: install the deterministic projection at the webdriver-gated product seam.
  // Moving this closure into queuePrompt would make validation and execution identities differ.
  runtime.__h3M2508ManagedExecutionProjection = (
    compiledValue: CompiledPrompt,
  ): CompiledPrompt => {
    const compiled = structuredClone(compiledValue);
    const output = compiled.output;
    if (output === undefined)
      throw new Error("the compiled execution output is unavailable");
    const rows = Object.entries(output);
    const count = (types: ReadonlySet<string>): number =>
      rows.filter(([, node]) => types.has(String(node.class_type ?? "")))
        .length;
    const productShells = rows.filter(
      ([, node]) =>
        node.class_type === "comfyui_h3_context.H3Context.ProductShell",
    );
    const sinks = rows.filter(([, node]) => node.class_type === "SaveVideo");
    const loadersOf = (type: string): number =>
      rows.filter(([, node]) => node.class_type === type).length;
    // CRITICAL: the LoRA loader count is derived, never a constant. The product bypasses the
    // turbo LoRA loader when the host does not list its file, and the host compile drops a
    // bypassed node, so a host without models compiles 1 UNETLoader, 1 CLIPLoader and 0 LoRA
    // loaders, while a host that lists the file compiles 1, 1 and 1. The expectation is the
    // canvas loader the product left active, checked against the host listing: an active
    // loader must name a listed file and a bypassed one must not. Tempting wrong edit: a plain
    // count range such as 2 to 3 loaders; it would also pass a host that lists the file while
    // the route wrongly drops the loader.
    const canvasLoras = readCanvasLoras();
    if (canvasLoras.length !== 1)
      throw new Error("the canvas does not hold exactly one LoRA loader");
    const canvasLora = canvasLoras[0]!;
    if (canvasLora.kept !== loraListing.includes(canvasLora.value as string))
      throw new Error("the canvas LoRA loader disagrees with the host listing");
    if (
      count(sources) !== 0 ||
      loadersOf("UNETLoader") !== 1 ||
      loadersOf("CLIPLoader") !== 1 ||
      loadersOf("LoraLoaderModelOnly") !== (canvasLora.kept ? 1 : 0) ||
      count(nativeGenerators) !== 1 ||
      productShells.length !== 1 ||
      sinks.length !== 1
    )
      throw new Error("the full generation envelope is unavailable");
    const sinkNodeId = sinks[0]![0];
    // A second run in the same page may land on another sink node id; keep the latest.
    receipt.originalSinkNodeId = sinkNodeId;
    receipt.fullEnvelopeCalls += 1;

    const included = new Set<string>();
    const pending = [productShells[0]![0]];
    while (pending.length > 0) {
      const nodeId = pending.pop()!;
      if (included.has(nodeId)) continue;
      const node = output[nodeId];
      if (node === undefined)
        throw new Error("the closure references a missing node");
      included.add(nodeId);
      for (const value of Object.values(node.inputs ?? {}))
        if (
          Array.isArray(value) &&
          value.length === 2 &&
          (typeof value[0] === "string" || typeof value[0] === "number") &&
          Object.hasOwn(output, String(value[0]))
        )
          pending.push(String(value[0]));
      if (included.size > 128)
        throw new Error("the execution closure exceeded its node bound");
    }
    const projectionOutput = Object.fromEntries(
      rows
        .filter(([nodeId]) => included.has(nodeId))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([nodeId, node]) => [nodeId, structuredClone(node)]),
    );
    const projectionTypes = Object.values(projectionOutput).map((node) =>
      String(node.class_type ?? ""),
    );
    if (
      projectionTypes.length === 0 ||
      projectionTypes.some((type) => !allowedProjectionTypes.has(type)) ||
      projectionTypes.filter(
        (type) => type === "comfyui_h3_context.H3Context.ProductShell",
      ).length !== 1
    )
      throw new Error("the runtime projection is not asset-free");
    const projected = { ...compiled, output: projectionOutput };
    const canonical = canonicalJson(projected);
    if (canonical === null)
      throw new Error("the runtime projection is not canonical JSON");
    receipt.projectorCalls += 1;
    // The receipt compares projections of one run; a new run starts a new baseline.
    if (receipt.projectorCalls % 2 === 1) projectedCanonical = canonical;
    else receipt.projectionStable &&= projectedCanonical === canonical;
    return projected;
  };

  api.queuePrompt = async function (batch: unknown, compiled: CompiledPrompt) {
    receipt.queueCalls += 1;
    const delegated = structuredClone(compiled);
    const compiledCanonical = canonicalJson(compiled);
    const delegatedCanonical = canonicalJson(delegated);
    receipt.queueMatchesProjection =
      compiledCanonical !== null && compiledCanonical === projectedCanonical;
    receipt.delegatedUnchanged =
      compiledCanonical !== null && compiledCanonical === delegatedCanonical;
    const queuedRows = Object.entries(delegated.output ?? {});
    const countQueued = (types: ReadonlySet<string>): number =>
      queuedRows.filter(([, node]) => types.has(String(node.class_type ?? "")))
        .length;
    receipt.queuedSourceCount = countQueued(sources);
    receipt.queuedLoaderCount = countQueued(loaders);
    receipt.queuedNativeGeneratorCount = countQueued(nativeGenerators);
    receipt.queuedSinkCount = countQueued(new Set(["SaveVideo"]));
    receipt.queuedProductShellCount = countQueued(
      new Set(["comfyui_h3_context.H3Context.ProductShell"]),
    );
    receipt.queuedAssetFree =
      queuedRows.length > 0 &&
      queuedRows.every(([, node]) =>
        allowedProjectionTypes.has(String(node.class_type ?? "")),
      ) &&
      receipt.queuedSourceCount === 0 &&
      receipt.queuedLoaderCount === 0 &&
      receipt.queuedNativeGeneratorCount === 0 &&
      receipt.queuedSinkCount === 0 &&
      receipt.queuedProductShellCount === 1;
    if (
      !receipt.projectionStable ||
      !receipt.queueMatchesProjection ||
      !receipt.delegatedUnchanged ||
      !receipt.queuedAssetFree
    )
      throw new Error("the validated queue identity is not exact");
    return await originalQueuePrompt(batch, delegated);
  };
}

type CloseReceipt = Readonly<{
  artifact: "null" | "locator" | "invalid";
  status: number;
  disposition: string;
}>;

const DURATION_CANDIDATES = [
  "5",
  "5.17",
  "5.2",
  "5.15",
  "5.16",
  "5.1667",
  "5.25",
  "5.5",
  "6",
] as const;

/**
 * Picks the duration whose product-stated frame count equals the clip's. The product states it
 * as "Delivers N s (M frames)."; the spec never computes it.
 */
export async function chooseDurationFor(
  container: Locator,
  frames: number,
): Promise<string> {
  const field = container.locator('[data-h3-focus-key="app-duration-seconds"]');
  for (const candidate of DURATION_CANDIDATES) {
    await field.fill(candidate);
    const stated = container.getByText(/^Delivers [\d.]+ s \(\d+ frames\)\.$/);
    try {
      await expect(stated).toBeVisible({ timeout: 5_000 });
    } catch {
      continue;
    }
    const text = (await stated.first().textContent()) ?? "";
    const match = /\((\d+) frames\)/.exec(text);
    if (match !== null && Number(match[1]) === frames) return candidate;
  }
  return journeyFailure(
    `no offered duration states ${frames} frames for the clip`,
  );
}

/** The shell's own status and reason; both attributes carry fixed words only, never user text. */
async function shellStatusText(container: Locator): Promise<string> {
  const shell = container.locator("[data-shell-status]");
  const read = async (name: string) =>
    (await shell.getAttribute(name, { timeout: 5_000 }).catch(() => null)) ??
    "unread";
  const status = await read("data-shell-status");
  const reason = await read("data-shell-reason");
  return `shell status ${status}${reason === "" ? "" : `, reason ${reason}`}`;
}

/**
 * Returns the shell to its setup form after a succeeded run.
 *
 * CRITICAL: a run that closed leaves the shell `projected`, and a projected shell hides the setup
 * form, so the next clip's intent field does not exist until the setup-return action is used. Wait
 * for `projected` first: editing while output verification still consumes the projection re-enters
 * setup without the inventory it needs. Skipping this wait, or filling the field straight after a
 * run, fails only on the second clip (the first run starts from a fresh form), which is why it hid
 * behind the failures inside the first clip.
 */
export async function returnToProductionSetup(
  container: Locator,
): Promise<void> {
  await expect(
    container.locator('[data-shell-status="projected"]'),
    "the shell settles to projected after the run closed",
  ).toHaveCount(1, { timeout: 180_000 });
  await container.locator('[data-h3-focus-key="page-context"]').click();
  const edit = container.locator('[data-h3-focus-key="edit-app-mode-setup"]');
  await expect(edit).toBeVisible({ timeout: 30_000 });
  await edit.click();
}

/**
 * Drives one model-free Production run to a verified output that names `locator`. The run is a
 * success terminal without an artifact; the late executed event then names the prepared clip,
 * which exercises the product's delivery and verification join. It is never model evidence.
 */
export async function runModelFreeProduction(
  page: Page,
  container: Locator,
  options: Readonly<{ locator: ClipLocator; frames: number; label: string }>,
): Promise<Readonly<{ promptId: string; duration: string }>> {
  const closeResponses: CloseReceipt[] = [];
  const closeRequests: Array<{ artifact: string; queuePromptId: string }> = [];
  const onRequest = (request: import("@playwright/test").Request) => {
    if (
      !new URL(request.url()).pathname.endsWith(
        "/h3-context/v1/generation/coordinator",
      )
    )
      return;
    try {
      const body = JSON.parse(request.postData() ?? "null") as {
        action?: unknown;
        payload?: Record<string, unknown>;
      } | null;
      if (body?.action !== "close_managed_run") return;
      const artifact = body.payload?.artifact;
      closeRequests.push({
        artifact:
          artifact === null
            ? "null"
            : typeof artifact === "object" && !Array.isArray(artifact)
              ? "locator"
              : "invalid",
        queuePromptId: String(body.payload?.queue_prompt_id ?? ""),
      });
    } catch {
      // A malformed coordinator body shows as a missing bounded receipt below.
    }
  };
  const onResponse = (response: import("@playwright/test").Response) => {
    if (
      !new URL(response.url()).pathname.endsWith(
        "/h3-context/v1/generation/coordinator",
      )
    )
      return;
    let body: { action?: unknown; payload?: Record<string, unknown> } | null;
    try {
      body = JSON.parse(response.request().postData() ?? "null");
    } catch {
      return;
    }
    if (body?.action !== "close_managed_run") return;
    const artifact = body.payload?.artifact;
    void response
      .json()
      .then((wire: Record<string, unknown>) => {
        closeResponses.push({
          artifact:
            artifact === null
              ? "null"
              : typeof artifact === "object"
                ? "locator"
                : "invalid",
          status: response.status(),
          disposition: String(wire.disposition ?? ""),
        });
      })
      .catch(() => undefined);
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  let releaseHistoryReads!: () => void;
  const lateEventDelivered = new Promise<void>((resolveLate) => {
    releaseHistoryReads = resolveLate;
  });
  const holdHistory = async (route: import("@playwright/test").Route) => {
    await lateEventDelivered;
    await route.continue();
  };
  try {
    await page.evaluate(installModelFreeQueue);
    const boundary = await page.evaluate(() => ({
      webdriver: navigator.webdriver === true,
      projector:
        typeof (
          window as unknown as { __h3M2508ManagedExecutionProjection?: unknown }
        ).__h3M2508ManagedExecutionProjection === "function",
    }));
    // CRITICAL: fail before any queue click if the automation-only projection cannot be
    // selected; continuing would submit the visible native envelope and could start a model.
    expect(boundary, options.label).toEqual({
      webdriver: true,
      projector: true,
    });

    const intentField = container.locator('[data-h3-focus-key="app-intent"]');
    try {
      await expect(intentField).toBeVisible({ timeout: 60_000 });
    } catch {
      // The host removes the page snapshot when the run exits, so the status is named here.
      journeyFailure(
        `the intent field of the ${options.label} clip is absent; ${await shellStatusText(container)}`,
      );
    }
    await intentField.fill(
      `Verify a successful host terminal for the ${options.label} clip.`,
    );
    const duration = await chooseDurationFor(container, options.frames);
    const submit = container.locator('[data-h3-focus-key="app-submit"]');
    await expect(submit).toBeEnabled({ timeout: 30_000 });
    const fromSubmission = (await sampleProgress(page)).submitted;
    // A cold start prepares the canvas without execution; only the explicit queue action
    // that follows reaches the projector and the model-free host queue.
    const queueLabel = sidebarCopy("en").queueCurrentGraph;
    if ((await submit.textContent()) !== queueLabel) {
      await submit.click();
      await expect(submit).toHaveText(queueLabel, { timeout: 30_000 });
      await expect(submit).toBeEnabled();
      expect((await sampleProgress(page)).submitted).toBe(fromSubmission);
    }
    await page.route(/\/history\/[^/?]+$/, holdHistory);
    await submit.click();
    try {
      await expect
        .poll(
          async () => (await sampleProgress(page, fromSubmission)).started,
          { timeout: 180_000 },
        )
        .toBe(1);
    } catch {
      // The host removes the page snapshot when the run exits, so the status is named here.
      journeyFailure(
        `the queue click of the ${options.label} clip started no run; ${await shellStatusText(container)}`,
      );
    }
    const result = await awaitHostExecution(page, fromSubmission, 180_000);
    expect(result.errors).toEqual([]);
    expect(reportedArtifactNames(result.outputs)).toEqual([]);
    await expect.poll(() => closeResponses.length, { timeout: 60_000 }).toBe(1);
    expect(closeResponses[0]).toEqual({
      artifact: "null",
      status: 200,
      disposition: "verification_pending",
    });
    const identity = await page.evaluate((offset) => {
      const runtime = window as unknown as {
        __h3Sample?: { promptIds?: string[] };
        __h3M2332QueueReceipt?: {
          queuedAssetFree: boolean;
          queuedProductShellCount: number;
          originalSinkNodeId: string;
        };
      };
      return {
        promptIds: (runtime.__h3Sample?.promptIds ?? []).slice(offset),
        queuedAssetFree: runtime.__h3M2332QueueReceipt?.queuedAssetFree,
        shells: runtime.__h3M2332QueueReceipt?.queuedProductShellCount,
        sink: runtime.__h3M2332QueueReceipt?.originalSinkNodeId ?? "",
      };
    }, fromSubmission);
    expect(identity.promptIds).toHaveLength(1);
    expect(identity.queuedAssetFree).toBe(true);
    expect(identity.shells).toBe(1);
    const promptId = identity.promptIds[0]!;
    expect(closeRequests.at(-1)?.queuePromptId).toBe(promptId);

    // The host already emitted the successful model-free terminal. This event names only the
    // separately prepared clip; it is never evidence of model or provider generation.
    await page.evaluate(
      ({ acceptedPromptId, outputNodeId, locator }) => {
        const api = (
          window as unknown as { comfyAPI: { api: { api: EventTarget } } }
        ).comfyAPI.api.api;
        api.dispatchEvent(
          new CustomEvent("executed", {
            detail: {
              prompt_id: acceptedPromptId,
              node: outputNodeId,
              output: { images: [locator], animated: [true] },
            },
          }),
        );
      },
      {
        acceptedPromptId: promptId,
        outputNodeId: identity.sink,
        locator: options.locator,
      },
    );
    releaseHistoryReads();
    await expect.poll(() => closeResponses.length, { timeout: 60_000 }).toBe(2);
    expect(closeResponses[1]).toEqual({
      artifact: "locator",
      status: 200,
      disposition: "succeeded",
    });
    return { promptId, duration };
  } finally {
    releaseHistoryReads();
    await page.unroute(/\/history\/[^/?]+$/, holdHistory);
    page.off("request", onRequest);
    page.off("response", onResponse);
  }
}

/** Starts the execution watcher once per page; the Production runs read its samples. */
export async function startExecutionWatch(page: Page): Promise<void> {
  await watchHostExecution(page);
}
