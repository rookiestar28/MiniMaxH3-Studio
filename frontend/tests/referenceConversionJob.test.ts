import { describe, expect, it, vi } from "vitest";
import {
  decodeReferenceConversionError,
  decodeReferenceConversionStatus,
  encodeReferenceConversionCancel,
  encodeReferenceConversionRequest,
} from "../src/contracts/referenceConversionCodec";
import {
  ReferenceConversionClientError,
  createReferenceConversionClient,
  type ReferenceConversionFetch,
} from "../src/host/authoringActions";
import {
  REFERENCE_CONVERSION_MAX_WAIT_MS,
  startReferenceConversion,
} from "../src/lifecycle/referenceConversionJob";

const WORKSPACE = `authoring-${"a".repeat(32)}`;
const OTHER_WORKSPACE = `authoring-${"b".repeat(32)}`;
const JOB = `arc_${"A".repeat(22)}`;

function statusBody(over: Record<string, unknown> = {}) {
  return {
    schema: "h3.authoring.reference_conversion_status.v1",
    job_handle: JOB,
    workspace_handle: WORKSPACE,
    state: "running",
    progress_bp: 2500,
    sources_done: 0,
    sources_total: 2,
    code: null,
    ...over,
  };
}

function reply(status: number, body: unknown) {
  return { ok: status === 200, status, json: async () => body };
}

describe("reference conversion status codec", () => {
  it("decodes a running, a succeeded and a failed status", () => {
    expect(decodeReferenceConversionStatus(statusBody())).toMatchObject({
      state: "running",
      progressBp: 2500,
      sourcesTotal: 2,
    });
    expect(
      decodeReferenceConversionStatus(
        statusBody({ state: "succeeded", progress_bp: 10000, sources_done: 2 }),
      ).state,
    ).toBe("succeeded");
    expect(
      decodeReferenceConversionStatus(
        statusBody({ state: "failed", code: "reference_too_long" }),
      ).code,
    ).toBe("reference_too_long");
  });

  it.each([
    ["an extra key", { extra: 1 }],
    ["a wrong schema", { schema: "x" }],
    ["an unknown state", { state: "paused" }],
    ["progress over the bound", { progress_bp: 10001 }],
    ["done over total", { sources_done: 3 }],
    ["a failed state without a code", { state: "failed" }],
    ["a code on a running state", { code: "reference_too_long" }],
    ["an unknown failure code", { state: "failed", code: "boom" }],
    ["full progress that is not succeeded", { progress_bp: 10000 }],
    [
      "succeeded with unfinished sources",
      { state: "succeeded", progress_bp: 10000 },
    ],
    ["a malformed job handle", { job_handle: "arc_short" }],
  ])("refuses %s", (_name, over) => {
    expect(() => decodeReferenceConversionStatus(statusBody(over))).toThrow();
  });

  it("decodes only the closed error codes", () => {
    expect(
      decodeReferenceConversionError({
        schema: "h3.authoring.reference_conversion_error.v1",
        code: "unavailable",
      }),
    ).toBe("unavailable");
    expect(() =>
      decodeReferenceConversionError({
        schema: "h3.authoring.reference_conversion_error.v1",
        code: "teapot",
      }),
    ).toThrow();
  });

  it("encodes request bodies that carry only the workspace handle", () => {
    expect(JSON.parse(encodeReferenceConversionRequest(WORKSPACE))).toEqual({
      schema: "h3.authoring.reference_conversion_request.v1",
      workspace_handle: WORKSPACE,
    });
    expect(JSON.parse(encodeReferenceConversionCancel(WORKSPACE))).toEqual({
      schema: "h3.authoring.reference_conversion_cancel.v1",
      workspace_handle: WORKSPACE,
    });
    expect(() => encodeReferenceConversionRequest("nope")).toThrow();
  });
});

