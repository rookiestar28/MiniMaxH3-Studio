import { describe, expect, it, vi } from "vitest";

import type { ProductionWorkbenchProjection } from "../src/contracts/productionWorkbenchCodec";
import {
  ProductionClientError,
  ProductionDestinationError,
} from "../src/host/productionActions";
import { createProductionSession } from "../src/host/productionSession";
import { createLocaleStore } from "../src/i18n/localeStore";
import { createExtensionRegistration } from "../src/lifecycle/extensionRegistration";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { initialShellState } from "../src/state/shellState";

// The workspace the clip editor's sequence pane shows is the Production state of the session: the
// pane says "production workspace unavailable" until that state carries a projection. A graph load
// resets it (the configure hook), and the product reads it again for the tab the load shows.
//
// These tests drive the real extension hooks in the order the served ComfyUI frontend (1.60.3,
// `loadGraphData`) calls them: `beforeConfigureGraph`, the configure (`afterConfigureGraph` and one
// `loadedGraphNode` per node, while the tab being left is still the active workflow), the
// activation of the new tab (`afterLoadNewGraph`), then `afterLoadGraph`. A harness that makes the
// target tab active before the configure hooks reverses that order and cannot see the failure.

const handle = `pw_${"a".repeat(43)}`;
const workspaceId = "workspace_1";
const projection = {
  workspaceHandle: handle,
  workspaceId,
} as unknown as ProductionWorkbenchProjection;
const tabA = { tab: "A" };
const tabB = { tab: "B" };

type Destination =
  | { kind: "project"; workspaceHandle: string; workspaceId: string }
  | { kind: "new"; ordinal: number }
  | { kind: "unavailable"; workspaceHandle: string; ordinal: number };

const bound: Destination = {
  kind: "project",
  workspaceHandle: handle,
  workspaceId,
};

// The server's refusal of the accumulated read for a project made by Start from the Context page.
const refused = async (): Promise<never> => {
  throw new ProductionDestinationError("destination_changed", 409);
};

// The hooks the host calls during a graph load. The last two are optional on purpose: a frontend
// that does not call them is a host this product has to keep working on.
type LoadHooks = {
  beforeConfigureGraph(): void;
  afterConfigureGraph(): void;
  loadedGraphNode(): void;
  afterLoadGraph?: () => void;
  onGraphLoadError?: () => void;
};

function harness(options: {
  destination?: Destination;
  page?: string;
  read?: () => Promise<unknown>;
  send?: () => Promise<unknown>;
}) {
  // A successful projection read keeps its handle in the page's session storage, and a new session
  // reads it back as a pending start-up read. Every case starts with none, as a new page does.
  window.sessionStorage.clear();
  const state: { active: object } = { active: tabA };
  const session = createShellSession();
  session.productionState = { status: "ready", projection };
  const read = vi.fn(
    options.read ??
      (async () => ({
        workspaceHandle: handle,
        workspaceId,
        workspace: projection,
      })),
  );
  const send = vi.fn(
    options.send ?? (async () => ({ status: 200, projection })),
  );
  // The store's own rule: a handle marked unavailable reads as an unavailable destination for good.
  const unavailable = new Set<string>();
  const markUnavailable = vi.fn((value: string) => {
    unavailable.add(value);
  });
  const bindProject = vi.fn();
  const actions: Record<string, unknown> = {};
  const deps = {
    app: {},
    appModeController: { activeWorkflow: () => state.active },
    appModeLifecycle: { invalidate: vi.fn() },
    // The graph event the host's own hooks raise: it reaches the Production session at once.
    host: {
      refreshGraph: () => (actions.resumeProductionSession as () => void)(),
    },
    localeStore: createLocaleStore(),
    pageRegistry: {
      getSnapshot: () => ({ selected: options.page ?? "context" }),
    },
    productionActions: { readAccumulated: read, send },
    productionDestinations: {
      peek: (workflow: object) =>
        workflow !== tabA
          ? undefined
          : options.destination?.kind === "project" &&
              unavailable.has(options.destination.workspaceHandle)
            ? {
                kind: "unavailable",
                workspaceHandle: options.destination.workspaceHandle,
                ordinal: 1,
              }
            : options.destination,
      ownedByAnotherWorkflow: () => false,
      markUnavailable,
      bindProject,
    },
    productionProposalDispatcher: {
      refreshProjection: vi.fn(),
      resetAll: vi.fn(),
    },
  };
  const runtime = { session, deps, actions } as unknown as ShellRuntime;
  Object.assign(actions, {
    renderCurrent: vi.fn(),
    currentProjection: () => undefined,
    currentProjectionSuppression: () => undefined,
    interruptedShellState: () => initialShellState,
    managedSerialSequenceSnapshot: () => ({ live: false }),
    clearDeferredAppModeProjections: vi.fn(),
    clearDeferredAppModeTerminals: vi.fn(),
    clearDeferredManagedArtifacts: vi.fn(),
    clearActiveAppModeExecution: vi.fn(),
    closeProductionMediaPreview: vi.fn(),
    browserRequestSessionToken: "token",
    nleNoteProductionExchange: vi.fn(),
    nleSyncOwnerRenewal: vi.fn(),
  });
  const production = createProductionSession(runtime);
  Object.assign(actions, production, {
    nextProductionRequestId: (action: string) => `request-${action}`,
  });
  const hooks = createExtensionRegistration(runtime) as unknown as LoadHooks;

  // The first half of a load: the configure, while the tab being left is still active.
  function begin(): void {
    hooks.beforeConfigureGraph();
    hooks.afterConfigureGraph();
    hooks.loadedGraphNode();
  }
  // The host's `afterLoadNewGraph`: the loaded tab becomes the active workflow.
  function activate(workflow: object): void {
    state.active = workflow;
  }
  // The last half: `afterLoadGraph`, if the host calls it.
  function finish(): void {
    hooks.afterLoadGraph?.();
  }
  function load(workflow: object): void {
    begin();
    activate(workflow);
    finish();
  }
  return {
    session,
    read,
    send,
    markUnavailable,
    bindProject,
    actions: production,
    hooks,
    begin,
    activate,
    finish,
    load,
  };
}

