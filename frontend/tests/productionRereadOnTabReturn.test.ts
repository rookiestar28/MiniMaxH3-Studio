import { render } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import type { ProductionWorkbenchProjection } from "../src/contracts/productionWorkbenchCodec";
import {
  ProductionClientError,
  ProductionDestinationError,
} from "../src/host/productionActions";
import { createProductionSession } from "../src/host/productionSession";
import { initialSidebarStagesDraft } from "../src/components/SidebarStages";
import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import type { SidebarWorkspaceProjection } from "../src/contracts/sidebarWorkspaceCodec";
import { createLocaleStore } from "../src/i18n/localeStore";
import { createExtensionRegistration } from "../src/lifecycle/extensionRegistration";
import { createNleWorkspaceSession } from "../src/lifecycle/nleWorkspaceSession";
import { createProjectPersistenceSession } from "../src/lifecycle/projectPersistenceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { initialShellState, type ShellState } from "../src/state/shellState";
import {
  initialWorkspaceState,
  type SidebarWorkspaceState,
} from "../src/state/sidebarWorkspace";
import {
  CONTEXT_HANDLE,
  fp,
  plan,
  planningProjection,
  productionProjection,
  proposedProjection,
  readyReadiness,
} from "./support/nleSequenceFixture";
import { bindingFixture, spyActions } from "./support/nleWorkspaceBinding";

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
  beforeLoadGraph?: () => void;
  beforeConfigureGraph(...hookArguments: unknown[]): void;
  afterConfigureGraph(): void;
  loadedGraphNode(): void;
  afterLoadGraph?: () => void;
  onGraphLoadError?: () => void;
};

