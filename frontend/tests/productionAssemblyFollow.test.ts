import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProductionWorkbenchProjection } from "../src/contracts/productionWorkbenchCodec";
import {
  PRODUCTION_CONFLICT_REFUSED,
  ProductionClientError,
  type ProductionClientResult,
} from "../src/host/productionActions";
import { createProductionSession } from "../src/host/productionSession";
import { createLocaleStore } from "../src/i18n/localeStore";
import {
  ASSEMBLY_FOLLOW_BASE_MS,
  ASSEMBLY_FOLLOW_CAP_MS,
} from "../src/lifecycle/nleAssemblyFollow";
import { NLE_OWNER_RENEWAL_INTERVAL_MS } from "../src/lifecycle/nleOwnerRenewal";
import { createNleWorkspaceOwnerRenewal } from "../src/lifecycle/nleWorkspaceOwnerRenewal";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

// The sequence panel shows `session.productionState.projection.assembly`, and nothing read
// Production again while the server ran the assembly: the panel said "assembling" until the user
// pressed Refresh. These tests drive the real Production session and the real renewal wiring with
// fake timers and a scripted action client.

const handle = `pw_${"a".repeat(43)}`;
type AssemblyState =
  "unavailable" | "planned" | "running" | "cancelling" | "succeeded" | "failed";

function projectionOf(
  state: AssemblyState,
  completed = 0,
  revision = 1,
): ProductionWorkbenchProjection {
  return {
    workspaceHandle: handle,
    workspaceId: "workspace_1",
    workspaceRevision: revision,
    workspaceFingerprint: `sha256:${String(revision).padStart(64, "0")}`,
    assembly: {
      state,
      progress: { completed, total: 5 },
      // What Assemble sends back to the server: the capability, the sequence and the one profile.
      capabilityFingerprint: `sha256:${"c".repeat(64)}`,
      managedSequenceFingerprint: `sha256:${"d".repeat(64)}`,
      artifactReceiptFingerprints: [],
      cutBoundaryReceiptFingerprints: [],
      outputProfileId: "h3_native_av_v1",
      outputProfiles: [
        {
          outputProfileId: "h3_native_av_v1",
          capabilityFingerprint: `sha256:${"c".repeat(64)}`,
        },
      ],
    },
    segments: [],
    allowedActions: [
      "read_projection",
      "assemble_sequence",
      "cancel_assembly",
      "retry_assembly",
      "release_workspace",
    ],
  } as unknown as ProductionWorkbenchProjection;
}

type Send = (
  requestId: string,
  action: string,
  input: unknown,
  signal?: AbortSignal,
) => Promise<ProductionClientResult>;

const editorHandle = `aw_${"b".repeat(43)}`;