describe("reference conversion client", () => {
  it("creates, reads and cancels through the three routes", async () => {
    const fetchApi = vi.fn(async () => reply(200, statusBody()));
    const client = createReferenceConversionClient({
      fetchApi: fetchApi as unknown as ReferenceConversionFetch,
    });
    await client.create(WORKSPACE);
    await client.status(JOB, WORKSPACE);
    await client.cancel(JOB, WORKSPACE);
    const calls = fetchApi.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([path]) => path)).toEqual([
      "/h3-context/v1/authoring/reference-conversion",
      `/h3-context/v1/authoring/reference-conversion/${JOB}?workspace_handle=${WORKSPACE}`,
      `/h3-context/v1/authoring/reference-conversion/${JOB}/cancel`,
    ]);
    expect(calls.map(([, init]) => init.method)).toEqual([
      "POST",
      "GET",
      "POST",
    ]);
  });

  it("refuses a status of another workspace or another job", async () => {
    const other = createReferenceConversionClient({
      fetchApi: (async () =>
        reply(
          200,
          statusBody({ workspace_handle: OTHER_WORKSPACE }),
        )) as ReferenceConversionFetch,
    });
    await expect(other.create(WORKSPACE)).rejects.toMatchObject({
      code: "contract_failure",
    });
    const otherJob = createReferenceConversionClient({
      fetchApi: (async () =>
        reply(
          200,
          statusBody({ job_handle: `arc_${"B".repeat(22)}` }),
        )) as ReferenceConversionFetch,
    });
    await expect(otherJob.status(JOB, WORKSPACE)).rejects.toMatchObject({
      code: "contract_failure",
    });
  });

  it("keeps a closed refusal code and calls everything else a transport failure", async () => {
    const refusing = createReferenceConversionClient({
      fetchApi: (async () =>
        reply(404, {
          schema: "h3.authoring.reference_conversion_error.v1",
          code: "unavailable",
        })) as ReferenceConversionFetch,
    });
    await expect(refusing.status(JOB, WORKSPACE)).rejects.toMatchObject({
      code: "unavailable",
      status: 404,
    });
    const proxy = createReferenceConversionClient({
      fetchApi: (async () =>
        reply(502, { html: true })) as ReferenceConversionFetch,
    });
    await expect(proxy.status(JOB, WORKSPACE)).rejects.toMatchObject({
      code: "transport_failure",
    });
    const down = createReferenceConversionClient({
      fetchApi: (async () => {
        throw new Error("offline");
      }) as ReferenceConversionFetch,
    });
    await expect(down.create(WORKSPACE)).rejects.toBeInstanceOf(
      ReferenceConversionClientError,
    );
  });
});

function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

function scripted(statuses: unknown[]) {
  const queue = [...statuses];
  const client = {
    create: vi.fn(async () => decodeReferenceConversionStatus(queue.shift())),
    status: vi.fn(async () => {
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return decodeReferenceConversionStatus(next);
    }),
    cancel: vi.fn(async () => decodeReferenceConversionStatus(statusBody())),
  };
  return client as unknown as ReturnType<
    typeof createReferenceConversionClient
  > &
    typeof client;
}