const shows = (session: { productionState: object }) =>
  "projection" in session.productionState;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("returning to a workflow tab", () => {
  it("reads the project the tab is bound to, and the pane shows it", async () => {
    const h = harness({ destination: bound });
    h.load(tabB);
    expect(h.read).not.toHaveBeenCalled();
    expect(shows(h.session)).toBe(false);

    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    expect(h.session.productionState).toEqual({ status: "ready", projection });
    expect(h.read).toHaveBeenCalledExactlyOnceWith("request-read_projection", {
      workspaceHandle: handle,
      workspaceId,
    });
    expect(h.session.productionSessionHandle).toBe(handle);
  });

  it("reads once per load, however many graph events follow", async () => {
    const h = harness({ destination: bound });
    h.load(tabA);
    h.actions.resumeProductionSession();
    h.actions.resumeProductionSession();
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    h.actions.resumeProductionSession();
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("keeps the reset: the other tab does not show this tab's project", async () => {
    const h = harness({ destination: bound });
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    h.load(tabB);
    expect(h.session.productionState).toEqual({ status: "absent" });
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("does not install a reply that settles after the user left the tab", async () => {
    let reply: (value: unknown) => void = () => undefined;
    const h = harness({
      destination: bound,
      read: () => new Promise((resolve) => (reply = resolve)),
    });
    h.load(tabA);
    h.load(tabB);
    reply({ workspaceHandle: handle, workspaceId, workspace: projection });
    await settle();
    expect(h.session.productionState).toEqual({ status: "absent" });
  });

  it.each([
    ["no destination at all", undefined],
    ["a destination that is a new project", { kind: "new", ordinal: 1 }],
    [
      "a destination that has expired",
      { kind: "unavailable", workspaceHandle: handle, ordinal: 1 },
    ],
  ] as const)("reads nothing for a tab with %s", (_name, destination) => {
    const h = harness({ destination: destination as Destination | undefined });
    h.load(tabA);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.session.productionState).toEqual({ status: "absent" });
  });

  it("leaves the Production page's own ensure as it is, with no second read", async () => {
    // The load first, then the page's ensure.
    const first = harness({ destination: bound, page: "production" });
    first.load(tabA);
    first.actions.ensureProductionWorkspace();
    await vi.waitFor(() => expect(shows(first.session)).toBe(true));
    expect(first.read).toHaveBeenCalledTimes(1);

    // The page's ensure between the tab's activation and the host's last hook.
    const second = harness({ destination: bound, page: "production" });
    second.begin();
    second.activate(tabA);
    second.actions.ensureProductionWorkspace();
    second.finish();
    await vi.waitFor(() => expect(shows(second.session)).toBe(true));
    expect(second.read).toHaveBeenCalledTimes(1);
  });
});

describe("a project the accumulated read refuses", () => {
  it("opens through the projection read on the same handle, and is not marked unavailable", async () => {
    const h = harness({ destination: bound, read: refused });
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    expect(h.session.productionState).toEqual({ status: "ready", projection });
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("read_projection"),
      "read_projection",
      { workspaceHandle: handle },
      expect.anything(),
    );
    expect(h.bindProject).toHaveBeenCalledWith(tabA, projection);
    expect(h.markUnavailable).not.toHaveBeenCalled();
    expect(h.session.productionSessionHandle).toBe(handle);
  });

  it("can be read again on every later return", async () => {
    const h = harness({ destination: bound, read: refused });
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    h.load(tabB);
    expect(h.session.productionState).toEqual({ status: "absent" });
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.markUnavailable).not.toHaveBeenCalled();
  });

  it("starts no projection read for a refusal that settles after the user left the tab", async () => {
    let refuse: () => void = () => undefined;
    const h = harness({
      destination: bound,
      read: () =>
        new Promise((_resolve, reject) => {
          refuse = () =>
            reject(new ProductionDestinationError("destination_changed", 409));
        }),
    });
    h.load(tabA);
    h.load(tabB);
    refuse();
    await settle();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.markUnavailable).not.toHaveBeenCalled();
    expect(h.session.productionState).toEqual({ status: "absent" });
  });

  it("ends unavailable when the projection read cannot find the project either", async () => {
    const h = harness({
      destination: bound,
      read: refused,
      send: async () => {
        throw new ProductionClientError("workspace_unavailable", 404);
      },
    });
    h.load(tabA);
    await vi.waitFor(() =>
      expect(h.session.productionState).toEqual(
        expect.objectContaining({ status: "error", recovery: "create" }),
      ),
    );
    expect(h.markUnavailable).toHaveBeenCalledExactlyOnceWith(handle);
  });

  it("opens through the projection read on the Production page too, with no second read", async () => {
    const first = harness({
      destination: bound,
      page: "production",
      read: refused,
    });
    first.load(tabA);
    first.actions.ensureProductionWorkspace();
    await vi.waitFor(() => expect(shows(first.session)).toBe(true));
    expect(first.read).toHaveBeenCalledTimes(1);
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(first.markUnavailable).not.toHaveBeenCalled();

    const second = harness({
      destination: bound,
      page: "production",
      read: refused,
    });
    second.begin();
    second.activate(tabA);
    second.actions.ensureProductionWorkspace();
    second.finish();
    await vi.waitFor(() => expect(shows(second.session)).toBe(true));
    expect(second.read).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
  });
});