function harness(options: {
  initial: ProductionWorkbenchProjection;
  send: Send;
  page?: string;
  authoringSend?: (...args: unknown[]) => Promise<unknown>;
}) {
  window.sessionStorage.clear();
  const visibility = { value: "visible" };
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility.value,
  });
  const page = { selected: options.page ?? "production" };
  const workflow = { tab: "A" };
  const session = createShellSession();
  session.container = document.createElement("div");
  session.productionState = { status: "ready", projection: options.initial };
  const send = vi.fn(options.send);
  const authoringSend = vi.fn(options.authoringSend ?? (async () => undefined));
  const statuses: string[] = [];
  const renders: string[] = [];
  const actions: Record<string, unknown> = {};
  const deps = {
    app: {},
    appModeController: { activeWorkflow: () => workflow },
    appModeLifecycle: { invalidate: vi.fn() },
    host: { refreshGraph: vi.fn() },
    localeStore: createLocaleStore(),
    pageRegistry: { getSnapshot: () => ({ selected: page.selected }) },
    productionActions: { readAccumulated: vi.fn(), send },
    authoringActions: { send: authoringSend },
    productionDestinations: {
      peek: () => undefined,
      ownedByAnotherWorkflow: () => false,
      markUnavailable: vi.fn(),
      bindProject: vi.fn(),
    },
    productionProposalDispatcher: {
      refreshProjection: vi.fn(),
      resetAll: vi.fn(),
      captureCurrent: vi.fn(),
      bind: vi.fn(),
      advanceProjection: vi.fn(),
    },
  };
  const runtime = { session, deps, actions } as unknown as ShellRuntime;
  const closePreview = vi.fn();
  Object.assign(actions, {
    // Every render records the Production state the panel would draw: its status in `statuses`, and
    // the status, assembly state and progress in `renders`. A projection that is installed but not
    // drawn leaves the panel stale, so the tests read `renders`, not only the session.
    renderCurrent: vi.fn(() => {
      statuses.push(session.productionState.status);
      renders.push(shown(session));
    }),
    currentProjection: () => undefined,
    currentProjectionSuppression: () => undefined,
    clearDeferredAppModeProjections: vi.fn(),
    clearDeferredAppModeTerminals: vi.fn(),
    clearDeferredManagedArtifacts: vi.fn(),
    clearActiveAppModeExecution: vi.fn(),
    closeProductionMediaPreview: closePreview,
    browserRequestSessionToken: "token",
    nextAuthoringRequestId: () => "authoring-request",
  });
  const production = createProductionSession(runtime);
  const renewal = createNleWorkspaceOwnerRenewal(runtime);
  Object.assign(actions, production, renewal);
  // The spy wraps the renewal's own note, so a test sees every note and the renewal still gets it.
  const note = vi.fn(renewal.nleNoteProductionExchange);
  actions.nleNoteProductionExchange = note;
  const followReads = () =>
    send.mock.calls.filter(
      ([, action, , signal]) => action === "read_projection" && signal,
    ).length;
  const renewalReads = () =>
    send.mock.calls.filter(
      ([, action, , signal]) => action === "read_projection" && !signal,
    ).length;
  return {
    session,
    send,
    authoringSend,
    note,
    bindProject: deps.productionDestinations.bindProject,
    refreshProjection: deps.productionProposalDispatcher.refreshProjection,
    statuses,
    renders,
    closePreview,
    page,
    visibility,
    actions: production,
    sync: () => renewal.nleSyncOwnerRenewal(),
    stop: () => renewal.nleStopOwnerRenewal(),
    followReads,
    renewalReads,
  };
}

const shown = (session: { productionState: unknown }) => {
  const state = session.productionState as {
    status: string;
    projection?: ProductionWorkbenchProjection;
  };
  return `${state.status}:${state.projection?.assembly.state}:${state.projection?.assembly.progress.completed}`;
};

afterEach(() => {
  vi.useRealTimers();
});

