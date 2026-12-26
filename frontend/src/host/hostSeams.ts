// Typed host-seam probes.
//
// Every product read of a ComfyUI `app`/`api`/LiteGraph member goes through exactly one owner
// module per seam family:
//   - this module: graph read, compile, host API, UI settings and registration families;
//   - `canvasOwnedWrite.ts`: the workflow store and `loadGraphData` (the only writer);
//   - `queueSeam.ts`: the queue callable (the only queue owner).
// A probe returns a `SeamResult`; product modules branch on that result and never on host
// internals. Probes read the member at the moment they are called and cache nothing, so the
// pinned host's call order and count stay exactly where the callers put them.
//
// IMPORTANT: a probe never guesses from a version string or DOM presence. An absent or
// reshaped member is a named refusal; the only fallbacks are the documented surfaces recorded by
// the companion host-seam probe policy contract. Keep its JSON basename out of this comment: the
// packaged-artifact reader scan treats any exact basename in frontend source as a bundle input.

export type SeamRefusal =
  | "graph_unreadable"
  | "graph_unavailable"
  | "graph_serialize_unavailable"
  | "graph_serialize_failed"
  | "graph_events_unavailable"
  | "graph_constructor_unavailable"
  | "graph_to_prompt_unavailable"
  | "load_api_json_unavailable"
  | "fetch_api_unavailable"
  | "file_url_unavailable"
  | "api_event_target_unavailable"
  | "ui_settings_unavailable"
  | "extension_registrar_unavailable"
  | "sidebar_tab_registration_unavailable"
  | "sidebar_tab_unregistration_unavailable"
  | "workflow_store_unavailable"
  | "load_graph_data_unavailable"
  | "queue_callable_unreadable"
  | "queue_callable_missing"
  | "toast_unavailable"
  | "modal_keyboard_guard_unavailable"
  | "canvas_keyboard_guard_unavailable";

export type SeamResult<T> =
  | Readonly<{ status: "ready"; value: T }>
  | Readonly<{ status: "unavailable"; reason: SeamRefusal }>;

export function seamReady<T>(value: T): SeamResult<T> {
  return Object.freeze({ status: "ready" as const, value });
}

export function seamUnavailable(reason: SeamRefusal): SeamResult<never> {
  return Object.freeze({ status: "unavailable" as const, reason });
}

export type EventSourceSeam = Readonly<{
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}>;

export type UiSettingsSeam = EventTarget & {
  getSettingValue(id: string): unknown;
  setSettingValueAsync?(id: string, value: unknown): Promise<unknown>;
};

/** The documented sidebar tab shape accepted by `registerSidebarTab`. */
export type SidebarTabDescriptor = {
  id: string;
  title: string;
  tooltip: string;
  icon: string;
  type: "custom";
  render(container: HTMLElement): void;
  destroy(): void;
};

export type SidebarTabSeam = Readonly<{
  /** The documented registration API (`registerSidebarTab`). */
  register(tab: SidebarTabDescriptor): void;
  /** Present only when the host exposes `unregisterSidebarTab`. */
  unregister: ((id: string) => void) | undefined;
  /** Present only when the host exposes `getSidebarTabs`. */
  enumerate: (() => Array<{ id: string }>) | undefined;
}>;

type GraphSeam = { serialize?: unknown; events?: unknown };
type GraphHost = {
  graph?: unknown;
  rootGraph?: unknown;
  rootGraphOrUndefined?: unknown;
};
type CanvasHost = { canvas?: unknown };

function isEventSource(value: unknown): value is EventSourceSeam {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { addEventListener?: unknown }).addEventListener ===
      "function" &&
    typeof (value as { removeEventListener?: unknown }).removeEventListener ===
      "function"
  );
}

// --- graph family (frontend.app.graph, .serialize, .events) ------------------------------

