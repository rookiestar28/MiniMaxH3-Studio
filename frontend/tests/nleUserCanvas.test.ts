// what `keepStartCanvas` may read and write. The Start can wait on the user before it runs,
// so the tab shown then may not be the one the Start was made on; and a canvas is written back only
// where a film left it and this film reads it.

import { describe, expect, it, vi } from "vitest";

import type { AppModeApi, AppModeApp } from "../src/host/appModeContract";
import { createUserCanvasKeeper } from "../src/host/userCanvas";
import { keepStartCanvas } from "../src/lifecycle/nleUserCanvas";
import type { ShellRuntime } from "../src/lifecycle/shellSession";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";

const mine = { nodes: [{ id: 1, type: "Mine" }] };
const segment = (id: number) => ({ nodes: [{ id, type: "Segment" }] });

function subject() {
  const tab: object = { path: "workflows/a.json" };
  const other: object = { path: "workflows/b.json" };
  const shown = { tab, canvas: segment(2) as unknown };
  const session = {
    userCanvas: createUserCanvasKeeper(),
    ownedGraphConfigureDepth: 0,
  };
  const depthsDuringLoad: number[] = [];
  const loadGraphData = vi.fn(async (..._arguments: unknown[]) => {
    depthsDuringLoad.push(session.ownedGraphConfigureDepth);
  });
  const { app } = fixtureBackedAppModeHost(
    {
      extensionManager: {
        workflow: {
          get activeWorkflow() {
            return shown.tab;
          },
        },
      },
      graph: { serialize: () => shown.canvas },
      loadGraphData,
    } as unknown as AppModeApp,
    {} as AppModeApi,
  );
  const ctx = { session, deps: { app } } as unknown as Pick<
    ShellRuntime,
    "session" | "deps"
  >;
  return { ctx, session, shown, tab, other, loadGraphData, depthsDuringLoad };
}

describe("what a Start reads and writes of the canvas", () => {
  it("records nothing from another tab shown by the time the Start reads", async () => {
    const { ctx, session, shown, tab, other } = subject();
    shown.tab = other;
    await expect(keepStartCanvas(ctx, tab, true)).resolves.toBeUndefined();
    expect(session.userCanvas.sourceFor(tab, segment(2))).toBeUndefined();
  });

  it("puts the kept workflow back before a film that reads the canvas", async () => {
    const { ctx, session, tab, loadGraphData, depthsDuringLoad } = subject();
    session.userCanvas.film(tab, mine)(segment(2));
    await keepStartCanvas(ctx, tab, true);
    expect(loadGraphData).toHaveBeenCalledExactlyOnceWith(
      mine,
      true,
      true,
      tab,
    );
    // A declared write, so the configure hook keeps the Context the film is made from.
    expect(depthsDuringLoad).toEqual([1]);
    expect(session.ownedGraphConfigureDepth).toBe(0);
  });

  it("leaves the canvas alone for a film that reads none, and keeps the same workflow", async () => {
    const { ctx, session, shown, tab, loadGraphData } = subject();
    session.userCanvas.film(tab, mine)(segment(2));
    const reportChild = await keepStartCanvas(ctx, tab, false);
    expect(loadGraphData).not.toHaveBeenCalled();
    shown.canvas = segment(3);
    reportChild?.();
    // The film made from a film's canvas still replaces the user's own workflow, not that canvas.
    expect(session.userCanvas.sourceFor(tab, segment(3))).toBe(mine);
  });

  it("stops the Start when the kept workflow cannot be written back", async () => {
    const { ctx, session, tab, loadGraphData } = subject();
    session.userCanvas.film(tab, mine)(segment(2));
    loadGraphData.mockRejectedValueOnce(new Error("refused"));
    await expect(keepStartCanvas(ctx, tab, true)).rejects.toThrow();
    expect(session.ownedGraphConfigureDepth).toBe(0);
  });
});
