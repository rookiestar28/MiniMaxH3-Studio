import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProductionWorkbenchProjection } from "../src/contracts/productionWorkbenchCodec";
import { createProductionSession } from "../src/host/productionSession";
import { createLocaleStore } from "../src/i18n/localeStore";
import { createExtensionRegistration } from "../src/lifecycle/extensionRegistration";
import { createNleWorkspaceOwnerRenewal } from "../src/lifecycle/nleWorkspaceOwnerRenewal";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { initialShellState } from "../src/state/shellState";

// The server releases a project and an editor 900 seconds after their last touch. A switch between
// two loaded tabs configures nothing on current frontends and resets the sidebar, so what the tab
// left holds has to be touched although it is no longer shown. These tests drive the real hooks,
// Production session and owner renewal, and fake only the clients and the clock.

const BEAT = 120_000;
const SERVER_LIFETIME = 900_000;

type Tab = Readonly<{ name: string }>;
const tabA: Tab = { name: "A" };
const tabB: Tab = { name: "B" };
const tabC: Tab = { name: "C" };

function project(letter: string): ProductionWorkbenchProjection {
  return {
    workspaceHandle: `pw_${letter.repeat(43)}`,
    workspaceId: `workspace_${letter}`,
    assembly: { state: "idle" },
  } as unknown as ProductionWorkbenchProjection;
}

const projectA = project("a");
const projectB = project("b");

type Hooks = {
  beforeLoadGraph(): void;
  beforeConfigureGraph(): void;
  afterConfigureGraph(): void;
  afterLoadGraph(): void;
};

type Touch = Readonly<{ handle: string; at: number }>;

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  delete (document as unknown as { visibilityState?: unknown }).visibilityState;
});