/**
 * The root graph the host shows, read by the quietest accessor it has.
 *
 * Frontends 1.57.1 through 1.61.7 return the same graph from `graph` (a deprecated alias),
 * `rootGraphOrUndefined` and `rootGraph`; only `rootGraph` logs a console error when it is read
 * before the host created its graph, and this extension re-probes that state on purpose. The
 * quiet accessor is therefore read by member presence, with no version test, and a host that has
 * neither newer member is read as it always was, through `graph`.
 */
function readRootGraph(app: GraphHost): unknown {
  if ("rootGraphOrUndefined" in app) return app.rootGraphOrUndefined;
  if ("rootGraph" in app) return app.rootGraph;
  return app.graph;
}

/**
 * The host graph object. The host creates its root graph after extension modules are
 * evaluated (frontend 1.51.9 returns `undefined` from `app.graph` until then, and a host
 * getter may throw); both are refusals the caller re-probes later, never exceptions.
 */
export function probeGraph(app: GraphHost): SeamResult<object> {
  let graph: unknown;
  try {
    graph = readRootGraph(app);
  } catch {
    return seamUnavailable("graph_unreadable");
  }
  return graph !== null && typeof graph === "object"
    ? seamReady(graph)
    : seamUnavailable("graph_unavailable");
}

/**
 * The root graph the host shows right now, or `undefined` while there is none. Frontends from
 * 1.61.6 keep one graph per open workflow and swap the root graph when the user changes workflow,
 * so a caller that must know whether the canvas it started on is still the one shown compares
 * this value by identity instead of holding on to `app.graph`.
 */
export function currentRootGraph(app: GraphHost): object | undefined {
  const graph = probeGraph(app);
  return graph.status === "ready" ? graph.value : undefined;
}

/**
 * The graph a graph-load hook announces it is configuring, when the host says so.
 *
 * Frontends from 1.61.6 call `beforeConfigureGraph(graphData, missingNodeTypes, app, context)` with
 * `context.graph` the graph being configured, which can be a background workflow's graph rather
 * than the one shown. Earlier frontends pass no fourth argument. The answer is by shape: a fourth
 * argument that is an object carrying an object `graph`. Anything else answers `undefined`, and the
 * caller then behaves as it did before the context existed.
 */
export function configuredGraphOf(
  hookArguments: readonly unknown[],
): object | undefined {
  try {
    const context = hookArguments[3];
    if (context === null || typeof context !== "object") return undefined;
    const graph = (context as { graph?: unknown }).graph;
    return graph !== null && typeof graph === "object" ? graph : undefined;
  } catch {
    // The hook runs inside the host's own load; an unreadable context reads as no context.
    return undefined;
  }
}

/** The graph serializer bound to its graph, without calling it. */
export function probeGraphSerializer(
  app: GraphHost,
): SeamResult<() => unknown> {
  const graph = probeGraph(app);
  if (graph.status !== "ready") return graph;
  const serialize = (graph.value as GraphSeam).serialize;
  if (typeof serialize !== "function")
    return seamUnavailable("graph_serialize_unavailable");
  const owner = graph.value;
  return seamReady(() => (serialize as () => unknown).call(owner));
}

/** Serialize the visible graph, classifying a throwing serializer as a refusal. */
export function serializeGraph(app: GraphHost): SeamResult<unknown> {
  const serializer = probeGraphSerializer(app);
  if (serializer.status !== "ready") return serializer;
  try {
    return seamReady(serializer.value());
  } catch {
    return seamUnavailable("graph_serialize_failed");
  }
}

/**
 * Exact stand-in for the optional-chained read `app.graph?.serialize?.()`: `undefined` when
 * the seam is absent, and a throwing serializer propagates to the caller's transaction
 * classifier. Use `serializeGraph` where the caller wants a named refusal instead.
 */
export function readVisibleGraph(app: GraphHost): unknown {
  const serializer = probeGraphSerializer(app);
  return serializer.status === "ready" ? serializer.value() : undefined;
}

export function probeGraphEvents(app: GraphHost): SeamResult<EventSourceSeam> {
  const graph = probeGraph(app);
  if (graph.status !== "ready") return graph;
  const events = (graph.value as GraphSeam).events;
  return isEventSource(events)
    ? seamReady(events)
    : seamUnavailable("graph_events_unavailable");
}

