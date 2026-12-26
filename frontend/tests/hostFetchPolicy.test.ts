import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  OUTPUT_CAPABILITY,
  decodeOutputStatus,
} from "../src/contracts/authoringOutputCodec";
import { AUTHORING_PREVIEW_REQUEST_SCHEMA } from "../src/contracts/authoringPreviewCodec";
import {
  AUTHORING_MEDIA_LEASE_CAPABILITY_HEADER,
  AUTHORING_MEDIA_LEASE_REQUEST_SCHEMA,
  AUTHORING_MEDIA_LEASE_SUCCESS_SCHEMA,
  type AuthoringMediaLeaseCreateRequest,
} from "../src/contracts/authoringMediaLeaseCodec";
import type { ProductionWorkbenchProjection } from "../src/contracts/productionWorkbenchCodec";
import { DURATION_RESOLUTION_ROUTE } from "../src/host/durationResolutionClient";
import { initialSidebarStagesDraft } from "../src/components/SidebarStages";
import { createAuthoringSession } from "../src/host/authoringSession";
import { createClipTransitionSend } from "../src/host/clipTransitionClient";
import { createSidebarActionClient } from "../src/host/sidebarActions";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { validSidebarWorkspace } from "./sidebarWorkspaceFixture";
import { createAuthoringMediaPreviewClient } from "../src/host/authoringMediaPreview";
import { createAuthoringMediaSourceLeaseClient } from "../src/host/authoringMediaSourceLease";
import { createOutputClient } from "../src/host/authoringOutputActions";
import { createOutputPreview } from "../src/host/authoringOutputPreview";
import {
  HOST_FETCH_POLICY,
  matchingHostFetchPatterns,
  withHostFetchPolicy,
  type HostFetchInit,
} from "../src/host/hostSeams";
import { createMediaRuntimeClient } from "../src/host/mediaRuntimeClient";
import { createProductionAuthoringImportClient } from "../src/host/productionAuthoringImportClient";
import { createProductionMediaPreviewClient } from "../src/host/productionMediaPreview";
import { createProductionPlanningClient } from "../src/host/productionPlanningActions";
import { createManagedSequenceClient } from "../src/host/managedSequenceClient";
import { createProjectDocumentClient } from "../src/host/projectDocumentClient";
import { createProjectRecoveryClient } from "../src/host/projectRecoveryClient";
import { createRetainedAssetsClient } from "../src/host/retainedAssetsClient";
import { createSequenceCoordinatorClient } from "../src/host/sequenceCoordinator";
import { useHandle } from "./retainedAssetFixtures";
import { importRequest } from "./support/productionAuthoringImportFixture";

/** The long rows and their budgets, written out so that a changed row has to change here too. */
const LONG: Readonly<Record<string, number | null>> = {
  "/h3-context/v1/sidebar/assisted": null,
  "/h3-context/v1/authoring/output/{handle}/preview": 135_000,
  "/h3-context/v1/media-runtime/setup": 150_000,
  "/h3-context/v1/media-runtime": 105_000,
  "/h3-context/v1/production/authoring-import": 105_000,
  "/h3-context/v1/authoring/clip-transition": 90_000,
  "/h3-context/v1/production/planning/action": 110_000,
  "/h3-context/v1/managed-sequences": 120_000,
  "/h3-context/v1/production/media-preview": 75_000,
  "/h3-context/v1/authoring/media-preview": 75_000,
  "/h3-context/retained-assets": 75_000,
  "/h3-context/retained-assets/preview": 75_000,
  "/h3-context/project-document": 75_000,
  "/h3-context/project-recovery": 75_000,
  "/h3-context/v1/authoring/media-source-leases": 75_000,
  "/h3-context/v1/authoring/media-source-leases/open": 75_000,
  "/h3-context/v1/generation/coordinator": 75_000,
};
const HOST_DEFAULT = Object.keys(HOST_FETCH_POLICY).filter(
  (pattern) => !(pattern in LONG),
);
const example = (pattern: string) => pattern.replace(/\{[^}]+\}/g, "abc");