// Tab A is shown, with its project read and an editor in the slot, on the Production page.
function harness() {
  const bound = new Map<Tab, ProductionWorkbenchProjection>([[tabA, projectA]]);
  const open: Tab[] = [tabA];
  const state: { active: Tab; page: string } = {
    active: tabA,
    page: "production",
  };
  const projectTouches: Touch[] = [];
  const editorTouches: Touch[] = [];
  const goneProjects = new Set<string>();
  const unanswered = new Set<string>();
  const session = createShellSession();
  const actions: Record<string, unknown> = {};
  const deps = {
    app: { extensionManager: { workflow: { openWorkflows: open } } },
    appModeController: { activeWorkflow: () => state.active },
    appModeLifecycle: { invalidate: vi.fn() },
    host: {
      refreshGraph: () => (actions.resumeProductionSession as () => void)(),
    },
    localeStore: createLocaleStore(),
    pageRegistry: { getSnapshot: () => ({ selected: state.page }) },
    productionActions: {
      send: vi.fn(
        async (
          _id: string,
          _action: string,
          input: { projection: ProductionWorkbenchProjection },
        ) => {
          const { workspaceHandle } = input.projection;
          projectTouches.push({ handle: workspaceHandle, at: Date.now() });
          if (goneProjects.has(workspaceHandle))
            throw Object.assign(new Error("gone"), { status: 410 });
          return { status: 200, projection: input.projection };
        },
      ),
      readAccumulated: vi.fn(
        async (_id: string, input: { workspaceHandle: string }) => {
          if (unanswered.has(input.workspaceHandle))
            return new Promise<never>(() => undefined);
          const found = [...bound.values()].find(
            (row) => row.workspaceHandle === input.workspaceHandle,
          )!;
          return {
            workspaceHandle: found.workspaceHandle,
            workspaceId: found.workspaceId,
            workspace: found,
          };
        },
      ),
    },
    authoringActions: {
      send: vi.fn(
        async (
          _id: string,
          _action: string,
          payload: { workspace_handle: string },
        ) => {
          editorTouches.push({
            handle: payload.workspace_handle,
            at: Date.now(),
          });
          return { status: 200 };
        },
      ),
    },
    productionDestinations: {
      peek: (workflow: Tab) => {
        const row = bound.get(workflow);
        return row === undefined
          ? undefined
          : {
              kind: "project",
              workspaceHandle: row.workspaceHandle,
              workspaceId: row.workspaceId,
            };
      },
      ownedByAnotherWorkflow: (handle: string, workflow: Tab) =>
        [...bound].some(
          ([other, row]) =>
            other !== workflow && row.workspaceHandle === handle,
        ),
      markUnavailable: vi.fn(),
      bindProject: vi.fn(),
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
    followProductionProjection: vi.fn(),
    nextAuthoringRequestId: () => "authoring-request",
  });
  Object.assign(actions, createProductionSession(runtime), {
    nextProductionRequestId: (action: string) => `request-${action}`,
  });
  Object.assign(actions, createNleWorkspaceOwnerRenewal(runtime));
  const hooks = createExtensionRegistration(runtime) as unknown as Hooks;
  const sync = actions.nleSyncOwnerRenewal as (reconcile?: boolean) => void;
  const stop = actions.nleStopOwnerRenewal as () => void;

  function holdEditor(handle: string): void {
    session.authoringState = {
      status: "ready",
      projection: { workspaceHandle: handle },
    } as unknown as ShellRuntime["session"]["authoringState"];
  }

  session.productionState = { status: "ready", projection: projectA };
  session.shownWorkflow = tabA;
  session.container = document.createElement("div");
  holdEditor("aw_a");
  sync();

  // A switch between two loaded tabs: no configure at all.
  async function show(tab: Tab): Promise<void> {
    if (!open.includes(tab)) open.push(tab);
    hooks.beforeLoadGraph();
    state.active = tab;
    hooks.afterLoadGraph();
    await vi.advanceTimersByTimeAsync(0);
  }

  // A load that configures, as on older frontends.
  async function load(tab: Tab): Promise<void> {
    if (!open.includes(tab)) open.push(tab);
    hooks.beforeConfigureGraph();
    hooks.afterConfigureGraph();
    state.active = tab;
    hooks.afterLoadGraph();
    await vi.advanceTimersByTimeAsync(0);
  }

  const touches = (rows: Touch[], handle: string) =>
    rows.filter((row) => row.handle === handle).map((row) => row.at);

  return {
    session,
    state,
    bound,
    goneProjects,
    unanswered,
    show,
    load,
    holdEditor,
    sync,
    stop,
    close(tab: Tab): void {
      open.splice(open.indexOf(tab), 1);
    },
    clear(): void {
      projectTouches.length = 0;
      editorTouches.length = 0;
    },
    projectReads: (row: ProductionWorkbenchProjection) =>
      touches(projectTouches, row.workspaceHandle),
    editorReads: (handle: string) => touches(editorTouches, handle),
    touchedProjects: () => new Set(projectTouches.map((row) => row.handle)),
    touchedEditors: () => new Set(editorTouches.map((row) => row.handle)),
  };
}

// The longest time a handle went without a touch between `from` and now.
function longestGap(times: readonly number[], from: number): number {
  const points = [from, ...times.filter((at) => at >= from), Date.now()];
  return Math.max(...points.slice(1).map((at, index) => at - points[index]!));
}