/**
 * The element on which the host announces `litegraph:set-graph`, or `undefined` when the host has
 * no canvas yet or the canvas element cannot take listeners.
 *
 * Absence is a capability, not a refusal: the caller keeps the single graph binding it always had
 * (policy fallback `single_binding_until_next_refresh`), so no `SeamRefusal` names it. The event
 * is present on the frontends observed (1.57.1, 1.59.11, 1.61.5 and 1.61.7); `app.canvas` reads
 * as `undefined` before the host's setup and never throws or logs there.
 */
export function probeGraphSwapSource(
  app: CanvasHost,
): EventSourceSeam | undefined {
  try {
    const canvas = app.canvas;
    if (canvas === null || typeof canvas !== "object") return undefined;
    const element = (canvas as { canvas?: unknown }).canvas;
    return isEventSource(element) ? element : undefined;
  } catch {
    // A host getter that throws reads as no canvas, like an unreadable graph.
    return undefined;
  }
}

/**
 * The live host graph class, for detached candidate construction.
 *
 * CRITICAL: construct from the live host graph class. Importing/bundling a second LiteGraph
 * runtime would split node registries and Pinia-scoped graph stores from the instance ComfyUI
 * will compile.
 */
export function probeGraphConstructor(
  app: GraphHost,
): SeamResult<new (serialized?: unknown) => unknown> {
  const graph = probeGraph(app);
  if (graph.status !== "ready") return graph;
  const constructor = (
    graph.value as { constructor?: new (serialized?: unknown) => unknown }
  ).constructor;
  return typeof constructor === "function" && constructor !== Object
    ? seamReady(constructor)
    : seamUnavailable("graph_constructor_unavailable");
}

// --- compile family (frontend.app.graph_to_prompt, frontend.app.load_api_json) -----------

/** `graphToPrompt` bound to the host app; call it with the same arguments as before. */
export function probeGraphToPrompt<Compiled>(app: {
  graphToPrompt?: (graph?: unknown) => Promise<Compiled> | Compiled;
}): SeamResult<(graph?: unknown) => Promise<Compiled> | Compiled> {
  const compile = app.graphToPrompt;
  return typeof compile === "function"
    ? seamReady(compile.bind(app))
    : seamUnavailable("graph_to_prompt_unavailable");
}

export function probeLoadApiJson(app: {
  loadApiJson?: unknown;
}): SeamResult<(prompt: Record<string, unknown>, name?: string) => unknown> {
  const load = app.loadApiJson;
  return typeof load === "function"
    ? seamReady(
        (
          load as (prompt: Record<string, unknown>, name?: string) => unknown
        ).bind(app),
      )
    : seamUnavailable("load_api_json_unavailable");
}

// --- host API family (frontend.api.fetch_api, .file_url, .event_target) -------------------

/**
 * `fetchApi` bound to the host api object.
 *
 * CRITICAL: bind before destructuring. `api.fetchApi` resolves the route through `this`, so
 * a detached reference reaches the wrong origin or throws.
 */
export function probeFetchApi<
  Fetch extends (...args: never[]) => unknown,
>(api: { fetchApi?: Fetch }): SeamResult<Fetch> {
  const fetchApi = api.fetchApi;
  return typeof fetchApi === "function"
    ? seamReady(fetchApi.bind(api) as Fetch)
    : seamUnavailable("fetch_api_unavailable");
}

export function probeFileUrl(api: {
  fileURL?: (route: string) => string;
}): SeamResult<(route: string) => string> {
  const fileURL = api.fileURL;
  return typeof fileURL === "function"
    ? seamReady(fileURL.bind(api))
    : seamUnavailable("file_url_unavailable");
}

export function probeApiEventTarget(api: unknown): SeamResult<EventSourceSeam> {
  return isEventSource(api)
    ? seamReady(api)
    : seamUnavailable("api_event_target_unavailable");
}

