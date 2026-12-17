import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../../tests/fixtures/workspace_state_v1.json";
import { createWorkspaceStateClient } from "../src/host/workspaceStateClient";

import * as sessionModule from "../src/lifecycle/workspaceStateSession";
async function loadSession() {
  return sessionModule;
}
afterEach(() => vi.useRealTimers());
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("workspace state UI lifecycle", () => {
  it("reads only on demand, selects finite records and sends exact revision CAS", async () => {
    const { createWorkspaceStateSession } = await loadSession();
    const fetchApi = vi.fn(async (_path: string, _init: RequestInit) => ({
      status: 200,
      json: async () => structuredClone(fixture),
    }));
    const session = createWorkspaceStateSession({
      client: createWorkspaceStateClient({ fetchApi }),
      changed: () => {},
    });
    expect(fetchApi).not.toHaveBeenCalled();
    session.binding().ensure();
    await settle();
    session.binding().select("run_old");
    expect(session.binding().state.selected).toBe(null);
    session.binding().select(fixture.projection.records[0].record_id);
    await session.binding().save();
    expect(JSON.parse(fetchApi.mock.calls[1]![1].body as string)).toEqual({
      intent: "save",
      expected_revision: 2,
    });
    session.release();
  });

  it("late reads cannot repopulate a released sidebar or trigger another operation", async () => {
    const { createWorkspaceStateSession } = await loadSession();
    let resolve!: (value: { status: number; json(): Promise<unknown> }) => void;
    const fetchApi = vi.fn(
      () =>
        new Promise<{ status: number; json(): Promise<unknown> }>((done) => {
          resolve = done;
        }),
    );
    const changed = vi.fn();
    const session = createWorkspaceStateSession({
      client: createWorkspaceStateClient({ fetchApi }),
      changed,
    });
    session.binding().ensure();
    session.release();
    const count = changed.mock.calls.length;
    resolve({ status: 200, json: async () => structuredClone(fixture) });
    await settle();
    expect(session.binding().state.projection).toBe(null);
    expect(changed).toHaveBeenCalledTimes(count);
    expect(fetchApi).toHaveBeenCalledTimes(1);
  });

  it("lost save acknowledgement disables mutation until a status read confirms the state, with no replay", async () => {
    const { createWorkspaceStateSession } = await loadSession();
    const fetchApi = vi.fn(async (_path: string, init: RequestInit) => {
      if (JSON.parse(init.body as string).intent === "save")
        throw new Error("lost commit");
      return { status: 200, json: async () => structuredClone(fixture) };
    });
    const session = createWorkspaceStateSession({
      client: createWorkspaceStateClient({ fetchApi }),
      changed: () => {},
    });
    session.binding().ensure();
    await settle();
    await session.binding().save();
    expect(session.binding().state.confirmed).toBe(false);
    expect(session.binding().state.error).toBe("outcome_unknown");
    await session.binding().save();
    expect(fetchApi).toHaveBeenCalledTimes(2);
    await session.binding().refresh();
    expect(session.binding().state.confirmed).toBe(true);
    expect(fetchApi).toHaveBeenCalledTimes(3);
    session.release();
  });

  it("keeps a read-only result only while its exact recovery facts remain current", async () => {
    const { createWorkspaceStateSession } = await loadSession();
    let value = structuredClone(fixture);
    const fetchApi = vi.fn(async (_path: string, init: RequestInit) => {
      const action = JSON.parse(init.body as string);
      const row = value.projection.records[0];
      return {
        status: 200,
        json: async () => ({
          ...value,
          recovered:
            action.intent === "restore"
              ? {
                  recovery_handle: "recovery_" + "a".repeat(43),
                  record_id: row.record_id,
                  kind: row.kind,
                  state: row.state,
                  source_status: "source_reauthorization_required",
                  executable: false,
                  segment_count: row.segment_count,
                  revisions: row.revisions,
                }
              : null,
        }),
      };
    });
    const session = createWorkspaceStateSession({
      client: createWorkspaceStateClient({ fetchApi }),
      changed: () => {},
    });
    session.binding().ensure();
    await settle();
    session.binding().select(value.projection.records[0].record_id);
    await session.binding().restore();
    expect(session.binding().state.recovered).not.toBe(null);
    await session.binding().refresh();
    expect(session.binding().state.recovered).not.toBe(null);
    value.projection.records[0].revisions.workspace = 2;
    await session.binding().refresh();
    expect(session.binding().state.selected).toBe(
      value.projection.records[0].record_id,
    );
    expect(session.binding().state.recovered).toBe(null);
    session.release();
  });

  describe("after a failed request", () => {
    const readyReply = () => ({
      status: 200,
      json: async () => structuredClone(fixture),
    });
    const bodyIntent = (call: unknown[]) =>
      JSON.parse((call[1] as RequestInit).body as string).intent as string;
    // `mode` switches the fake host between a dropped connection and a good reply.
    const flakyHost = (mode: { down: boolean }) =>
      vi.fn(async (_path: string, init: RequestInit) => {
        const intent = JSON.parse(init.body as string).intent as string;
        if (mode.down) throw new Error(`${intent} lost`);
        return readyReply();
      });
    const openSession = async (fetchApi: ReturnType<typeof flakyHost>) => {
      const { createWorkspaceStateSession } = await loadSession();
      const session = createWorkspaceStateSession({
        client: createWorkspaceStateClient({ fetchApi }),
        changed: () => {},
      });
      session.binding().ensure();
      await vi.advanceTimersByTimeAsync(0);
      return session;
    };

    it("re-reads the status after 2 seconds and recovers without a user action", async () => {
      vi.useFakeTimers();
      const mode = { down: true };
      const fetchApi = flakyHost(mode);
      const session = await openSession(fetchApi);
      expect(session.binding().state.confirmed).toBe(false);
      expect(session.binding().state.error).toBe("transport_failure");
      expect(fetchApi).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchApi).toHaveBeenCalledTimes(1);
      mode.down = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchApi).toHaveBeenCalledTimes(2);
      expect(bodyIntent(fetchApi.mock.calls[1]!)).toBe("status");
      expect(session.binding().state.confirmed).toBe(true);
      expect(session.binding().state.error).toBe(null);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchApi).toHaveBeenCalledTimes(3);
      session.release();
    });

    it("retries at 2, 5 and 15 seconds, then stops until an explicit refresh", async () => {
      vi.useFakeTimers();
      const mode = { down: true };
      const fetchApi = flakyHost(mode);
      const session = await openSession(fetchApi);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchApi).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(4999);
      expect(fetchApi).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchApi).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(14999);
      expect(fetchApi).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchApi).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(fetchApi).toHaveBeenCalledTimes(4);
      expect(session.binding().state.confirmed).toBe(false);
      mode.down = false;
      await session.binding().refresh();
      expect(fetchApi).toHaveBeenCalledTimes(5);
      expect(session.binding().state.confirmed).toBe(true);
      session.release();
    });

    it("starts the back-off again after a success", async () => {
      vi.useFakeTimers();
      const mode = { down: true };
      const fetchApi = flakyHost(mode);
      const session = await openSession(fetchApi);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchApi).toHaveBeenCalledTimes(2);
      mode.down = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchApi).toHaveBeenCalledTimes(3);
      expect(session.binding().state.confirmed).toBe(true);
      mode.down = true;
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchApi).toHaveBeenCalledTimes(4);
      expect(session.binding().state.confirmed).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchApi).toHaveBeenCalledTimes(5);
      session.release();
    });

    it("reconciles an unknown save with a status read and never repeats the save", async () => {
      vi.useFakeTimers();
      const fetchApi = vi.fn(async (_path: string, init: RequestInit) => {
        if (JSON.parse(init.body as string).intent === "save")
          throw new Error("lost commit");
        return readyReply();
      });
      const session = await openSession(fetchApi);
      await session.binding().save();
      expect(session.binding().state.error).toBe("outcome_unknown");
      expect(session.binding().state.confirmed).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchApi.mock.calls.map(bodyIntent)).toEqual([
        "status",
        "save",
        "status",
      ]);
      expect(session.binding().state.confirmed).toBe(true);
      expect(session.binding().state.error).toBe(null);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(
        fetchApi.mock.calls.map(bodyIntent).filter((x) => x === "save"),
      ).toHaveLength(1);
      session.release();
    });

    it("leaves no pending read after release or after a newer request", async () => {
      vi.useFakeTimers();
      const mode = { down: true };
      const fetchApi = flakyHost(mode);
      const session = await openSession(fetchApi);
      await vi.advanceTimersByTimeAsync(500);
      mode.down = false;
      await session.binding().refresh();
      expect(fetchApi).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1500);
      expect(fetchApi).toHaveBeenCalledTimes(2);
      mode.down = true;
      await vi.advanceTimersByTimeAsync(500);
      expect(fetchApi).toHaveBeenCalledTimes(3);
      session.release();
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(fetchApi).toHaveBeenCalledTimes(3);
    });
  });
});