describe("the renewal of what a tab switch leaves behind", () => {
  it("keeps the project and the editor of a tab left for a tab without a project", async () => {
    const h = harness();
    await h.show(tabB);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(longestGap(h.projectReads(projectA), from)).toBeLessThanOrEqual(
      BEAT,
    );
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
    expect(h.touchedProjects()).toEqual(new Set([projectA.workspaceHandle]));
  });

  it("keeps it beside the project of the tab now shown", async () => {
    const h = harness();
    h.bound.set(tabB, projectB);
    await h.show(tabB);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(longestGap(h.projectReads(projectA), from)).toBeLessThanOrEqual(
      BEAT,
    );
    expect(longestGap(h.projectReads(projectB), from)).toBeLessThanOrEqual(
      BEAT,
    );
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
    expect(h.touchedEditors()).toEqual(new Set(["aw_a"]));
  });

  it("keeps the editor when the project of the tab now shown is gone", async () => {
    const h = harness();
    h.bound.set(tabB, projectB);
    h.goneProjects.add(projectB.workspaceHandle);
    await h.show(tabB);
    await vi.advanceTimersByTimeAsync(BEAT);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
  });

  it("reads the tab's project once a beat again after the switch back", async () => {
    const h = harness();
    await h.show(tabB);
    await h.show(tabA);
    h.clear();
    await vi.advanceTimersByTimeAsync(10 * BEAT);
    for (const count of [
      h.projectReads(projectA).length,
      h.editorReads("aw_a").length,
    ]) {
      expect(count).toBeGreaterThanOrEqual(9);
      expect(count).toBeLessThanOrEqual(11);
    }
  });

  it("keeps the first editor when another tab's editor has taken the slot", async () => {
    const h = harness();
    h.bound.set(tabB, projectB);
    await h.show(tabB);
    h.holdEditor("aw_b");
    h.sync();
    await h.show(tabA);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
  });

  it("keeps the project when the tab is left again before its read lands", async () => {
    const h = harness();
    await h.show(tabB);
    h.unanswered.add(projectA.workspaceHandle);
    await h.show(tabA);
    await h.show(tabC);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(longestGap(h.projectReads(projectA), from)).toBeLessThanOrEqual(
      BEAT,
    );
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
  });

  it("drops a closed tab's project, and its editor once the slot holds another", async () => {
    const h = harness();
    await h.show(tabB);
    h.close(tabA);
    h.clear();
    let from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(h.projectReads(projectA)).toEqual([]);
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);

    h.holdEditor("aw_b");
    h.sync();
    h.clear();
    from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(h.editorReads("aw_a")).toEqual([]);
  });

  it.each(["before", "after"] as const)(
    "keeps an editor that a second tab was left holding, with the first closed %s that",
    async (order) => {
      const h = harness();
      h.bound.set(tabB, projectB);
      await h.show(tabB);
      if (order === "before") h.close(tabA);
      await h.show(tabC);
      if (order === "after") h.close(tabA);
      h.holdEditor("aw_c");
      h.sync();
      const from = Date.now();
      await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
      expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
    },
  );

  it("stops touching a released project and keeps the editor", async () => {
    const h = harness();
    h.goneProjects.add(projectA.workspaceHandle);
    await h.show(tabB);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(h.projectReads(projectA)).toHaveLength(1);
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
  });

  it("keeps only the eight tabs left last", async () => {
    const h = harness();
    const others = Array.from({ length: 9 }, (_, index) => ({
      tab: { name: `tab ${index + 1}` },
      row: project(String(index + 1)),
    }));
    for (const { tab, row } of others) {
      h.bound.set(tab, row);
      await h.show(tab);
      expect(h.session.productionState).toEqual({
        status: "ready",
        projection: row,
      });
    }
    await h.show(tabB);
    h.clear();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(h.touchedProjects()).toEqual(
      new Set(others.slice(1).map(({ row }) => row.workspaceHandle)),
    );
  });

  it("waits while the page is hidden or elsewhere, and reads at once on return", async () => {
    const h = harness();
    await h.show(tabB);
    const away = [
      {
        leave: () => (visibility = "hidden"),
        back: () => (visibility = "visible"),
      },
      {
        leave: () => (h.state.page = "context"),
        back: () => (h.state.page = "production"),
      },
    ];
    for (const { leave, back } of away) {
      leave();
      h.sync(true);
      h.clear();
      await vi.advanceTimersByTimeAsync(5 * BEAT);
      expect([h.touchedProjects().size, h.touchedEditors().size]).toEqual([
        0, 0,
      ]);
      back();
      h.sync(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.projectReads(projectA)).toHaveLength(1);
      expect(h.editorReads("aw_a")).toHaveLength(1);
    }
  });

  it("keeps nothing for a load that configures, as before", async () => {
    const h = harness();
    await h.load(tabB);
    h.clear();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect([h.touchedProjects().size, h.touchedEditors().size]).toEqual([0, 0]);
  });

  it("renews what was left while a transition runs and the view is gone", async () => {
    const h = harness();
    h.session.nleWorkspace = Object.freeze({
      ...h.session.nleWorkspace,
      clipTransition: Object.freeze({
        ...h.session.nleWorkspace.clipTransition,
        phase: Object.freeze({ kind: "running" as const, attempt: 1 as const }),
      }),
    });
    await h.show(tabB);
    visibility = "hidden";
    h.session.container = undefined;
    h.stop();
    h.clear();
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(SERVER_LIFETIME);
    expect(longestGap(h.projectReads(projectA), from)).toBeLessThanOrEqual(
      BEAT,
    );
    expect(longestGap(h.editorReads("aw_a"), from)).toBeLessThanOrEqual(BEAT);
  });
});