// --- host fetch timeout policy (frontend.api.fetch_api) ----------------------------------

/**
 * The init a ComfyUI frontend 1.57+ `api.fetchApi` reads: it aborts a request whose response
 * headers take over 60 s unless the caller passes `timeoutMs: null`. Older frontends hand the
 * unknown key to `fetch`, which ignores it.
 */
export type HostFetchInit = RequestInit & { timeoutMs?: number | null };

export type HostFetch = (path: string, init: HostFetchInit) => Promise<unknown>;

export type HostFetchRule =
  | Readonly<{ kind: "host-default" }>
  | Readonly<{ kind: "long"; budgetMs: number | null }>;

/** The preview route's cap of 120 s plus 15 s; the preview client's own timer uses it too. */
export const OUTPUT_PREVIEW_BUDGET_MS = 135_000;

/** A route the server caps at 60 s from handler start, plus 15 s. */
const EDGE_BUDGET_MS = 75_000;

const hostDefault: HostFetchRule = Object.freeze({ kind: "host-default" });
const long = (budgetMs: number | null): HostFetchRule =>
  Object.freeze({ kind: "long", budgetMs });

/**
 * Every route the product asks the host's fetch for, keyed by a path pattern: whole segments,
 * `{name}` for one non-empty segment, no query string.
 *
 * IMPORTANT: a new route gets a row here. A missing one still works, on the host's 60 s bound,
 * which is why the census test and not the runtime refuses it. A `host-default` row means the
 * server answers well inside 60 s; give a `long` row the server's own bound plus 15 s, never a
 * shorter one, or the browser abandons work the server is still doing.
 */
export const HOST_FETCH_POLICY: Readonly<Record<string, HostFetchRule>> =
  Object.freeze({
    // No client budget: the server waits on the model provider with no time limit of its own
    // (the Ollama path), and the Cancel action is the bound.
    "/h3-context/v1/sidebar/assisted": long(null),
    // comfyui_authoring_output: OUTPUT_RESPONSE_SECONDS = 120.
    "/h3-context/v1/authoring/output/{handle}/preview": long(
      OUTPUT_PREVIEW_BUDGET_MS,
    ),
    // comfyui_media_runtime_setup: resolution 30 s, activation 60 s, then another 30 s.
    "/h3-context/v1/media-runtime/setup": long(150_000),
    // comfyui_media_runtime_setup.status: resolve 30 s, then ensure 60 s.
    "/h3-context/v1/media-runtime": long(105_000),
    // production_authoring_import_service: 30 s, plus an activation of 60 s outside it.
    "/h3-context/v1/production/authoring-import": long(105_000),
    // The transition: one deadline of 75 s holds for a whole call, the longest being `begin`.
    "/h3-context/v1/authoring/clip-transition": long(90_000),
    // REQUEST_DEADLINE_SECONDS = 60 in each route's adapter.
    "/h3-context/v1/production/media-preview": long(EDGE_BUDGET_MS),
    "/h3-context/v1/authoring/media-preview": long(EDGE_BUDGET_MS),
    "/h3-context/retained-assets": long(EDGE_BUDGET_MS),
    "/h3-context/retained-assets/preview": long(EDGE_BUDGET_MS),
    "/h3-context/project-document": long(EDGE_BUDGET_MS),
    "/h3-context/project-recovery": long(EDGE_BUDGET_MS),
    // A user's opening video is read inside the request, and the first use after a server start
    // runs the media activation there too (60 s). The server's receipt for the video is one-shot,
    // so giving up early spends it for nothing.
    // Planning: activation 60 s, identity 15 s, facts 20 s.
    "/h3-context/v1/production/planning/action": long(110_000),
    // Prepare of segment 1: activation 60 s, identity 15 s, tail window 30 s.
    "/h3-context/v1/managed-sequences": long(120_000),
    // comfyui_authoring_media_leases: a 60 s deadline from handler start.
    "/h3-context/v1/authoring/media-source-leases": long(EDGE_BUDGET_MS),
    "/h3-context/v1/authoring/media-source-leases/open": long(EDGE_BUDGET_MS),
    // A chosen ceiling: the route has no hard cap, only a 30 s artifact inspection deadline.
    "/h3-context/v1/generation/coordinator": long(75_000),
    // The output family's cap is 120 s, but creating a render only queues it, and status and
    // cancel read the job.
    "/h3-context/v1/authoring/render": hostDefault,
    "/h3-context/v1/authoring/render/{handle}": hostDefault,
    "/h3-context/v1/authoring/render/{handle}/cancel": hostDefault,
    // The conversion job family answers from memory: create validates and queues, status and
    // cancel read the job. The conversion itself runs outside every request.
    "/h3-context/v1/authoring/reference-conversion": hostDefault,
    "/h3-context/v1/authoring/reference-conversion/{handle}": hostDefault,
    "/h3-context/v1/authoring/reference-conversion/{handle}/cancel":
      hostDefault,
    // ComfyUI's own routes.
    "/history/{id}": hostDefault,
    "/queue": hostDefault,
    // Server bound at most 45 s.
    "/h3-context/v1/authoring/action": hostDefault,
    "/h3-context/v1/authoring/output-capability": hostDefault,
    "/h3-context/v1/build/provenance": hostDefault,
    "/h3-context/v1/duration/resolve": hostDefault,
    "/h3-context/v1/generation/profile": hostDefault,
    "/h3-context/v1/input/geometry": hostDefault,
    "/h3-context/v1/managed-sequences/{id}": hostDefault,
    "/h3-context/v1/perception/status": hostDefault,
    "/h3-context/v1/production/action": hostDefault,
    "/h3-context/v1/production/film-download": hostDefault,
    "/h3-context/v1/provider/settings": hostDefault,
    "/h3-context/v1/sidebar/action": hostDefault,
    "/h3-context/workspace-state": hostDefault,
  });