function harness(options: {
  destination?: Destination;
  other?: Destination;
  page?: string;
  read?: (...args: unknown[]) => Promise<unknown>;
  send?: () => Promise<unknown>;
}) {
  // A successful projection read keeps its handle in the page's session storage, and a new session
  // reads it back as a pending start-up read. Every case starts with none, as a new page does.
  window.sessionStorage.clear();
  const state: { active: object } = { active: tabA };
  const session = createShellSession();
  session.productionState = { status: "ready", projection };
  const read = vi.fn<(...args: unknown[]) => Promise<unknown>>(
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
        workflow === tabB
          ? options.other
          : workflow !== tabA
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
    nleKeepLeftTab: vi.fn(),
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
  // A frontend from 1.62 announces a load first.
  function announce(): void {
    hooks.beforeLoadGraph?.();
  }
  // Its switch between two loaded tabs: no configure at all.
  function switchTab(workflow: object): void {
    announce();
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
    announce,
    switchTab,
    record: actions,
    deps,
    runtime,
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

// Frontend 1.62.3 keeps one graph per loaded tab, and its switch configures nothing
// (`workflowService.ts`, `switchToWorkflowGraph`): `beforeLoadGraph`, the activation of the
// shown tab, then `afterLoadGraph`. The sidebar used to keep the tab left: its Context, its project
// and its plan stayed usable on the tab now shown.
describe("a switch between loaded tabs that configures nothing", () => {
  const handleB = `pw_${"b".repeat(43)}`;
  const boundB: Destination = {
    kind: "project",
    workspaceHandle: handleB,
    workspaceId: "workspace_2",
  };
  const readTarget = async (...args: unknown[]) => {
    const target = args[1] as { workspaceHandle: string; workspaceId: string };
    return { ...target, workspace: { ...target } };
  };
  const contextOfA = {
    status: "ready",
    projection: { workspace_id: "context_of_A" },
  } as unknown as SidebarWorkspaceState;
  const working = {
    status: "working",
    phase: "generating",
    transactionId: 1,
  } as unknown as ShellState;
  const shownResult = { status: "projected" } as unknown as ShellState;
  type Session = ShellRuntime["session"];

  // Tab A is loaded, its project is read, and a Context has run there.
  async function onA() {
    const h = harness({
      destination: bound,
      other: boundB,
      read: readTarget,
    });
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    h.session.workspaceState = contextOfA;
    return h;
  }

  it("drops the other tab's Context and reads the shown tab's project", async () => {
    const h = await onA();
    h.session.acceptedGenerationSequence = {} as NonNullable<
      Session["acceptedGenerationSequence"]
    >;
    h.session.acceptedManagedIdentity = {} as NonNullable<
      Session["acceptedManagedIdentity"]
    >;
    h.switchTab(tabB);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
    expect(h.session.acceptedGenerationSequence).toBeUndefined();
    expect(h.session.acceptedManagedIdentity).toBeUndefined();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.read).toHaveBeenLastCalledWith("request-read_projection", {
      workspaceHandle: handleB,
      workspaceId: "workspace_2",
    });
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    expect(h.session.productionSessionHandle).toBe(handleB);
  });

  it("reads the first tab's project again on the way back", async () => {
    const h = await onA();
    h.switchTab(tabB);
    h.switchTab(tabA);
    expect(h.read).toHaveBeenCalledTimes(3);
    expect(h.read).toHaveBeenLastCalledWith("request-read_projection", {
      workspaceHandle: handle,
      workspaceId,
    });
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
  });

  it("keeps a working App Mode run and clears only what the tab shows", async () => {
    const h = await onA();
    h.record.interruptedShellState = () => working;
    h.session.state = working;
    const pending = { run: 1 } as unknown as NonNullable<
      Session["pendingAppMode"]
    >;
    h.session.pendingAppMode = pending;
    h.deps.appModeLifecycle.invalidate.mockClear();
    h.switchTab(tabB);
    expect(h.deps.appModeLifecycle.invalidate).not.toHaveBeenCalled();
    expect(h.session.pendingAppMode).toBe(pending);
    expect(h.session.state).toBe(working);
    expect(h.session.ignoreProjectionUntilGraphRefresh).toBe(false);
    expect(h.session.cancelledProjectionSuppression).toBeUndefined();
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
  });

  it("keeps a live film's run and its accepted identity", async () => {
    const h = await onA();
    h.record.managedSerialSequenceSnapshot = () => ({ live: true });
    const identity = {} as NonNullable<Session["acceptedManagedIdentity"]>;
    h.session.acceptedManagedIdentity = identity;
    h.deps.appModeLifecycle.invalidate.mockClear();
    h.switchTab(tabB);
    expect(h.deps.appModeLifecycle.invalidate).not.toHaveBeenCalled();
    expect(h.session.acceptedManagedIdentity).toBe(identity);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
  });

  it("resets once for a load that did configure", async () => {
    const h = await onA();
    h.deps.productionProposalDispatcher.resetAll.mockClear();
    h.announce();
    h.load(tabB);
    expect(h.deps.productionProposalDispatcher.resetAll).toHaveBeenCalledTimes(
      1,
    );
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("leaves the view alone on our own write and on the same tab", async () => {
    const h = await onA();
    h.deps.productionProposalDispatcher.resetAll.mockClear();
    // Our own write can open a new tab (an occupied canvas), and still is not a switch.
    h.session.ownedGraphConfigureDepth = 1;
    h.announce();
    h.load(tabB);
    h.session.ownedGraphConfigureDepth = 0;
    h.switchTab(tabB);
    expect(h.deps.productionProposalDispatcher.resetAll).not.toHaveBeenCalled();
    expect(h.session.workspaceState).toBe(contextOfA);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("does not take the first load it sees for a switch", () => {
    const h = harness({ destination: bound });
    h.switchTab(tabA);
    expect(h.deps.productionProposalDispatcher.resetAll).not.toHaveBeenCalled();
    expect(h.session.productionState).toEqual({ status: "ready", projection });
  });

  it("still resets on a switch that follows a configure of a background graph", async () => {
    const h = await onA();
    // A background tab's graph is configured while nothing runs; no `afterLoadGraph` follows.
    h.begin();
    h.session.workspaceState = contextOfA;
    h.switchTab(tabB);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
    expect(h.read).toHaveBeenLastCalledWith("request-read_projection", {
      workspaceHandle: handleB,
      workspaceId: "workspace_2",
    });
  });

  it("keeps a running result's graph marks, and clears an ended run's", async () => {
    const h = await onA();
    const mark = {} as NonNullable<Session["executedGraphRefresh"]>;
    h.session.graphChangedDuringRun = true;
    h.session.executedGraphRefresh = mark;
    h.record.interruptedShellState = () => working;
    h.session.state = working;
    h.switchTab(tabB);
    expect(h.session.graphChangedDuringRun).toBe(true);
    expect(h.session.executedGraphRefresh).toBe(mark);

    h.record.interruptedShellState = () => initialShellState;
    h.switchTab(tabA);
    expect(h.session.graphChangedDuringRun).toBe(false);
    expect(h.session.executedGraphRefresh).toBeUndefined();
  });

  it("does not leave a film's working segment on the tab now shown", async () => {
    const h = await onA();
    h.record.managedSerialSequenceSnapshot = () => ({ live: true });
    h.record.interruptedShellState = () => working;
    h.session.state = working;
    h.switchTab(tabB);
    expect(h.session.state).toEqual(initialShellState);
  });

  it("asks for the shown tab's graph once on a switch, and not for another load's end", async () => {
    const h = await onA();
    const report = vi.spyOn(h.deps.host, "refreshGraph");
    h.switchTab(tabB);
    expect(report).toHaveBeenCalledTimes(1);
    // The report reaches the Production session too, and the project is still read once.
    expect(h.read).toHaveBeenCalledTimes(2);

    // A load that configured reports its graph from its configure hooks, not at its end.
    h.announce();
    h.begin();
    h.activate(tabA);
    report.mockClear();
    h.finish();
    expect(report).not.toHaveBeenCalled();

    // A load that leaves the same tab shown, with no configure, asks for nothing either.
    h.switchTab(tabA);
    expect(report).not.toHaveBeenCalled();
  });

  it("takes an unreadable host for no switch, and keeps the tab it knew", async () => {
    const h = await onA();
    const controller = h.deps.appModeController;
    const readable = controller.activeWorkflow;
    controller.activeWorkflow = () => {
      throw new Error("unreadable");
    };
    h.switchTab(tabB);
    expect(h.session.workspaceState).toBe(contextOfA);
    controller.activeWorkflow = readable;
    h.switchTab(tabB);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
  });

  it.each([
    ["a result is shown", shownResult, 1],
    ["a run works", working, 0],
  ] as const)(
    "resets the view when a load of another file configures nothing of this run while %s",
    async (_name, state, invalidations) => {
      const h = await onA();
      const ownGraph = {};
      h.session.runRootGraph = ownGraph;
      h.record.interruptedShellState = () => state;
      h.session.state = state;
      h.deps.appModeLifecycle.invalidate.mockClear();
      h.announce();
      h.hooks.beforeConfigureGraph(undefined, undefined, undefined, {
        graph: {},
      });
      h.activate(tabB);
      h.finish();
      expect(h.session.workspaceState).toEqual(initialWorkspaceState);
      expect(h.deps.appModeLifecycle.invalidate).toHaveBeenCalledTimes(
        invalidations,
      );
      expect(h.session.state).toEqual(
        invalidations === 0 ? state : initialShellState,
      );
    },
  );
});

describe("an edit that was not applied stays with its tab", () => {
  const contextProjection = {
    workspace_id: "context_of_A",
    report_revision: 1,
    report_fingerprint: "report",
    prompt_fingerprint: "prompt",
    prompt_text: "as reviewed",
  } as unknown as SidebarWorkspaceProjection;
  const contextOfA = {
    status: "ready",
    projection: contextProjection,
  } as SidebarWorkspaceState;
  const shownOfA = {
    status: "projected",
    projection: {
      correlation: { execution_node_id: "1" },
      prompt_text: "as reviewed",
    },
    transactionId: 1,
    graphFingerprint: "whole",
  } as unknown as ShellState;
  const rescan = {
    status: "ready",
    nodeCount: 1,
    existingGraphCompatible: true,
    anchors: [{ executionId: "1" }],
  };
  type View = { onGraph(inspection: unknown, source?: string): void };

  // Tab A has run a Context and the user has edited the reviewed prompt without applying it.
  // The view is registered as `setup` does it, so the host's own graph reports reach it.
  async function editedOnA() {
    const h = harness({ destination: bound });
    let view: View | undefined;
    Object.assign(h.deps, {
      entrySetup: {
        setup(install: () => void) {
          install();
          return true;
        },
      },
      host: {
        ...h.deps.host,
        register: (next: View) => {
          view = next;
        },
      },
    });
    Object.assign(h.deps.appModeLifecycle, {
      synchronizeRunSequence: vi.fn(),
    });
    Object.assign(h.deps.pageRegistry, { subscribe: () => vi.fn() });
    const graph: { structure: string | undefined } = { structure: "s1" };
    Object.assign(h.record, {
      currentGraphProjectionIdentity: () =>
        graph.structure === undefined
          ? undefined
          : {
              graphFingerprint: "whole",
              structureFingerprint: graph.structure,
            },
      releaseProjectionQuarantineIfGraphChanged: vi.fn(),
      detachManagedSerialSequence: vi.fn(),
      releaseProviderSession: vi.fn(),
      projectRecoveryLeave: vi.fn(),
      ensureProviderProjection: vi.fn(),
      ensureBuildProvenance: vi.fn(),
      ensureProductionWorkspace: vi.fn(),
    });
    (h.hooks as unknown as { setup(): void }).setup();
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    h.session.state = shownOfA;
    h.session.workspaceState = contextOfA;
    h.session.workspaceDraft = {
      ...initialSidebarStagesDraft(contextProjection),
      promptText: "edited by hand",
    };
    const report = () => view!.onGraph(rescan, "graph");
    return { ...h, graph, report };
  }

  it("comes back with its Context, and the host's rescan leaves it", async () => {
    const h = await editedOnA();
    h.switchTab(tabB);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
    h.switchTab(tabA);
    expect(h.session.workspaceState).toBe(contextOfA);
    expect(h.session.workspaceDraft?.promptText).toBe("edited by hand");
    h.report();
    expect(h.session.state).toBe(shownOfA);
  });

  it("comes back usable when a workspace action was in flight at the switch", async () => {
    const h = await editedOnA();
    h.session.workspaceState = {
      status: "loading",
      projection: contextProjection,
      action: "stage_prompt",
    };
    h.switchTab(tabB);
    h.switchTab(tabA);
    // The switch aborted the action, so nothing is left that would end a kept "loading".
    expect(h.session.workspaceState).toEqual(contextOfA);
    expect(h.session.workspaceDraft?.promptText).toBe("edited by hand");
    h.report();
    expect(h.session.state).toBe(shownOfA);
  });

  it("is shown as a changed graph when the graph differs, with the text kept", async () => {
    const h = await editedOnA();
    h.switchTab(tabB);
    h.graph.structure = "s2";
    h.switchTab(tabA);
    h.report();
    expect(h.session.state.status).toBe("interactive");
    expect(h.session.workspaceState).toBe(contextOfA);
    expect(h.session.workspaceDraft?.promptText).toBe("edited by hand");
  });

  it("is held only until the graph first differs", async () => {
    const h = await editedOnA();
    h.switchTab(tabB);
    h.switchTab(tabA);
    h.report();
    expect(h.session.state).toBe(shownOfA);
    // The user changes a widget on the tab, and then changes it back.
    h.graph.structure = "s2";
    h.report();
    expect(h.session.state.status).toBe("interactive");
    h.graph.structure = "s1";
    h.report();
    expect(h.session.state).not.toBe(shownOfA);
  });

  it.each([
    ["on leaving", undefined, "s1"],
    ["on the way back", "s1", undefined],
    ["both times", undefined, undefined],
  ] as const)(
    "counts a graph it cannot read %s as changed",
    async (_name, leaving, returning) => {
      const h = await editedOnA();
      h.graph.structure = leaving === undefined ? "" : leaving;
      h.switchTab(tabB);
      h.graph.structure = returning === undefined ? "" : returning;
      h.switchTab(tabA);
      h.report();
      expect(h.session.state.status).toBe("interactive");
    },
  );

  it("is not kept while an App Mode run works", async () => {
    const h = await editedOnA();
    h.record.interruptedShellState = () => ({ status: "working" });
    h.switchTab(tabB);
    h.record.interruptedShellState = () => initialShellState;
    h.switchTab(tabA);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
  });

  it("asks before leaving the page while only the hidden tab holds it", async () => {
    const h = await editedOnA();
    const workflow = { openWorkflows: [tabA, tabB] };
    Object.assign(h.deps.app, { extensionManager: { workflow } });
    const persistence = createProjectPersistenceSession(h.runtime);
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    h.switchTab(tabB);
    persistence.projectRecoveryObserve();
    expect(leave()).toBe(true);
    // The hidden tab is closed: nothing fires for it, so the question is judged when it is asked.
    workflow.openWorkflows = [tabB];
    expect(leave()).toBe(false);
    persistence.projectRecoveryObserve();
  });

  it("leaves the frontends that configure on every switch as they were", async () => {
    const h = await editedOnA();
    h.load(tabB);
    h.load(tabA);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
    // A load that configures after being announced takes nothing with it either.
    h.session.workspaceState = contextOfA;
    h.announce();
    h.load(tabB);
    h.announce();
    h.load(tabA);
    expect(h.session.workspaceState).toEqual(initialWorkspaceState);
  });

  it("leaves the editor and its renewal alone", async () => {
    const h = await editedOnA();
    const editor = {
      status: "ready",
      projection: { workspaceHandle: "aw_1" },
    } as unknown as ShellRuntime["session"]["authoringState"];
    h.session.authoringState = editor;
    h.record.nleStopOwnerRenewal = vi.fn();
    h.switchTab(tabB);
    h.switchTab(tabA);
    expect(h.session.authoringState).toBe(editor);
    expect(h.record.nleStopOwnerRenewal).not.toHaveBeenCalled();
  });
});

// The longer-video plan is held by the session, not by the tab: a switch resets the view and
// leaves `session.nleWorkspace`. What keeps tab A's plan from being started on tab B is the reset
// of the Production state and the Start gate that reads it.
describe("a longer-video plan stays with the tab that made it", () => {
  const handleB = `pw_${"b".repeat(43)}`;
  const inA = productionProjection();
  const inB = productionProjection(fp("d"), {
    workspace_handle: handleB,
    workspace_id: "workspace_of_B",
    generation_sequence: null,
  });

  // Tab A holds a plan that is imported, qualified and ready to start.
  async function plannedOnA(other?: Destination) {
    const h = harness({
      destination: {
        kind: "project",
        workspaceHandle: handle,
        workspaceId: inA.workspaceId,
      },
      other,
      read: async (...args: unknown[]) => {
        const target = args[1] as {
          workspaceHandle: string;
          workspaceId: string;
        };
        return {
          ...target,
          workspace: target.workspaceHandle === handleB ? inB : inA,
        };
      },
    });
    const planningSend = vi.fn(async () => planningProjection());
    planningSend
      .mockResolvedValueOnce(planningProjection())
      .mockResolvedValueOnce(
        planningProjection({ admission_id: "admission_owned" }),
      )
      .mockResolvedValueOnce(proposedProjection())
      .mockResolvedValueOnce(
        plan({
          start_hold_codes: ["managed_execution_qualification_pending"],
          startable: false,
        }) as unknown as ReturnType<typeof planningProjection>,
      );
    const readinessSend = vi.fn(async () => readyReadiness());
    const fetchApi = vi.fn();
    const startRun = vi.fn(async () => undefined);
    Object.assign(h.deps, {
      api: { fetchApi },
      productionPlanningClient: { send: planningSend },
      managedQualificationClient: { send: readinessSend },
      managedSequenceReattachStore: { read: () => undefined },
      managedSequenceClient: { read: vi.fn() },
      authoringOutputCapabilityClient: { read: vi.fn() },
    });
    Object.assign(h.deps.app, { graph: null });
    Object.assign(h.deps.appModeController, {
      fastGenerationFamily: vi.fn(async () => ({
        turbo: "present",
        hasSwitch: true,
      })),
      generationCanvas: vi.fn(async () => ({ status: "ready", values: {} })),
    });
    Object.assign(h.record, {
      selectPage: vi.fn(),
      mediaRuntimeLeaveContext: vi.fn(),
      runProductionIntent: vi.fn(async () => undefined),
      startNewProductionProject: vi.fn(),
      startManagedSerialSequence: startRun,
    });
    const nle = createNleWorkspaceSession(h.runtime);
    h.load(tabA);
    await vi.waitFor(() => expect(shows(h.session)).toBe(true));
    h.session.workspaceState = {
      status: "ready",
      projection: {
        workspace_id: CONTEXT_HANDLE,
        report_revision: 0,
        report_fingerprint: fp("a"),
        task_mode: "t2va",
      },
    } as unknown as SidebarWorkspaceState;
    await nle.nlePrepareContext();
    await nle.nleAdmitStoryboard("canonical_optimized_prompt");
    await nle.nlePropose();
    await nle.nleApproveAndImportPlan();
    await nle.nleRequestReadiness();
    return { ...h, nle, readinessSend, fetchApi, startRun };
  }

  // The sequence pane as the page draws it now, with the session's own gate and Start.
  function pane(h: Awaited<ReturnType<typeof plannedOnA>>) {
    const rendered = render(
      createElement(NleSequencePanel, {
        binding: bindingFixture({
          state: h.session.nleWorkspace,
          production: h.session.productionState,
          actions: {
            ...spyActions(),
            planAlreadyGenerated: h.nle.nlePlanAlreadyGenerated,
            sequenceStartable: h.nle.nleSequenceStartable,
            startSequence: h.nle.nleStartSequence,
          },
        }),
      }),
    );
    const found = {
      startDisabled: rendered.container.querySelector<HTMLButtonElement>(
        '[data-h3-nle-control="sequence.start"]',
      )?.disabled,
      noProject:
        rendered.container.querySelector(
          '[data-h3-nle-status="sequence-production"]',
        ) !== null,
    };
    rendered.unmount();
    return found;
  }

  it.each([
    [
      "with a project of its own",
      {
        kind: "project",
        workspaceHandle: handleB,
        workspaceId: "workspace_of_B",
      } as Destination,
    ],
    ["without a project", undefined],
  ])("starts nothing from it on a tab %s", async (_name, other) => {
    const h = await plannedOnA(other);
    // The control: on tab A the plan can start.
    expect(pane(h)).toEqual({ startDisabled: false, noProject: false });

    h.switchTab(tabB);
    if (other !== undefined)
      await vi.waitFor(() =>
        expect(h.session.productionState).toMatchObject({
          status: "ready",
          projection: { workspaceHandle: handleB },
        }),
      );
    // A's plan and its readiness are still held; only the gate keeps them from tab B.
    expect(h.session.nleWorkspace.planning.plan).not.toBeNull();
    expect(h.session.nleWorkspace.readiness.status).toBe("ready");
    expect(pane(h)).toEqual({
      startDisabled: true,
      noProject: other === undefined,
    });

    const pressed = h.nle.nleStartSequence();
    // The flag is absent until a question is asked: the pane asks only on `true`.
    expect(h.session.nleWorkspace.sequence.replaceQuestion).not.toBe(true);
    await pressed;
    expect(h.readinessSend).toHaveBeenCalledTimes(1);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.fetchApi).not.toHaveBeenCalled();
  });
});