describe("reference conversion job state machine", () => {
  it("reports progress and ends succeeded", async () => {
    const clock = fakeClock();
    const client = scripted([
      statusBody({ state: "queued", progress_bp: 0 }),
      statusBody({ progress_bp: 5000, sources_done: 1 }),
      statusBody({ state: "succeeded", progress_bp: 10000, sources_done: 2 }),
    ]);
    const seen: number[] = [];
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: (progress) => seen.push(progress.progressBp),
      ...clock,
    });
    await expect(run.done).resolves.toEqual({ kind: "succeeded" });
    expect(seen).toEqual([0, 5000, 10000]);
    expect(client.create).toHaveBeenCalledTimes(1);
  });

  it("maps a failed job to its closed code", async () => {
    const clock = fakeClock();
    const client = scripted([
      statusBody({ state: "queued", progress_bp: 0 }),
      statusBody({
        state: "failed",
        progress_bp: 100,
        code: "reference_too_long",
      }),
    ]);
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: () => undefined,
      ...clock,
    });
    await expect(run.done).resolves.toEqual({
      kind: "failed",
      code: "reference_too_long",
    });
  });

  it("cancels once on the server and ends cancelled even if the job finished first", async () => {
    const clock = fakeClock();
    const client = scripted([
      statusBody({ state: "queued", progress_bp: 0 }),
      statusBody({ progress_bp: 4000 }),
      statusBody({ state: "succeeded", progress_bp: 10000, sources_done: 2 }),
    ]);
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: () => undefined,
      ...clock,
    });
    await Promise.resolve();
    await Promise.resolve();
    run.cancel();
    run.cancel();
    await expect(run.done).resolves.toEqual({ kind: "cancelled" });
    expect(client.cancel).toHaveBeenCalledTimes(1);
  });

  it("retries a lost reply a bounded number of times, then fails", async () => {
    const clock = fakeClock();
    const lost = new ReferenceConversionClientError("transport_failure", 0);
    const client = scripted([
      statusBody({ state: "queued", progress_bp: 0 }),
      lost,
      lost,
      lost,
      lost,
      lost,
      lost,
    ]);
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: () => undefined,
      ...clock,
    });
    await expect(run.done).resolves.toEqual({
      kind: "failed",
      code: "reference_conversion_failed",
    });
    expect(client.status).toHaveBeenCalledTimes(6);
  });

  it("recovers when a lost reply is followed by a good one", async () => {
    const clock = fakeClock();
    const client = scripted([
      statusBody({ state: "queued", progress_bp: 0 }),
      new ReferenceConversionClientError("transport_failure", 0),
      statusBody({ state: "succeeded", progress_bp: 10000, sources_done: 2 }),
    ]);
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: () => undefined,
      ...clock,
    });
    await expect(run.done).resolves.toEqual({ kind: "succeeded" });
  });

  it("gives up after the wait bound and cancels the job", async () => {
    const clock = fakeClock();
    const running = statusBody({ progress_bp: 100 });
    const client = scripted([
      statusBody({ state: "queued", progress_bp: 0 }),
      ...Array.from(
        { length: Math.ceil(REFERENCE_CONVERSION_MAX_WAIT_MS / 1000) + 2 },
        () => running,
      ),
    ]);
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: () => undefined,
      ...clock,
    });
    await expect(run.done).resolves.toEqual({
      kind: "failed",
      code: "source_timeout",
    });
    expect(client.cancel).toHaveBeenCalledTimes(1);
  });

  it("stops polling at once when the surface goes away", async () => {
    const queue = [statusBody({ state: "queued", progress_bp: 0 })];
    const client = scripted(queue);
    const sleeping: { wake: (() => void) | null } = { wake: null };
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: () => undefined,
      sleep: (_ms, signal) =>
        new Promise<void>((resolve) => {
          sleeping.wake = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    });
    await vi.waitFor(() => expect(sleeping.wake).not.toBeNull());
    run.dispose();
    await expect(run.done).resolves.toEqual({ kind: "cancelled" });
    expect(client.status).not.toHaveBeenCalled();
    expect(client.cancel).toHaveBeenCalledTimes(1);
  });

  it("maps a busy service to a retry sentence code", async () => {
    const clock = fakeClock();
    const client = {
      create: vi.fn(async () => {
        throw new ReferenceConversionClientError("resource_limit", 429);
      }),
      status: vi.fn(),
      cancel: vi.fn(),
    } as unknown as ReturnType<typeof createReferenceConversionClient>;
    const run = startReferenceConversion({
      client,
      workspaceHandle: WORKSPACE,
      onProgress: () => undefined,
      ...clock,
    });
    await expect(run.done).resolves.toEqual({
      kind: "failed",
      code: "adapter_unavailable",
    });
  });
});
