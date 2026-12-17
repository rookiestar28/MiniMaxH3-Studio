import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ASSEMBLY_FOLLOW_BASE_MS,
  ASSEMBLY_FOLLOW_CAP_MS,
  ASSEMBLY_FOLLOW_MAX_MS,
  createNleAssemblyFollow,
  type AssemblyFollowOutcome,
} from "../src/lifecycle/nleAssemblyFollow";

afterEach(() => {
  vi.useRealTimers();
});

// The follow reads Production again while the server runs an assembly, so the panel shows the
// progress and the result without a manual refresh. These tests drive its scheduler alone, with
// fake timers; the page-level behavior is in productionAssemblyFollow.test.ts.

function harness(outcomes: AssemblyFollowOutcome[] = []) {
  let target: string | null = "workspace.one";
  const signals: AbortSignal[] = [];
  const read = vi.fn(async (signal: AbortSignal) => {
    signals.push(signal);
    return outcomes.shift() ?? "installed";
  });
  const follow = createNleAssemblyFollow({
    currentTarget: () => target,
    read,
  });
  return {
    follow,
    read,
    signals,
    setTarget(next: string | null) {
      target = next;
    },
  };
}

describe("assembly follow scheduler", () => {
  it("reads at the base interval while an assembly is in flight and stops at the end", async () => {
    vi.useFakeTimers();
    const { follow, read, setTarget } = harness();
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS - 1);
    expect(read).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(read).toHaveBeenCalledTimes(2);
    // The read installed a terminal state: the page's sync finds no target and stops the follow.
    setTarget(null);
    follow.sync();
    await vi.advanceTimersByTimeAsync(10 * ASSEMBLY_FOLLOW_MAX_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("backs off while the server shows nothing new and returns to the base on a change", async () => {
    vi.useFakeTimers();
    const { follow, read } = harness();
    const times: number[] = [];
    read.mockImplementation(async () => {
      times.push(Date.now());
      return times.length <= 4 ? "unchanged" : "installed";
    });
    const start = Date.now();
    follow.sync();
    await vi.advanceTimersByTimeAsync(60_000);
    const gaps = times.map((time, index) =>
      index === 0 ? time - start : time - (times[index - 1] ?? time),
    );
    expect(gaps.slice(0, 5)).toEqual([
      ASSEMBLY_FOLLOW_BASE_MS,
      4_500,
      6_750,
      ASSEMBLY_FOLLOW_MAX_MS,
      ASSEMBLY_FOLLOW_MAX_MS,
    ]);
    // After the installed answer the interval is the base again.
    expect(gaps[5]).toBe(ASSEMBLY_FOLLOW_BASE_MS);
    for (const gap of gaps)
      expect(gap).toBeLessThanOrEqual(ASSEMBLY_FOLLOW_MAX_MS);
    follow.stop();
  });

  it("yields without backing off, and retries at the base interval", async () => {
    vi.useFakeTimers();
    const { follow, read } = harness(["yielded", "yielded", "yielded"]);
    follow.sync();
    await vi.advanceTimersByTimeAsync(3 * ASSEMBLY_FOLLOW_BASE_MS);
    expect(read).toHaveBeenCalledTimes(3);
    follow.stop();
  });

  it("backs off to the longest interval after a failed read and never gives up", async () => {
    vi.useFakeTimers();
    const times: number[] = [];
    const { follow, read } = harness();
    // Five failed reads in a row, then one that installs, then more.
    read.mockImplementation(async () => {
      times.push(Date.now());
      return times.length <= 5 ? "failed" : "installed";
    });
    const start = Date.now();
    follow.sync();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const gaps = times.map((time, index) =>
      index === 0 ? time - start : time - (times[index - 1] ?? time),
    );
    expect(gaps.slice(0, 6)).toEqual([
      ASSEMBLY_FOLLOW_BASE_MS,
      ASSEMBLY_FOLLOW_MAX_MS,
      ASSEMBLY_FOLLOW_MAX_MS,
      ASSEMBLY_FOLLOW_MAX_MS,
      ASSEMBLY_FOLLOW_MAX_MS,
      ASSEMBLY_FOLLOW_MAX_MS,
    ]);
    // After the first answer that installs, the interval is the base again, and the follow goes on.
    expect(gaps[6]).toBe(ASSEMBLY_FOLLOW_BASE_MS);
    expect(times.length).toBeGreaterThan(20);
    follow.stop();
  });

  it("does not read while the target is absent: a hidden tab, another page, no assembly", async () => {
    vi.useFakeTimers();
    const { follow, read, setTarget } = harness();
    setTarget(null);
    follow.sync();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(read).not.toHaveBeenCalled();
    // The tab is shown again.
    setTarget("workspace.one");
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(read).toHaveBeenCalledTimes(1);
    // Hidden again: the timer is gone and an in-flight read is aborted.
    setTarget(null);
    follow.sync();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    follow.stop();
  });

  it("aborts an in-flight read when it stops, and installs nothing after the stop", async () => {
    vi.useFakeTimers();
    let release!: (value: AssemblyFollowOutcome) => void;
    const read = vi.fn(
      (_signal: AbortSignal) =>
        new Promise<AssemblyFollowOutcome>((resolve) => {
          release = resolve;
        }),
    );
    const follow = createNleAssemblyFollow({
      currentTarget: () => "workspace.one",
      read,
    });
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(read).toHaveBeenCalledTimes(1);
    const signal = read.mock.calls[0]?.[0] as AbortSignal;
    expect(signal.aborted).toBe(false);
    follow.stop();
    expect(signal.aborted).toBe(true);
    release("installed");
    await vi.advanceTimersByTimeAsync(10 * ASSEMBLY_FOLLOW_MAX_MS);
    // The stop ended the episode; the answer that came after it schedules nothing.
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("never overlaps two reads", async () => {
    vi.useFakeTimers();
    let release!: (value: AssemblyFollowOutcome) => void;
    let running = 0;
    let peak = 0;
    const read = vi.fn(
      () =>
        new Promise<AssemblyFollowOutcome>((resolve) => {
          running += 1;
          peak = Math.max(peak, running);
          release = (value) => {
            running -= 1;
            resolve(value);
          };
        }),
    );
    const follow = createNleAssemblyFollow({
      currentTarget: () => "workspace.one",
      read,
    });
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    // The page syncs again while the read is in flight, as every state change does.
    follow.sync();
    follow.sync();
    await vi.advanceTimersByTimeAsync(10 * ASSEMBLY_FOLLOW_MAX_MS);
    expect(read).toHaveBeenCalledTimes(1);
    release("installed");
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(read).toHaveBeenCalledTimes(2);
    expect(peak).toBe(1);
    follow.stop();
  });

  it("stops reading at the 30-minute cap and resumes only after the target returns", async () => {
    vi.useFakeTimers();
    const { follow, read, setTarget } = harness();
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_CAP_MS);
    const atCap = read.mock.calls.length;
    expect(atCap).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(read).toHaveBeenCalledTimes(atCap);
    // A sync while the target holds does not restart it.
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS * 3);
    expect(read).toHaveBeenCalledTimes(atCap);
    // The tab is hidden and shown again: a new episode, with its own cap.
    setTarget(null);
    follow.sync();
    setTarget("workspace.one");
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(read).toHaveBeenCalledTimes(atCap + 1);
    follow.stop();
  });

  it("starts a new episode, and aborts the old read, when the followed workspace changes", async () => {
    vi.useFakeTimers();
    let target = "workspace.one";
    let release!: (value: AssemblyFollowOutcome) => void;
    const read = vi.fn(
      (_signal: AbortSignal) =>
        new Promise<AssemblyFollowOutcome>((resolve) => {
          release = resolve;
        }),
    );
    const follow = createNleAssemblyFollow({
      currentTarget: () => target,
      read,
    });
    follow.sync();
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    const first = read.mock.calls[0]?.[0] as AbortSignal;
    target = "workspace.two";
    follow.sync();
    expect(first.aborted).toBe(true);
    release("installed");
    await vi.advanceTimersByTimeAsync(ASSEMBLY_FOLLOW_BASE_MS);
    expect(read).toHaveBeenCalledTimes(2);
    follow.stop();
  });
});