describe("a read that fails", () => {
  it.each([404, 410])(
    "marks the destination unavailable when the server no longer holds the project (%i)",
    async (status) => {
      const h = harness({
        destination: bound,
        read: async () => {
          throw new ProductionDestinationError(
            "destination_unavailable",
            status,
          );
        },
      });
      h.load(tabA);
      await vi.waitFor(() =>
        expect(h.session.productionState).toEqual({
          status: "gone",
          reason: "workspace_unavailable",
          recovery: "create",
        }),
      );
      expect(h.markUnavailable).toHaveBeenCalledExactlyOnceWith(handle);
      expect(h.send).not.toHaveBeenCalled();
    },
  );

  it("keeps the binding and offers the read again after a network failure", async () => {
    let fail = true;
    const h = harness({
      destination: bound,
      read: async () => {
        if (fail) throw new TypeError("Failed to fetch");
        return { workspaceHandle: handle, workspaceId, workspace: projection };
      },
    });
    h.load(tabA);
    await vi.waitFor(() =>
      expect(h.session.productionState).toEqual({
        status: "error",
        reason: "internal_failure",
        recovery: "read",
      }),
    );
    expect(h.markUnavailable).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();

    // The binding is intact, so the next return reads it.
    fail = false;
    h.load(tabB);
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    expect(h.read).toHaveBeenCalledTimes(2);
  });
});

