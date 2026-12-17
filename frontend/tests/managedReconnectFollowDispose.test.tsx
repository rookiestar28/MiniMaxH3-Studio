//  review F3: disposing the extension must stop a managed reconnect follow that is in flight.
// A real registration and a real follow share one session; only the host-facing parts are stubs.
// Removing the stop call from `disposeExtension` leaves a timer and further reads, which fails this file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLocaleStore } from "../src/i18n/localeStore";
import { createExtensionRegistration } from "../src/lifecycle/extensionRegistration";
import { createManagedReconnectFollow } from "../src/lifecycle/managedReconnectFollow";
import { createMountController } from "../src/lifecycle/mountController";
import {
  createShellSession,
  type ActiveManagedRun,
  type ShellActions,
  type ShellDeps,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("managed reconnect follow and extension disposal", () => {
  it("leaves no timer and no further read after the extension is disposed", async () => {
    type RegisteredView = { disposeExtension(): void };
    let registered: RegisteredView | undefined;
    const session = createShellSession();
    session.activeManagedRun = {
      run: 7,
      modelPromptId: "prompt.model.1",
      pendingTerminals: new Map(),
      completed: false,
    } as unknown as ActiveManagedRun;
    const read = vi.fn(async () => ({
      disposition: "not_yet_observed" as const,
    }));
    const actions = {
      EntrySidebar: () => <div>H3</div>,
      isCurrentAppModeRun: () => true,
      observeAppModeExecutionTerminal: vi.fn(),
      observeManagedSerialTerminal: vi.fn(() => false),
      consumeManagedTerminal: vi.fn(() => false),
      beginViewFocusClaim: () => ({
        container: session.container!,
        generation: 1,
      }),
      captureViewFocus: vi.fn(),
      clearActiveAppModeExecution: vi.fn(),
      clearDeferredAppModeProjections: vi.fn(),
      clearDeferredAppModeTerminals: vi.fn(),
      clearDeferredManagedArtifacts: vi.fn(),
      closeProductionMediaPreview: vi.fn(),
      closeSemanticProposalReview: vi.fn(),
      detachManagedSerialSequence: vi.fn(async () => undefined),
      ensureBuildProvenance: vi.fn(),
      ensureProductionWorkspace: vi.fn(),
      ensureProviderProjection: vi.fn(),
      invalidateViewFocusClaim: vi.fn(),
      nleDisposeOverlay: vi.fn(),
      nleStopOwnerRenewal: vi.fn(),
      nleSyncOwnerRenewal: vi.fn(),
      recordPageLocalFocus: vi.fn(),
      releaseMediaRuntime: vi.fn(),
      releaseProviderSession: vi.fn(),
      renderCurrent: vi.fn(),
      resumeProductionSession: vi.fn(),
      retainedAssetsLeave: vi.fn(),
      workspaceStateLeave: vi.fn(),
    } as unknown as ShellActions;
    const mount = createMountController({
      createRoot: vi.fn(() => ({
        render: vi.fn(),
        unmount: vi.fn(),
      })) as never,
    });
    const deps = {
      app: {},
      comfyPromptHistoryClient: { read },
      appModeLifecycle: {
        dispose: vi.fn(),
        synchronizeRunSequence: vi.fn(),
      },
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
      host: {
        register(next: RegisteredView) {
          registered = next;
        },
      },
      localeStore: createLocaleStore(),
      mount,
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
    const runtime = Object.freeze({
      session,
      deps,
      actions,
    }) satisfies ShellRuntime;
    Object.assign(actions, createManagedReconnectFollow(runtime));
    createExtensionRegistration(runtime).setup();
    if (registered === undefined) throw new Error("view was not registered");

    actions.followManagedRunAfterReconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    registered.disposeExtension();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