describe("the assembly panel follows the server", () => {
  it("shows progress and the result after Assemble, without a manual refresh", async () => {
    vi.useFakeTimers();
    const later = [
      projectionOf("running", 2, 3),
      projectionOf("succeeded", 5, 4),
    ];
    const h = harness({
      initial: projectionOf("unavailable"),
      send: async (_id, action) => {
        if (action === "assemble_sequence")
          return { status: 200, projection: projectionOf("running", 0, 2) };
        const next = later.shift() ?? projectionOf("succeeded", 5, 4);
        return { status: 200, projection: next };
      },
    });
    await h.actions.runProductionIntent({ action: "assemble_sequence" });
    // The reply of the assemble intent: running, 0 of 5.
    expect(shown(h.session)).toBe("ready:running:0");
    expect(h.followReads()).toBe(0);

    // The intent drew its own reply.
    expect(h.renders.at(-1)).toBe("ready:running:0");

    // Each install of the follow is drawn, not only stored: the panel shows what the server says.
    const drawn = h.renders.length;
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(shown(h.session)).toBe("ready:running:2");
    expect(h.renders.length).toBeGreaterThan(drawn);
    expect(h.renders.at(-1)).toBe("ready:running:2");
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(shown(h.session)).toBe("ready:succeeded:5");
    expect(h.renders.at(-1)).toBe("ready:succeeded:5");
    expect(h.followReads()).toBe(2);

    // A terminal state ends the follow: no further follow read, however long the page stays.
    await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS / 2);
    expect(h.followReads()).toBe(2);
    h.stop();
  });

  it("goes on through a run of failed reads, then installs the next answer", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const h = harness({
      initial: projectionOf("running", 1),
      send: async () => {
        attempts += 1;
        // Five reads in a row fail, as on a host that is busy running the assembly.
        if (attempts <= 5)
          throw new ProductionClientError("internal_failure", 500);
        return {
          status: 200,
          projection:
            attempts === 6
              ? projectionOf("running", 2, 3)
              : projectionOf("succeeded", 5, 4),
        };
      },
    });
    h.sync();
    // Reads fall at 3 s and then every 10 s: 3, 13, 23, 33, 43. None of them leaves the ready state.
    await vi.advanceTimersByTimeAsync(43_000);
    expect(attempts).toBe(5);
    expect(shown(h.session)).toBe("ready:running:1");
    expect(h.statuses).not.toContain("error");
    // The sixth read, at 53 s, installs; the follow is back at the base interval.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shown(h.session)).toBe("ready:running:2");
    expect(h.renders.at(-1)).toBe("ready:running:2");
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(shown(h.session)).toBe("ready:succeeded:5");
    expect(h.renders.at(-1)).toBe("ready:succeeded:5");
    h.stop();
  });

  it("follows a cancelling assembly to its end", async () => {
    vi.useFakeTimers();
    const later = [
      projectionOf("cancelling", 3, 2),
      projectionOf("failed", 3, 3),
    ];
    const h = harness({
      initial: projectionOf("running", 3),
      send: async () => ({
        status: 200,
        projection: later.shift() ?? projectionOf("failed", 3, 3),
      }),
    });
    h.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS * 2);
    expect(shown(h.session)).toBe("ready:failed:3");
    await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS / 2);
    expect(h.followReads()).toBe(2);
    h.stop();
  });

  it("does not follow a workspace whose assembly is not in flight", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("succeeded", 5),
      send: async () => ({
        status: 200,
        projection: projectionOf("succeeded", 5),
      }),
    });
    h.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS * 10);
    expect(h.followReads()).toBe(0);
    h.stop();
  });

  describe("stops and resumes with the page", () => {
    const stillRunning = async (): Promise<ProductionClientResult> => ({
      status: 200,
      projection: projectionOf("running", 1),
    });

    it("reads nothing while the tab is hidden, and resumes when it is shown", async () => {
      vi.useFakeTimers();
      const h = harness({
        initial: projectionOf("running", 1),
        send: stillRunning,
      });
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      expect(h.followReads()).toBe(1);
      // The tab is hidden. Even without a visibility event reaching the page, a due tick looks
      // at the page again and reads nothing.
      h.visibility.value = "hidden";
      await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS);
      expect(h.followReads()).toBe(1);
      h.visibility.value = "visible";
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      expect(h.followReads()).toBe(2);
      h.stop();
    });

    it("reads nothing while the Production page is not selected, and resumes on return", async () => {
      vi.useFakeTimers();
      const h = harness({
        initial: projectionOf("running", 1),
        send: stillRunning,
      });
      h.sync();
      h.page.selected = "context";
      h.sync();
      await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS);
      expect(h.followReads()).toBe(0);
      h.page.selected = "production";
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      expect(h.followReads()).toBe(1);
      h.stop();
    });

    it("stops for good when the view is released", async () => {
      vi.useFakeTimers();
      const h = harness({
        initial: projectionOf("running", 1),
        send: stillRunning,
      });
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      expect(h.followReads()).toBe(1);
      h.stop();
      await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS);
      expect(h.followReads()).toBe(1);
    });

    it("stops at the 30-minute cap and leaves the Refresh control the way", async () => {
      vi.useFakeTimers();
      const h = harness({
        initial: projectionOf("running", 1),
        send: stillRunning,
      });
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_CAP_MS);
      const atCap = h.followReads();
      expect(atCap).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_CAP_MS);
      expect(h.followReads()).toBe(atCap);
      // The Refresh control is an ordinary read_projection intent and still works.
      await h.actions.runProductionIntent({ action: "read_projection" });
      expect(shown(h.session)).toBe("ready:running:1");
      h.stop();
    });
  });

  describe("never takes the user's turn", () => {
    it("neither drops nor aborts a user intent that arrives while a follow read is in flight", async () => {
      vi.useFakeTimers();
      let releaseFollow!: (value: ProductionClientResult) => void;
      const h = harness({
        initial: projectionOf("running", 1),
        send: async (_id, action) => {
          if (action === "cancel_assembly")
            return {
              status: 200,
              projection: projectionOf("cancelling", 2, 5),
            };
          // The follow read: held open until the test releases it.
          return new Promise<ProductionClientResult>((resolve) => {
            releaseFollow = resolve;
          });
        },
      });
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      expect(h.followReads()).toBe(1);
      // The follow read is in flight; the state is still ready, so the user's click is not dropped.
      expect(h.session.productionState.status).toBe("ready");
      await h.actions.runProductionIntent({ action: "cancel_assembly" });
      expect(
        h.send.mock.calls.some(([, action]) => action === "cancel_assembly"),
      ).toBe(true);
      expect(shown(h.session)).toBe("ready:cancelling:2");
      // The follow's late answer is older than what the user's intent installed: it is dropped.
      releaseFollow({ status: 200, projection: projectionOf("running", 1, 4) });
      await vi.advanceTimersByTimeAsync(0);
      expect(shown(h.session)).toBe("ready:cancelling:2");
      h.stop();
    });

    it("does not overlap a pending intent: no tick reads while the user's intent is pending", async () => {
      vi.useFakeTimers();
      let releaseIntent!: (value: ProductionClientResult) => void;
      const h = harness({
        initial: projectionOf("running", 1),
        send: async (_id, action) => {
          if (action === "cancel_assembly")
            return new Promise<ProductionClientResult>((resolve) => {
              releaseIntent = resolve;
            });
          return { status: 200, projection: projectionOf("running", 1) };
        },
      });
      h.sync();
      const intent = h.actions.runProductionIntent({
        action: "cancel_assembly",
      });
      expect(h.session.productionState.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS * 5);
      expect(h.followReads()).toBe(0);
      releaseIntent({
        status: 200,
        projection: projectionOf("cancelling", 1, 2),
      });
      await intent;
      expect(shown(h.session)).toBe("ready:cancelling:1");
      // The intent has settled: the follow resumes.
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      expect(h.followReads()).toBe(1);
      h.stop();
    });

    it("leaves an open preview open and reads nothing while it is open", async () => {
      vi.useFakeTimers();
      const h = harness({
        initial: projectionOf("running", 1),
        send: async () => ({
          status: 200,
          projection: projectionOf("running", 1, 9),
        }),
      });
      h.session.productionMediaPreview = {
        status: "loading",
        workspaceRevision: 1,
        outputHandle: "output_1",
      };
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS * 5);
      expect(h.followReads()).toBe(0);
      expect(h.closePreview).not.toHaveBeenCalled();
      expect(h.session.productionMediaPreview.status).toBe("loading");
      // The preview closes: the follow reads again.
      h.session.productionMediaPreview = { status: "closed" };
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      expect(h.followReads()).toBe(1);
      expect(h.closePreview).not.toHaveBeenCalled();
      h.stop();
    });

    it("never takes the abort slot of the owner", async () => {
      vi.useFakeTimers();
      const h = harness({
        initial: projectionOf("running", 1),
        send: async () => ({
          status: 200,
          projection: projectionOf("running", 2, 2),
        }),
      });
      h.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS * 3);
      expect(h.followReads()).toBeGreaterThan(0);
      expect(h.session.productionAbort).toBeUndefined();
      h.stop();
    });
  });
});