// The host's own order, the failure the first two candidates could not see: the hooks of the
// configure see the tab being left as the active workflow, so a read made in them reads that
// tab's project. The project is read only when the host has shown the tab.
describe("the host's load order", () => {
  const kinds = [
    ["the older kind", refused],
    [
      "the new kind",
      async () => ({
        workspaceHandle: handle,
        workspaceId,
        workspace: projection,
      }),
    ],
  ] as const;

  it("makes no read while the tab being left is still the active workflow", () => {
    const h = harness({ destination: bound });
    h.begin();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.session.productionState).toEqual({ status: "absent" });
  });

  it.each(kinds)(
    "leaving a tab bound to a project of %s reads nothing and installs nothing on the other tab",
    async (_name, read) => {
      const h = harness({ destination: bound, read });
      h.load(tabB);
      await settle();
      expect(h.read).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.markUnavailable).not.toHaveBeenCalled();
      expect(h.session.productionState).toEqual({ status: "absent" });
    },
  );

  // Seen on the host (a refused read, then a projection read on the same handle, while the other
  // tab's load was in progress): the host loads asynchronously, so a read made during the configure
  // can settle, a 409 and the projection read behind it included, before the tab is activated. No
  // read is made then, so there is nothing to settle and nothing to install.
  it.each(kinds)(
    "leaving a tab bound to a project of %s leaves no read to settle between the configure and the activation",
    async (_name, read) => {
      const h = harness({ destination: bound, read });
      h.begin();
      await settle();
      expect(h.read).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.session.productionState).toEqual({ status: "absent" });
      h.activate(tabB);
      h.finish();
      await settle();
      expect(h.read).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.bindProject).not.toHaveBeenCalled();
      expect(h.markUnavailable).not.toHaveBeenCalled();
      expect(shows(h.session)).toBe(false);
      expect(h.session.productionState).toEqual({ status: "absent" });
    },
  );

  it.each(kinds)(
    "returning to a tab bound to a project of %s makes one read and the pane shows the project",
    async (name, read) => {
      const h = harness({ destination: bound, read });
      h.load(tabB);
      h.load(tabA);
      await vi.waitFor(() => expect(shows(h.session)).toBe(true));
      expect(h.session.productionState).toEqual({
        status: "ready",
        projection,
      });
      expect(h.read).toHaveBeenCalledExactlyOnceWith(
        "request-read_projection",
        { workspaceHandle: handle, workspaceId },
      );
      // After a refusal, one projection read on the same handle; none otherwise.
      expect(h.send).toHaveBeenCalledTimes(name === "the older kind" ? 1 : 0);
      expect(h.markUnavailable).not.toHaveBeenCalled();
    },
  );

  it("drops a reply for a tab that is no longer the one shown", async () => {
    let reply: (value: unknown) => void = () => undefined;
    const h = harness({
      destination: bound,
      read: () => new Promise((resolve) => (reply = resolve)),
    });
    h.load(tabA);
    expect(h.session.productionState).toEqual({ status: "loading" });
    // A tab switch the session saw no configure for: the state still says loading.
    h.activate(tabB);
    reply({ workspaceHandle: handle, workspaceId, workspace: projection });
    await settle();
    expect(shows(h.session)).toBe(false);
    expect(h.session.productionState).toEqual({ status: "absent" });
  });

  it("holds the read back from a configure until the host's load has ended, and a failed load releases it", () => {
    const h = harness({ destination: bound });
    h.begin();
    expect(h.session.productionAwaitsLoad).toBe(true);
    h.hooks.onGraphLoadError?.();
    expect(h.session.productionAwaitsLoad).toBe(false);
    // Released, the next graph event reads the active tab's project again.
    h.actions.resumeProductionSession();
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("makes no stale read on a host that never calls afterLoadGraph", async () => {
    const h = harness({ destination: bound });
    h.begin();
    h.activate(tabB);
    h.begin();
    h.activate(tabA);
    await settle();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.session.productionState).toEqual({ status: "absent" });
  });

  it("leaves a shown project alone when afterLoadGraph follows a load that did not reset it", () => {
    const h = harness({ destination: bound });
    h.finish();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.session.productionState).toEqual({ status: "ready", projection });
  });
});
