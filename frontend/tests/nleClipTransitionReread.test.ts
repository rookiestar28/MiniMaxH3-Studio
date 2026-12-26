// After `complete`, the page reads its editor again instead of taking the answer as its state.
import { describe, expect, it, vi } from "vitest";

import { rereadEditor } from "../src/lifecycle/nleClipTransition";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

const mine = `aw_${"a".repeat(43)}`;
const other = `aw_${"b".repeat(43)}`;

function harness() {
  const session = createShellSession();
  const show = (status: "ready" | "pending", workspaceHandle = mine) => {
    session.authoringState = {
      status,
      projection: { workspaceHandle },
    } as unknown as typeof session.authoringState;
  };
  show("ready");
  const read: string[] = [];
  const runAuthoringIntent = vi.fn(async (intent: { action: string }) => {
    // The real runner drops a command while another is in flight.
    expect(session.authoringState.status).toBe("ready");
    read.push(intent.action);
  });
  const ctx = {
    session,
    actions: { runAuthoringIntent },
  } as unknown as ShellRuntime;
  const abort = new AbortController();
  return { ctx, show, read, runAuthoringIntent, abort };
}

const never = async () => {
  throw new Error("nothing to wait for");
};

describe("reading the editor again after a transition", () => {
  it("reads the projection and then the history", async () => {
    const h = harness();
    await rereadEditor(h.ctx, mine, never, h.abort.signal);
    expect(h.read).toEqual(["read_projection", "read_timeline_history"]);
  });

  it("waits for a command in flight, before each read", async () => {
    const h = harness();
    h.show("pending");
    let waits = 0;
    h.runAuthoringIntent.mockImplementationOnce(async (intent) => {
      h.read.push(intent.action);
      // The user's next command starts while the first read returns.
      h.show("pending");
    });
    await rereadEditor(
      h.ctx,
      mine,
      async () => {
        waits += 1;
        h.show("ready");
      },
      h.abort.signal,
    );
    expect(waits).toBe(2);
    expect(h.read).toEqual(["read_projection", "read_timeline_history"]);
  });

  it("reads nothing once another editor is shown", async () => {
    const h = harness();
    h.show("ready", other);
    await rereadEditor(h.ctx, mine, never, h.abort.signal);
    expect(h.read).toEqual([]);
  });

  it("stops waiting when the page is disposed", async () => {
    const h = harness();
    h.show("pending");
    await rereadEditor(
      h.ctx,
      mine,
      async () => h.abort.abort(),
      h.abort.signal,
    );
    expect(h.read).toEqual([]);
  });
});