type Fetch = (path: string, init: HostFetchInit) => Promise<Response>;

/**
 * The host's fetch as ComfyUI frontend 1.57+ behaves: it gives up after 60 s without response
 * headers unless `timeoutMs` is null, and it honours the caller's signal.
 */
function host(
  answerAfterMs: number | null,
  answer: () => Response = () => new Response("{}"),
) {
  return vi.fn<Fetch>(
    (_path, init) =>
      new Promise<Response>((done, fail) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const settle = () => timers.forEach(clearTimeout);
        if (answerAfterMs !== null)
          timers.push(
            setTimeout(() => {
              settle();
              done(answer());
            }, answerAfterMs),
          );
        if (init.timeoutMs !== null)
          timers.push(
            setTimeout(() => {
              settle();
              fail(new DOMException("Fetch timeout", "TimeoutError"));
            }, 60_000),
          );
        const abort = () => {
          settle();
          fail(init.signal!.reason);
        };
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener("abort", abort, { once: true });
      }),
  );
}

/** Watches a promise so a test can ask whether it has settled yet. */
function watch(run: Promise<unknown>) {
  const seen: { settled: boolean; result?: unknown } = { settled: false };
  const done = run.then(
    (value) => {
      seen.settled = true;
      seen.result = { ok: true, value };
    },
    (error: Record<string, unknown>) => {
      seen.settled = true;
      seen.result = {
        ok: false,
        name: error.name,
        message: error.message,
        code: error.code,
        status: error.status,
      };
    },
  );
  return { seen, done };
}