describe("the follow installs a reply like a read_projection intent", () => {
  const other = `pw_${"z".repeat(43)}`;
  it.each([
    ["a Context binding of another project is dropped", other, "workspace_9"],
    ["a Context binding of this project is kept", handle, "workspace_1"],
  ] as const)(
    "installs a reply exactly as a read_projection intent does: %s",
    async (_name, boundHandle, boundId) => {
      vi.useFakeTimers();
      const server = projectionOf("running", 3, 9);
      const seed = (h: ReturnType<typeof harness>) => {
        h.session.productionContextBinding = Object.freeze({
          productionWorkspaceHandle: boundHandle,
          productionWorkspaceId: boundId,
          contextWorkspaceHandle: "ws_context",
        });
      };
      const observe = (h: ReturnType<typeof harness>) => ({
        state: h.session.productionState,
        handle: h.session.productionSessionHandle,
        stored: { ...window.sessionStorage },
        binding: h.session.productionContextBinding,
        bound: h.bindProject.mock.calls,
        refreshed: h.refreshProjection.mock.calls,
        noted: h.note.mock.calls,
        // The intent path renders more often than the follow, so only the last render is compared.
        drawn: h.renders.at(-1),
      });
      const options = {
        initial: projectionOf("running", 1),
        send: async () => ({ status: 200 as const, projection: server }),
      };
      // The same server reply, installed by the follow...
      const followed = harness(options);
      seed(followed);
      followed.sync();
      await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
      followed.stop();
      const byFollow = observe(followed);
      // ...and by an explicit read_projection intent.
      const read = harness(options);
      seed(read);
      await read.actions.runProductionIntent({ action: "read_projection" });
      read.stop();
      const byIntent = observe(read);
      expect(byFollow.state).toEqual({ status: "ready", projection: server });
      expect(byFollow.handle).toBe(handle);
      expect(byFollow.refreshed).toHaveLength(1);
      expect(byFollow.noted).toHaveLength(1);
      expect(byFollow.drawn).toBe("ready:running:3");
      expect(byFollow).toEqual(byIntent);
    },
  );
});