/** The policy patterns a request path matches. The table is correct when that is at most one. */
export function matchingHostFetchPatterns(path: string): readonly string[] {
  const segments = path.split(/[?#]/u, 1)[0]!.split("/");
  return Object.keys(HOST_FETCH_POLICY).filter((pattern) => {
    const parts = pattern.split("/");
    return (
      parts.length === segments.length &&
      parts.every((part, index) =>
        part.startsWith("{")
          ? segments[index] !== ""
          : part === segments[index],
      )
    );
  });
}

/** `AbortSignal.any`, or the same over its own controller where the browser lacks it. */
function anySignal(signals: AbortSignal[]): AbortSignal {
  const native = (
    AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }
  ).any;
  if (typeof native === "function") return native.call(AbortSignal, signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    // Forwarding the reason keeps a budget expiry named `TimeoutError`.
    signal.addEventListener("abort", () => controller.abort(signal.reason), {
      once: true,
      signal: controller.signal,
    });
  }
  return controller.signal;
}

/**
 * The host's fetch with the policy applied. A `long` route loses the host's 60 s timer and, when
 * it has a budget, gains that bound over headers and body; its expiry rejects like any other
 * failed request. Every other route is passed through unchanged.
 *
 * IMPORTANT: no session may treat a `TimeoutError` differently from a network failure. Some
 * clients hand the rejection up unchanged, and a budget expiry counts as an ordinary failed request.
 */
export function withHostFetchPolicy<Fetch extends HostFetch>(
  fetchApi: Fetch,
): Fetch {
  const policed: HostFetch = (path, init) => {
    const [pattern] = matchingHostFetchPatterns(path);
    const rule =
      pattern === undefined ? hostDefault : HOST_FETCH_POLICY[pattern]!;
    if (rule.kind !== "long") return fetchApi(path, init);
    const next: HostFetchInit = { ...init, timeoutMs: null };
    if (rule.budgetMs !== null) {
      const budget = AbortSignal.timeout(rule.budgetMs);
      next.signal = init?.signal ? anySignal([init.signal, budget]) : budget;
    }
    return fetchApi(path, next);
  };
  return policed as Fetch;
}

// --- UI settings and registration (frontend.app.ui_settings, .register_extension,
//     .extension_manager.*_sidebar_tab) ----------------------------------------------------

export function probeUiSettings(app: {
  ui?: { settings?: unknown };
}): SeamResult<UiSettingsSeam> {
  const settings = app.ui?.settings;
  return settings !== null &&
    typeof settings === "object" &&
    typeof (settings as { getSettingValue?: unknown }).getSettingValue ===
      "function" &&
    isEventSource(settings)
    ? seamReady(settings as UiSettingsSeam)
    : seamUnavailable("ui_settings_unavailable");
}

export function probeExtensionRegistrar(app: {
  registerExtension?: unknown;
}): SeamResult<(extension: Record<string, unknown>) => void> {
  const register = app.registerExtension;
  return typeof register === "function"
    ? seamReady(
        (register as (extension: Record<string, unknown>) => void).bind(app),
      )
    : seamUnavailable("extension_registrar_unavailable");
}

/**
 * The sidebar-tab family. Registration requires the documented `registerSidebarTab`;
 * `getSidebarTabs` and `unregisterSidebarTab` are observed-but-undocumented and therefore
 * optional: when absent, the owner falls back to its own registration token (never to an
 * invented enumeration) and names the missing member on disposal.
 */
export function probeSidebarTabManager(app: {
  extensionManager?: unknown;
}): SeamResult<SidebarTabSeam> {
  const manager = app.extensionManager;
  if (manager === null || typeof manager !== "object")
    return seamUnavailable("sidebar_tab_registration_unavailable");
  const members = manager as {
    registerSidebarTab?: unknown;
    unregisterSidebarTab?: unknown;
    getSidebarTabs?: unknown;
  };
  if (typeof members.registerSidebarTab !== "function")
    return seamUnavailable("sidebar_tab_registration_unavailable");
  return seamReady(
    Object.freeze({
      register: (
        members.registerSidebarTab as (tab: SidebarTabDescriptor) => void
      ).bind(manager),
      unregister:
        typeof members.unregisterSidebarTab === "function"
          ? (members.unregisterSidebarTab as (id: string) => void).bind(manager)
          : undefined,
      enumerate:
        typeof members.getSidebarTabs === "function"
          ? (members.getSidebarTabs as () => Array<{ id: string }>).bind(
              manager,
            )
          : undefined,
    }),
  );
}

// --- host notifications (frontend.app.extension_manager.toast) -----------------------------

export type ToastMessage = Readonly<{
  severity: "success" | "info" | "warn" | "error";
  summary: string;
  detail?: string;
  life?: number;
}>;

/**
 * The host toast, when present. A notification is never load-bearing, so an absent toast is
 * a silent refusal the caller drops; this surface is not a census seam and nothing may
 * branch on it.
 */
export function probeToast(app: {
  extensionManager?: unknown;
}): SeamResult<(message: ToastMessage) => void> {
  const manager = app.extensionManager;
  const toast =
    manager !== null && typeof manager === "object"
      ? (manager as { toast?: unknown }).toast
      : undefined;
  const add =
    toast !== null && typeof toast === "object"
      ? (toast as { add?: unknown }).add
      : undefined;
  return typeof add === "function"
    ? seamReady((add as (message: ToastMessage) => void).bind(toast))
    : seamUnavailable("toast_unavailable");
}

// --- LiteGraph registry (frontend.litegraph.registered_node_types) ------------------------

/**
 * The raw node-definition registry, read lazily and without classification: the extension
 * module is evaluated before ComfyUI finishes registering every LiteGraph node class on the
 * supported host, and `classifyHostMappingReadiness` decides present-but-unready from the
 * raw value together with the readiness point.
 */
export function readNodeDefinitionRegistry(): unknown {
  return (
    globalThis as unknown as {
      LiteGraph?: { registered_node_types?: unknown };
    }
  ).LiteGraph?.registered_node_types;
}
