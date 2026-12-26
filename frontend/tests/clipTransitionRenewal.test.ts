// While a transition run is open, both workspaces are renewed whatever the page shows: a
// generation can outlast the 900 seconds after which the server releases them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NLE_OWNER_RENEWAL_INTERVAL_MS } from "../src/lifecycle/nleOwnerRenewal";
import { createNleWorkspaceOwnerRenewal } from "../src/lifecycle/nleWorkspaceOwnerRenewal";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import type { ClipTransitionPhase } from "../src/state/clipTransitionState";

const productionHandle = `pw_${"a".repeat(43)}`;
const editorHandle = `aw_${"b".repeat(43)}`;

function harness() {
  const visibility = { value: "visible" };
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility.value,
  });
  const page = { selected: "production" };
  const session = createShellSession();
  session.container = document.createElement("div");
  session.productionState = {
    status: "ready",
    projection: {
      workspaceHandle: productionHandle,
      workspaceId: "workspace_1",
      assembly: { state: "unavailable" },
    },
  } as unknown as typeof session.productionState;
  session.authoringState = {
    status: "ready",
    projection: { workspaceHandle: editorHandle },
  } as unknown as typeof session.authoringState;
  const production = vi.fn(async () => undefined);
  const editor = vi.fn(async () => undefined);
  const renewal = createNleWorkspaceOwnerRenewal({
    session,
    deps: {
      pageRegistry: { getSnapshot: () => ({ selected: page.selected }) },
      productionActions: { send: production },
      authoringActions: { send: editor },
    },
    actions: {
      nextProductionRequestId: () => "production-request",
      nextAuthoringRequestId: () => "authoring-request",
      followProductionProjection: vi.fn(),
    },
  } as unknown as ShellRuntime);
  const run = (phase: ClipTransitionPhase) => {
    session.nleWorkspace = {
      ...session.nleWorkspace,
      clipTransition: { phase, editorHandle: null, draft: null, check: null },
    };
  };
  const hide = () => {
    visibility.value = "hidden";
    page.selected = "queue";
    session.container = undefined;
  };
  const pass = (intervals: number) =>
    vi.advanceTimersByTimeAsync(intervals * NLE_OWNER_RENEWAL_INTERVAL_MS);
  return { renewal, run, hide, pass, production, editor, visibility, page };
}

describe("renewal during a generated transition", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("stops with a hidden page when no run is open", async () => {
    const h = harness();
    h.renewal.nleSyncOwnerRenewal();
    h.hide();
    await h.pass(10);
    expect(h.production).not.toHaveBeenCalled();
    expect(h.editor).not.toHaveBeenCalled();
  });

  it.each([
    ["preparing", { kind: "preparing" }],
    ["running", { kind: "running", attempt: 1 }],
    ["placing", { kind: "placing", attempt: 2 }],
    ["waiting for room", { kind: "no_room" }],
  ] as const)(
    "renews both workspaces while a run is %s, with nothing shown",
    async (_name, phase) => {
      const h = harness();
      h.run(phase);
      h.renewal.nleSyncOwnerRenewal();
      h.hide();
      await h.pass(10);
      // Past the 900 seconds after which the server would have released them.
      expect(h.production.mock.calls.length).toBeGreaterThanOrEqual(8);
      expect(h.editor.mock.calls.length).toBeGreaterThanOrEqual(8);
    },
  );

  it("stops once the run has ended on a hidden page", async () => {
    const h = harness();
    h.run({ kind: "running", attempt: 1 });
    h.renewal.nleSyncOwnerRenewal();
    h.hide();
    await h.pass(2);
    h.run({ kind: "placed", connects: true, retained: "off" });
    await h.pass(1);
    h.production.mockClear();
    h.editor.mockClear();
    await h.pass(5);
    expect(h.production).not.toHaveBeenCalled();
    expect(h.editor).not.toHaveBeenCalled();
  });

  it("keeps renewing when the view is closed during a run", async () => {
    const h = harness();
    h.run({ kind: "running", attempt: 1 });
    h.renewal.nleSyncOwnerRenewal();
    h.renewal.nleStopOwnerRenewal();
    h.hide();
    await h.pass(3);
    expect(h.editor).toHaveBeenCalled();
  });

  it("stops when the view is closed without a run", async () => {
    const h = harness();
    h.renewal.nleSyncOwnerRenewal();
    h.renewal.nleStopOwnerRenewal();
    await h.pass(3);
    expect(h.editor).not.toHaveBeenCalled();
  });
});