describe("a refused action is not an internal failure", () => {
  const refusal = () =>
    new ProductionClientError(PRODUCTION_CONFLICT_REFUSED, 409);

  it("keeps the last projection under a conflict notice, then reads the server once", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("running", 1),
      send: async (_id, action) => {
        if (action === "cancel_assembly") throw refusal();
        return { status: 200, projection: projectionOf("succeeded", 5, 6) };
      },
    });
    await h.actions.runProductionIntent({ action: "cancel_assembly" });
    // The notice, then the server's own state; the error state is never drawn.
    expect(h.statuses).toContain("conflict");
    expect(h.statuses).not.toContain("error");
    expect(h.statuses.at(-1)).toBe("ready");
    expect(shown(h.session)).toBe("ready:succeeded:5");
    const reads = h.send.mock.calls.filter(
      ([, action]) => action === "read_projection",
    );
    expect(reads).toHaveLength(1);
    // The owner renewal is eligible again: it reads once the interval has passed.
    await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS + 1000);
    expect(h.renewalReads()).toBeGreaterThanOrEqual(1);
    h.stop();
  });

  it("does not read again after a refused read (no loop)", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("running", 1),
      send: async () => {
        throw refusal();
      },
    });
    await h.actions.runProductionIntent({ action: "read_projection" });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(shown(h.session)).toBe("conflict:running:1");
    h.stop();
  });

  it("treats a 409 that carries a projection exactly as before: conflict with the server's projection, no extra read", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("running", 1),
      send: async () => ({
        status: 409,
        projection: projectionOf("running", 4, 7),
      }),
    });
    await h.actions.runProductionIntent({ action: "cancel_assembly" });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(shown(h.session)).toBe("conflict:running:4");
    h.stop();
  });

  it("still reports other failures as an error", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("running", 1),
      send: async () => {
        throw new ProductionClientError("internal_failure", 500);
      },
    });
    await h.actions.runProductionIntent({ action: "cancel_assembly" });
    expect(h.session.productionState.status).toBe("error");
    h.stop();
  });
});