beforeEach(() => {
  vi.useFakeTimers();
  // The platform's own timer ignores fake time.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () =>
        controller.abort(new DOMException("signal timed out", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("host fetch policy table", () => {
  it("holds exactly the expected long rows", () => {
    const long = Object.fromEntries(
      Object.entries(HOST_FETCH_POLICY).flatMap(([pattern, rule]) =>
        rule.kind === "long" ? [[pattern, rule.budgetMs]] : [],
      ),
    );
    expect(long).toEqual(LONG);
    expect(Object.isFrozen(HOST_FETCH_POLICY)).toBe(true);
  });

  it.each(Object.keys(LONG))("lets %s outlast 60 s", async (pattern) => {
    const fetch = host(70_000);
    const run = watch(
      withHostFetchPolicy(fetch)(example(pattern), { method: "GET" }),
    );
    await vi.advanceTimersByTimeAsync(70_000);
    await run.done;
    expect(run.seen.result).toMatchObject({ ok: true });
    expect(fetch.mock.calls[0]![1].timeoutMs).toBeNull();
  });

  it.each(HOST_DEFAULT)("leaves %s on the host's 60 s", async (pattern) => {
    const fetch = host(70_000);
    const init: HostFetchInit = { method: "GET" };
    const run = watch(withHostFetchPolicy(fetch)(example(pattern), init));
    await vi.advanceTimersByTimeAsync(60_000);
    await run.done;
    expect(run.seen.result).toMatchObject({ name: "TimeoutError" });
    expect(fetch.mock.calls[0]![1]).toBe(init);
  });

  it.each([true, false])(
    "expires a finite budget as TimeoutError (native any: %s)",
    async (native) => {
      const signals = AbortSignal as unknown as { any?: unknown };
      const any = signals.any;
      if (!native) signals.any = undefined;
      try {
        const run = watch(
          withHostFetchPolicy(host(null))("/h3-context/project-document", {
            signal: new AbortController().signal,
          }),
        );
        await vi.advanceTimersByTimeAsync(74_999);
        expect(run.seen.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await run.done;
        expect(run.seen.result).toMatchObject({ name: "TimeoutError" });
      } finally {
        signals.any = any;
      }
    },
  );

  it.each([
    ["/h3-context/v1/sidebar/assisted", true],
    ["/h3-context/project-document", true],
    ["/h3-context/project-document", false],
    ["/h3-context/v1/sidebar/action", true],
  ])(
    "keeps the caller's abort on %s (native any: %s)",
    async (path, native) => {
      const signals = AbortSignal as unknown as { any?: unknown };
      const any = signals.any;
      if (!native) signals.any = undefined;
      try {
        const caller = new AbortController();
        const run = watch(
          withHostFetchPolicy(host(null))(path, { signal: caller.signal }),
        );
        caller.abort();
        await run.done;
        expect(run.seen.result).toMatchObject({ name: "AbortError" });
      } finally {
        signals.any = any;
      }
    },
  );

  it("matches whole segments and ignores the query string", () => {
    for (const [path, pattern] of [
      [
        "/h3-context/v1/authoring/output-capability",
        "/h3-context/v1/authoring/output-capability",
      ],
      [
        "/h3-context/v1/authoring/output/aro_x/preview?workspace_handle=a",
        "/h3-context/v1/authoring/output/{handle}/preview",
      ],
      ["/h3-context/v1/media-runtime", "/h3-context/v1/media-runtime"],
      [
        "/h3-context/v1/media-runtime/setup",
        "/h3-context/v1/media-runtime/setup",
      ],
      [
        "/h3-context/v1/authoring/media-source-leases",
        "/h3-context/v1/authoring/media-source-leases",
      ],
      [
        "/h3-context/v1/authoring/media-source-leases/open",
        "/h3-context/v1/authoring/media-source-leases/open",
      ],
      [
        "/h3-context/v1/managed-sequences/p1?read_authority_fingerprint=a%2Fb",
        "/h3-context/v1/managed-sequences/{id}",
      ],
    ] as const)
      expect(matchingHostFetchPatterns(path)).toEqual([pattern]);
    expect(matchingHostFetchPatterns("/h3-context/v1/unknown")).toEqual([]);
  });
});

const outputStatus = decodeOutputStatus({
  schema: "h3.authoring.output_status.v1",
  workspace_handle: `authoring-${"a".repeat(32)}`,
  workspace_revision: 1,
  timeline_revision: 2,
  snapshot_fingerprint: `sha256:${"b".repeat(64)}`,
  job_handle: `arj_${"c".repeat(22)}`,
  output_handle: `aro_${"d".repeat(22)}`,
  state_version: 7,
  phase: "succeeded",
  progress_bp: 10000,
  failure: null,
  currency: "old_revision",
  availability: "available",
  output: {
    output_fingerprint: `sha256:${"e".repeat(64)}`,
    byte_length: 10000,
    width: 1280,
    height: 720,
    frame_count: 48,
    frame_rate_num: 24,
    frame_rate_den: 1,
    audio_streams: 1,
    output_profile_id: OUTPUT_CAPABILITY.output_profile_id,
    verified: true,
  },
});
const supported = { ...OUTPUT_CAPABILITY, supported: true };

function previewResponse() {
  const body = new ReadableStream<Uint8Array>({
    type: "bytes",
    pull(controller) {
      const request = (controller as ReadableByteStreamController).byobRequest!;
      (request.view as Uint8Array).set([1, 2, 3]);
      request.respond(3);
      controller.close();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "video/mp4",
      "content-length": "3",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "accept-ranges": "bytes",
      "content-disposition": 'inline; filename="authoring-preview.mp4"',
    },
  });
}

describe("output client timers", () => {
  it("delivers a preview the server held for 125 s", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:held");
    const owner = createOutputPreview(
      withHostFetchPolicy(host(125_000, previewResponse)),
    );
    const run = watch(
      owner.open(outputStatus, supported, new AbortController().signal),
    );
    await vi.advanceTimersByTimeAsync(125_000);
    await run.done;
    expect(run.seen.result).toMatchObject({
      ok: true,
      value: { url: "blob:held" },
    });
  });

  it("still aborts a render create at 120 s", async () => {
    // The host's 60 s bound is not under test here: a fetch that never answers leaves only the
    // client's own timer.
    const never = createOutputClient(() => new Promise<Response>(() => {}));
    const run = watch(
      never.create(
        {
          schema: "h3.authoring.output_create.v1",
          workspace_handle: `authoring-${"a".repeat(32)}`,
          workspace_revision: 1,
          timeline_revision: 2,
          snapshot_fingerprint: `sha256:${"b".repeat(64)}`,
          output_profile_id: OUTPUT_CAPABILITY.output_profile_id,
          idempotency_key: "request_123456789",
        },
        supported,
        new AbortController().signal,
      ),
    );
    await vi.advanceTimersByTimeAsync(119_999);
    expect(run.seen.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run.done;
    expect(run.seen.result).toMatchObject({ code: "aborted" });
  });
});

const fingerprint = (digit: string) => `sha256:${digit.repeat(64)}`;
const leaseRequest: AuthoringMediaLeaseCreateRequest = {
  schema: AUTHORING_MEDIA_LEASE_REQUEST_SCHEMA,
  operation: "create",
  requestId: "request-create",
  workspaceHandle: "workspace-1",
  workspaceRevision: 1,
  timelineRevision: 2,
  publicFingerprint: fingerprint("1"),
  manifestFingerprint: fingerprint("2"),
  profileFingerprint: fingerprint("3"),
  scope: "clip",
  clipId: "clip-1",
  assetId: "asset-1",
  derivativeKind: "video_proxy",
  ownerId: "clip-1",
  runtimeEpoch: 4,
  sourceStartFrame: 0,
  sourceEndFrame: 2,
};
function leaseCreated() {
  const body = JSON.stringify({
    schema: AUTHORING_MEDIA_LEASE_SUCCESS_SCHEMA,
    requestId: "request-create",
    operation: "create",
    leaseId: "lease-1",
    revision: 1,
    ownerId: "clip-1",
    runtimeEpoch: 4,
    ttlMs: 60_000,
    derivativeKind: "video_proxy",
    mediaType: "video/mp4",
    byteCount: 18,
    derivativeFingerprint: fingerprint("4"),
    assetFingerprint: fingerprint("5"),
    derivativeProfileId: "h3.authoring.media_derivatives.v6",
    profileFingerprint: fingerprint("3"),
    audioDisposition: "absent",
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).byteLength),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      [AUTHORING_MEDIA_LEASE_CAPABILITY_HEADER]: "a".repeat(64),
    },
  });
}

const projection = {
  schema: "h3.context.production_workbench_projection.v1",
  workspaceHandle: `pw_${"a".repeat(40)}`,
  workspaceId: "workspace.preview",
  workspaceRevision: 3,
  workspaceFingerprint: fingerprint("b"),
  segments: [],
  selectedSegmentIds: [],
  run: { state: "succeeded", completed: 1, total: 1 },
  generationSequence: null,
  reconstruction: { state: "complete" },
  authorityVersions: [],
  outputs: [
    {
      outputHandle: `out_${"c".repeat(40)}`,
      ordinal: 1,
      state: "ready",
      segmentId: null,
      preview: true,
    },
  ],
  allowedActions: ["preview_output"],
  blockerCodes: [],
  limits: { maxSegments: 64, maxOutputs: 65 },
} as unknown as ProductionWorkbenchProjection;

const signal = () => new AbortController().signal;

/** One entry per long family with a finite budget: the client call that reaches its route. */
const FAMILIES: ReadonlyArray<
  readonly [string, (fetchApi: Fetch) => Promise<unknown>]
> = [
  [
    "/h3-context/v1/authoring/output/{handle}/preview",
    (fetchApi) =>
      createOutputPreview(fetchApi).open(outputStatus, supported, signal()),
  ],
  [
    "/h3-context/v1/media-runtime/setup",
    (fetchApi) => createMediaRuntimeClient({ fetchApi }).send("rescan", {}),
  ],
  [
    "/h3-context/v1/media-runtime",
    (fetchApi) => createMediaRuntimeClient({ fetchApi }).readStatus(),
  ],
  [
    "/h3-context/v1/production/authoring-import",
    (fetchApi) =>
      createProductionAuthoringImportClient({ fetchApi }).send(importRequest()),
  ],
  [
    "/h3-context/v1/authoring/clip-transition",
    (fetchApi) =>
      createClipTransitionSend(fetchApi)("authoring-1", {
        action: "cancel",
        operationId: "transition-1",
      }),
  ],
  [
    "/h3-context/v1/production/planning/action",
    (fetchApi) =>
      createProductionPlanningClient({ fetchApi }).send(
        "request-1",
        "prepare_context",
        {
          workspace_handle: `pw_${"a".repeat(43)}`,
          expected_workspace_revision: 1,
          expected_workspace_fingerprint: fingerprint("a"),
          context_workspace_handle: `ws_${"b".repeat(43)}`,
          expected_report_revision: 0,
          expected_report_fingerprint: fingerprint("a"),
          expected_planning_revision: 0,
          target_seconds: 20,
          policy: "fixed_10",
        },
      ),
  ],
  [
    "/h3-context/v1/managed-sequences",
    (fetchApi) =>
      createManagedSequenceClient({ fetchApi }).send(
        "start.sequence.1",
        "start_sequence",
        {
          parent_sequence_id: "sequence.1",
          expected_revision: 0,
          authorization_fingerprint: fingerprint("1"),
        },
      ),
  ],
  [
    "/h3-context/v1/production/media-preview",
    (fetchApi) =>
      createProductionMediaPreviewClient({ fetchApi }).open(
        projection,
        projection.outputs[0]!,
        signal(),
      ),
  ],
  [
    "/h3-context/v1/authoring/media-preview",
    (fetchApi) =>
      createAuthoringMediaPreviewClient({ fetchApi }).open(
        {
          schema: AUTHORING_PREVIEW_REQUEST_SCHEMA,
          requestId: "request-1",
          workspaceHandle: "authoring-1",
          referenceRevision: 4,
          timelineRevision: 7,
          timelineContentFingerprint: fingerprint("a"),
          clipId: "clip-1",
        },
        signal(),
      ),
  ],
  [
    "/h3-context/retained-assets",
    (fetchApi) =>
      createRetainedAssetsClient({ fetchApi }).send({ intent: "list" }),
  ],
  [
    "/h3-context/retained-assets/preview",
    (fetchApi) =>
      createRetainedAssetsClient({ fetchApi }).preview(useHandle, signal()),
  ],
  [
    "/h3-context/project-document",
    (fetchApi) => createProjectDocumentClient({ fetchApi }).open("{}"),
  ],
  [
    "/h3-context/project-recovery",
    (fetchApi) =>
      createProjectRecoveryClient({ fetchApi }).send({ intent: "status" }),
  ],
  [
    "/h3-context/v1/authoring/media-source-leases",
    (fetchApi) =>
      createAuthoringMediaSourceLeaseClient({ fetchApi }).create(
        leaseRequest,
        signal(),
        fingerprint("5"),
      ),
  ],
  [
    "/h3-context/v1/authoring/media-source-leases/open",
    async (fetchApi) => {
      const lease = await createAuthoringMediaSourceLeaseClient({
        fetchApi: (path, init) =>
          path.endsWith("/open")
            ? fetchApi(path, init)
            : Promise.resolve(leaseCreated()),
        requestId: () => "request-open",
      }).create(leaseRequest, signal(), fingerprint("5"));
      return lease.open(signal());
    },
  ],
  [
    "/h3-context/v1/generation/coordinator",
    (fetchApi) =>
      createSequenceCoordinatorClient({ fetchApi }).send(
        "child.read",
        "read_sequence",
        { run_handle: `run_${"a".repeat(40)}` },
      ),
  ],
];

/**
 * These clients hand the fetch's own rejection to their session, so the two results differ only in
 * the rejection itself. What a session reads from it must not differ.
 */
const PASS_THROUGH = new Set([
  "/h3-context/v1/production/planning/action",
  "/h3-context/v1/managed-sequences",
  "/h3-context/v1/production/media-preview",
  "/h3-context/project-document",
  "/h3-context/project-recovery",
  "/h3-context/v1/generation/coordinator",
]);

describe("a budget expiry is a network failure to each client", () => {
  it("covers every finite long row", () => {
    expect(FAMILIES.map(([pattern]) => pattern).sort()).toEqual(
      Object.keys(LONG)
        .filter((pattern) => LONG[pattern] !== null)
        .sort(),
    );
  });

  it.each(FAMILIES)("%s", async (pattern, run) => {
    const failing = vi.fn<Fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    const network = watch(run(failing));
    await vi.advanceTimersByTimeAsync(0);
    await network.done;

    const fetch = host(null);
    const expired = watch(run(withHostFetchPolicy(fetch)));
    await vi.advanceTimersByTimeAsync(LONG[pattern]! - 1);
    expect(expired.seen.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expired.done;

    // The request reached this family's own route, so the equality is about its failure.
    expect(matchingHostFetchPatterns(fetch.mock.calls[0]![0])).toEqual([
      pattern,
    ]);
    if (!PASS_THROUGH.has(pattern)) {
      expect(expired.seen.result).toEqual(network.seen.result);
      return;
    }
    expect(network.seen.result).toMatchObject({ name: "TypeError" });
    expect(expired.seen.result).toMatchObject({ name: "TimeoutError" });
    // The sessions branch on an AbortError, a string code or a code-shaped message, only.
    for (const seen of [network.seen, expired.seen]) {
      const result = seen.result as {
        ok: boolean;
        name: string;
        message: string;
        code: unknown;
      };
      expect(result.ok).toBe(false);
      expect(result.name).not.toBe("AbortError");
      expect(typeof result.code).not.toBe("string");
      expect(result.message).not.toMatch(/^[a-z_]{1,64}$/);
    }
  });
});

describe("assisted authoring has no time limit of the browser's", () => {
  it("stays busy past 15 minutes, and Cancel still ends it", async () => {
    const session = createShellSession();
    session.workspaceState = {
      status: "ready",
      projection: validSidebarWorkspace,
    };
    session.workspaceDraft = initialSidebarStagesDraft(validSidebarWorkspace);
    session.providerSessionHandle = `ps_${"a".repeat(32)}`;
    const held = host(null);
    const cancels: string[] = [];
    const fetchApi = withHostFetchPolicy(
      (path: string, init: HostFetchInit) => {
        const { action } = JSON.parse(String(init.body)) as { action: string };
        if (action !== "cancel_assisted_execution") return held(path, init);
        cancels.push(path);
        return Promise.resolve(new Response("{}", { status: 503 }));
      },
    );
    const controller = createAuthoringSession({
      session,
      deps: {
        actions: createSidebarActionClient({
          fetchApi,
          providerSessionHandle: () => session.providerSessionHandle,
        }),
      },
      actions: { renderCurrent: vi.fn() },
    } as unknown as ShellRuntime);

    const run = watch(
      controller.runWorkspaceAction({ action: "optimize_prompt", payload: {} }),
    );
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(run.seen.settled).toBe(false);
    expect(session.assistedBusy).toBe(true);
    expect(held).toHaveBeenCalledOnce();

    await controller.runWorkspaceAction({
      action: "cancel_assisted_execution",
      payload: {},
    });
    await run.done;
    expect(cancels).toEqual(["/h3-context/v1/sidebar/assisted"]);
    expect(held.mock.calls[0]![1].signal!.aborted).toBe(true);
    expect(session.assistedBusy).toBe(false);
  });
});

describe("route census", () => {
  const source = resolve(__dirname, "../src");
  const files = readdirSync(source, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => /\.tsx?$/.test(name));
  const text = new Map(
    files.map((name) => [name, readFileSync(join(source, name), "utf8")]),
  );

  const constants = new Map<string, string>([
    ["OUTPUT_CAPABILITY.job_path", OUTPUT_CAPABILITY.job_path],
    ["OUTPUT_CAPABILITY.output_path", OUTPUT_CAPABILITY.output_path],
    ["DURATION_RESOLUTION_ROUTE", DURATION_RESOLUTION_ROUTE],
  ]);
  for (const body of text.values())
    for (const [, name, value] of body.matchAll(
      /\bconst (\w*(?:ROUTE|PREFIX)\w*)(?::[^=]+)? =\s*"(\/[^"]*)"/g,
    ))
      constants.set(name!, value!);

  // Paths the product names but never hands to the host's fetch.
  const notFetched = new Set([
    // A base the preview and download paths are composed from.
    OUTPUT_CAPABILITY.output_path,
    // A native download link, not a fetch.
    "/h3-context/v1/production/film/",
    `${OUTPUT_CAPABILITY.output_path}/x/download`,
  ]);

  const paths = new Set<string>();
  for (const body of text.values()) {
    for (const [, path] of body.matchAll(
      /["'`](\/(?:h3-context|history)\/[^"'`]*|\/queue)["'`]/g,
    ))
      paths.add(path!.replace(/\$\{[^}]*\}/g, "x"));
    // `${CONSTANT}/rest` and `CONSTANT + "/rest"`.
    for (const [, name, rest] of [
      ...body.matchAll(
        /`\$\{([\w.]+)\}(\/(?:[^`$]|\$\{(?:[^{}]|\{[^}]*\})*\})*)`/g,
      ),
      ...body.matchAll(/\b(\w+_ROUTE) \+ "(\/[^"]*)"/g),
    ]) {
      const base = constants.get(name!);
      if (base === undefined) continue;
      const tail = rest!.replace(/\$\{[^}]*\}/g, "x").split("?")[0]!;
      // The output path's last segment is the preview-or-download kind.
      if (name === "OUTPUT_CAPABILITY.output_path")
        for (const kind of ["preview", "download"])
          paths.add(`${base}${tail.replace(/\/x$/, `/${kind}`)}`);
      else paths.add(`${base}${tail}`);
    }
  }
  paths.add(DURATION_RESOLUTION_ROUTE);
  const fetched = [...paths].filter((path) => !notFetched.has(path));

  it("classifies every path exactly once", () => {
    for (const path of fetched)
      expect([path, matchingHostFetchPatterns(path).length]).toEqual([path, 1]);
  });

  it("has no row without a caller", () => {
    const used = new Set(fetched.flatMap(matchingHostFetchPatterns));
    expect(
      Object.keys(HOST_FETCH_POLICY).filter((row) => !used.has(row)),
    ).toEqual([]);
  });

  it("sees every first argument handed to the host's fetch", () => {
    // A call with a plain variable hides its route from this census, so each one is named here.
    const variables: Readonly<Record<string, string>> = {
      "host/authoringOutputActions.ts": "path",
      // The policy wrapper itself.
      "host/hostSeams.ts": "path",
      "host/managedSequenceClient.ts": "path",
      "host/mediaRuntimeClient.ts": "path",
    };
    const unknown: string[] = [];
    for (const [name, body] of text)
      for (const [, argument] of body.matchAll(
        /\b(?:fetchApi|fetchOutput)\(\s*([^,\n)]+)/g,
      )) {
        const first = argument!.trim();
        // A literal, a route constant, or a route constant with a literal suffix.
        if (first.startsWith("`") || constants.has(first.split(" + ")[0]!))
          continue;
        if (variables[name] === first) continue;
        // A declaration's parameter list, not a call.
        if (first.includes(":")) continue;
        unknown.push(`${name}: ${first}`);
      }
    expect(unknown).toEqual([]);
  });
});
