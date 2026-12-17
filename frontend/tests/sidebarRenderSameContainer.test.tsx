// The host may call a custom tab's `render` again on the element it already mounted: its sidebar
// slot renders through an inline function ref, which runs on every re-render of that slot. Such a
// call must keep the mounted view. This drives the product's own sidebar host, extension
// registration and mount controller together.

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSidebarHost } from "../src/host/sidebarHost";
import { createLocaleStore } from "../src/i18n/localeStore";
import { createExtensionRegistration } from "../src/lifecycle/extensionRegistration";
import { createMountController } from "../src/lifecycle/mountController";
import {
  createShellSession,
  type ShellActions,
  type ShellDeps,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import {
  fixtureBackedSidebarApi,
  fixtureBackedSidebarDependencies,
  fixtureBackedSidebarHost,
} from "./support/hostSeamTestDouble";

type Tab = {
  id: string;
  render(container: HTMLElement): void;
  destroy(): void;
};

/** What the view's teardown calls: none of these may run while the view stays. */
const releases = [
  "captureViewFocus",
  "nleDisposeOverlay",
  "nleStopOwnerRenewal",
  "releaseProviderSession",
  "releaseMediaRuntime",
  "workspaceStateLeave",
  "retainedAssetsLeave",
  "closeProductionMediaPreview",
] as const;

const others = [
  "beginViewFocusClaim",
  "clearActiveAppModeExecution",
  "clearDeferredAppModeProjections",
  "clearDeferredAppModeTerminals",
  "clearDeferredManagedArtifacts",
  "closeSemanticProposalReview",
  "consumeManagedArtifact",
  "consumeManagedProjection",
  "consumeManagedTerminal",
  "currentGraphProjectionIdentity",
  "currentProductionProjection",
  "currentProjectionSuppression",
  "deliverExecutionTerminal",
  "detachManagedSerialSequence",
  "ensureBuildProvenance",
  "ensureProductionWorkspace",
  "ensureProviderProjection",
  "followManagedRunAfterReconnect",
  "interruptedShellState",
  "invalidateViewFocusClaim",
  "isCurrentAppModeRun",
  "isModelFreeProjectionGraph",
  "managedCanvasIdentityStatus",
  "managedSerialSequenceSnapshot",
  "nleSyncOwnerRenewal",
  "observeAppModeExecutionTerminal",
  "observeHostAvailability",
  "observeManagedSerialArtifact",
  "observeManagedSerialRunning",
  "observeManagedSerialTerminal",
  "perceptionHostLeave",
  "projectFileDispose",
  "projectRecoveryDispose",
  "projectRecoveryLeave",
  "projectRecoveryObserve",
  "recordPageLocalFocus",
  "recordProjectionTrace",
  "releasePerceptionHost",
  "releaseProjectionQuarantineIfGraphChanged",
  "rememberAcceptedProjectionPromptId",
  "renderCurrent",
  "resumeProductionSession",
  "runProductionIntent",
  "sendAppModeLifecycle",
  "stopManagedReconnectFollow",
] as const;

let dispose: (() => void) | undefined;

afterEach(async () => {
  await act(async () => dispose?.());
  dispose = undefined;
  document.body.replaceChildren();
});

function mountedSidebar() {
  const tabs: Tab[] = [];
  const serialize = vi.fn(() => ({ nodes: [] }));
  const app = fixtureBackedSidebarHost({
    graph: { serialize },
    extensionManager: {
      registerSidebarTab: vi.fn((tab: Tab) => tabs.push(tab)),
      unregisterSidebarTab: vi.fn(() => tabs.splice(0)),
      getSidebarTabs: () => tabs,
    },
  });
  const api = fixtureBackedSidebarApi({
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const session = createShellSession();
  const actions = Object.fromEntries(
    [...releases, ...others].map((name) => [name, vi.fn()]),
  ) as Record<(typeof releases)[number], ReturnType<typeof vi.fn>> &
    Record<string, unknown>;
  Object.assign(actions, {
    EntrySidebar: () => <div data-testid="h3-view">H3</div>,
    // Setup reads the run's snapshot as it reports the graph for the first time.
    managedSerialSequenceSnapshot: () => ({ live: false }),
    beginViewFocusClaim: () => ({
      container: session.container!,
      generation: 1,
    }),
  });
  const deps = {
    app,
    appModeLifecycle: { dispose: vi.fn(), synchronizeRunSequence: vi.fn() },
    entrySetup: {
      setup(install: () => void) {
        install();
        return true;
      },
      dispose(cleanup: () => void) {
        cleanup();
        return true;
      },
    },
    host: createSidebarHost(fixtureBackedSidebarDependencies({ app, api })),
    localeStore: createLocaleStore(),
    mount: createMountController({ createRoot }),
    pageRegistry: {
      getSnapshot: () => ({ selected: "context" as const }),
      subscribe: () => vi.fn(),
    },
    performanceRecorder: {
      measure(_name: string, operation: () => void) {
        operation();
      },
    },
    productionProposalDispatcher: {
      clearSensitive: vi.fn(),
      dispose: vi.fn(),
    },
  } as unknown as ShellDeps;
  const extension = createExtensionRegistration(
    Object.freeze({
      session,
      deps,
      actions: actions as unknown as ShellActions,
    }) satisfies ShellRuntime,
  );
  extension.setup();
  dispose = () => {
    tabs[0]?.destroy();
  };
  const tab = tabs[0];
  if (tab === undefined) throw new Error("the sidebar tab was not registered");
  const container = document.createElement("div");
  document.body.append(container);
  return { actions, container, serialize, tab };
}

const holdsNewView = (element: Element) =>
  element.childElementCount === 1 &&
  element.firstElementChild!.hasAttribute("data-h3-context-mount");

describe("sidebar tab rendered again on its mounted element", () => {
  it("keeps the mounted view and releases nothing", async () => {
    const { actions, container, tab } = mountedSidebar();
    await act(async () => tab.render(container));
    const view = container.firstElementChild;
    expect(view?.hasAttribute("data-h3-context-mount")).toBe(true);
    for (const name of releases) actions[name].mockClear();

    await act(async () => tab.render(container));

    expect.soft(container.firstElementChild, "the mounted view").toBe(view);
    for (const name of releases)
      expect.soft(actions[name], name).not.toHaveBeenCalled();
  });

  it("does not read the graph again for a view it keeps", async () => {
    const { container, serialize, tab } = mountedSidebar();
    await act(async () => tab.render(container));
    serialize.mockClear();

    await act(async () => tab.render(container));
    expect(serialize).not.toHaveBeenCalled();

    // A view mounted again after destroy does read it: that is the remount refresh.
    await act(async () => tab.destroy());
    await act(async () => tab.render(container));
    expect(serialize).toHaveBeenCalled();
  });

  it("mounts on another element and releases the first view once", async () => {
    const { actions, container, tab } = mountedSidebar();
    await act(async () => tab.render(container));
    for (const name of releases) actions[name].mockClear();
    const other = document.createElement("div");
    document.body.append(other);

    await act(async () => tab.render(other));

    expect(container.childElementCount).toBe(0);
    expect(holdsNewView(other)).toBe(true);
    for (const name of releases)
      expect.soft(actions[name], name).toHaveBeenCalledOnce();
  });

  it.each([
    ["replaced the view", "replaceChildren"],
    ["put something beside the view", "append"],
  ] as const)(
    "mounts again when the host has %s, before the observer runs",
    async (_case, put) => {
      const { actions, container, tab } = mountedSidebar();
      await act(async () => tab.render(container));
      const view = container.firstElementChild;
      for (const name of releases) actions[name].mockClear();

      await act(async () => {
        container[put](document.createElement("section"));
        tab.render(container);
      });

      expect(holdsNewView(container)).toBe(true);
      expect(container.firstElementChild).not.toBe(view);
      expect(actions.releaseProviderSession).toHaveBeenCalledOnce();
    },
  );

  it("mounts again on the same element after the observer released it", async () => {
    const { actions, container, tab } = mountedSidebar();
    await act(async () => tab.render(container));
    for (const name of releases) actions[name].mockClear();
    await act(async () => {
      container.replaceChildren(document.createElement("section"));
    });
    expect(actions.releaseProviderSession).toHaveBeenCalledOnce();

    await act(async () => tab.render(container));

    expect(holdsNewView(container)).toBe(true);
  });

  it("mounts a new view after destroy", async () => {
    const { actions, container, tab } = mountedSidebar();
    await act(async () => tab.render(container));
    const view = container.firstElementChild;
    for (const name of releases) actions[name].mockClear();

    await act(async () => tab.destroy());
    expect(actions.releaseProviderSession).toHaveBeenCalledOnce();
    expect(container.childElementCount).toBe(0);

    await act(async () => tab.render(container));
    expect(container.childElementCount).toBe(1);
    expect(container.firstElementChild).not.toBe(view);
    expect(
      container.firstElementChild?.hasAttribute("data-h3-context-mount"),
    ).toBe(true);
  });
});