describe("the owner renewal touches every workspace the page holds", () => {
  const holdingEditor = (status: "ready" | "error") =>
    ({
      status,
      projection: { workspaceHandle: editorHandle },
      ...(status === "error" ? { reason: "internal_failure" } : {}),
    }) as unknown as ShellRuntime["session"]["authoringState"];
  const gone = (status: number) =>
    Object.assign(new Error("workspace gone"), { status });
  const stillRunning = async (): Promise<ProductionClientResult> => ({
    status: 200,
    projection: projectionOf("succeeded", 5),
  });

  it.each([
    ["a refused action (conflict)", "conflict"],
    ["a failed action (error)", "error"],
  ] as const)(
    "keeps touching the Production workspace after %s",
    async (_name, status) => {
      vi.useFakeTimers();
      const held = projectionOf("succeeded", 5);
      const h = harness({ initial: held, send: stillRunning });
      h.session.productionState =
        status === "conflict"
          ? { status, projection: held }
          : {
              status,
              projection: held,
              reason: "internal_failure",
              recovery: "create",
            };
      h.sync();
      await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS + 1000);
      expect(h.renewalReads()).toBe(1);
      await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS);
      expect(h.renewalReads()).toBe(2);
      h.stop();
    },
  );

  it("touches the editor workspace while it is in error, as long as the handle is held", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("succeeded", 5),
      send: stillRunning,
    });
    h.session.authoringState = holdingEditor("error");
    h.sync();
    await vi.advanceTimersByTimeAsync(NLE_OWNER_RENEWAL_INTERVAL_MS + 1000);
    expect(h.authoringSend).toHaveBeenCalledTimes(1);
    expect(h.authoringSend.mock.calls[0]?.[1]).toBe("read_projection");
    h.stop();
  });

  it("does not touch a workspace the page no longer holds", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("succeeded", 5),
      send: stillRunning,
    });
    // What a 404 or 410 on a user action leaves: no projection.
    h.session.productionState = {
      status: "error",
      reason: "workspace_gone",
      recovery: "create",
    };
    h.sync();
    await vi.advanceTimersByTimeAsync(3 * NLE_OWNER_RENEWAL_INTERVAL_MS);
    expect(h.renewalReads()).toBe(0);
    h.session.productionState = {
      status: "gone",
      reason: "workspace_gone",
      recovery: "create",
    };
    h.sync();
    await vi.advanceTimersByTimeAsync(3 * NLE_OWNER_RENEWAL_INTERVAL_MS);
    expect(h.renewalReads()).toBe(0);
    h.stop();
  });

  it("stops touching a Production workspace the server answered 404 or 410", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("succeeded", 5),
      send: async () => {
        throw gone(410);
      },
    });
    h.sync();
    await vi.advanceTimersByTimeAsync(4 * NLE_OWNER_RENEWAL_INTERVAL_MS);
    expect(h.renewalReads()).toBe(1);
    h.stop();
  });

  it("stops touching the editor workspace the server answered 404, and keeps the Production one", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("succeeded", 5),
      send: stillRunning,
      authoringSend: async () => {
        throw gone(404);
      },
    });
    h.session.authoringState = holdingEditor("ready");
    h.sync();
    await vi.advanceTimersByTimeAsync(4 * NLE_OWNER_RENEWAL_INTERVAL_MS);
    expect(h.authoringSend).toHaveBeenCalledTimes(1);
    expect(h.renewalReads()).toBeGreaterThanOrEqual(3);
    h.stop();
  });

  it("does not touch a hidden tab or an unselected page, as before", async () => {
    vi.useFakeTimers();
    const h = harness({
      initial: projectionOf("succeeded", 5),
      send: stillRunning,
    });
    h.session.productionState = {
      status: "conflict",
      projection: projectionOf("succeeded", 5),
    };
    h.visibility.value = "hidden";
    h.sync();
    await vi.advanceTimersByTimeAsync(3 * NLE_OWNER_RENEWAL_INTERVAL_MS);
    expect(h.renewalReads()).toBe(0);
    h.visibility.value = "visible";
    h.page.selected = "context";
    h.sync();
    await vi.advanceTimersByTimeAsync(3 * NLE_OWNER_RENEWAL_INTERVAL_MS);
    expect(h.renewalReads()).toBe(0);
    h.stop();
  });
});
