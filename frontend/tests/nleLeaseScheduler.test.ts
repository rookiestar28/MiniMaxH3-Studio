import { describe, expect, it, vi } from "vitest";

import { AuthoringMediaSourceLeaseError } from "../src/host/authoringMediaSourceLease";
import { createNleLeaseScheduler } from "../src/host/nleLeaseScheduler";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
};

describe("M25-48 lease scheduler", () => {
  it("keeps a demanded active route when unrelated decoration keys disappear", async () => {
    const first = deferred<{ value: string; release(): Promise<void> }>();
    const published: string[] = [];
    let activeSignal: AbortSignal | undefined;
    const activeAcquire = vi.fn((signal: AbortSignal) => {
      activeSignal = signal;
      return first.promise;
    });
    const active = { key: "timeline:filmstrip", acquire: activeAcquire };
    const scheduler = createNleLeaseScheduler<string>();
    scheduler.updateDecorationDemand(
      [
        active,
        {
          key: "media:thumbnail-completed-later",
          acquire: async () => ({
            value: "old",
            release: async () => undefined,
          }),
        },
      ],
      (value) => published.push(value),
    );
    await Promise.resolve();
    expect(scheduler.snapshot().activeKey).toBe(active.key);

    scheduler.updateDecorationDemand(
      [
        active,
        {
          key: "timeline:waveform",
          acquire: async () => ({
            value: "waveform",
            release: async () => undefined,
          }),
        },
      ],
      (value) => published.push(value),
    );

    expect(activeSignal?.aborted).toBe(false);
    expect(scheduler.snapshot()).toMatchObject({
      activeKey: active.key,
      pendingKeys: ["timeline:waveform"],
    });
    first.resolve({ value: "filmstrip", release: async () => undefined });
    await scheduler.whenIdle();
    expect(activeAcquire).toHaveBeenCalledOnce();
    expect(published).toEqual(["filmstrip", "waveform"]);
  });

  it("runs one visible decoration at a time and releases before publishing", async () => {
    const first = deferred<{ value: string; release(): Promise<void> }>();
    const order: string[] = [];
    const scheduler = createNleLeaseScheduler<string>();
    scheduler.updateDecorationDemand(
      [
        { key: "first", acquire: () => first.promise },
        {
          key: "second",
          acquire: async () => ({
            value: "two",
            release: async () => {
              order.push("release-two");
            },
          }),
        },
      ],
      (value) => order.push(`publish-${value}`),
    );
    await Promise.resolve();
    expect(scheduler.snapshot().activeKey).toBe("first");
    expect(scheduler.snapshot().pendingKeys).toEqual(["second"]);
    first.resolve({
      value: "one",
      release: async () => {
        order.push("release-one");
      },
    });
    await scheduler.whenIdle();
    expect(order).toEqual([
      "release-one",
      "publish-one",
      "release-two",
      "publish-two",
    ]);
  });

  it("aborts decoration for playback and retries playback resource_limit once", async () => {
    const decorationSignals: AbortSignal[] = [];
    const scheduler = createNleLeaseScheduler<string>();
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: (signal) => {
            decorationSignals.push(signal);
            return new Promise((_resolve, reject) =>
              signal.addEventListener(
                "abort",
                () =>
                  reject(new AuthoringMediaSourceLeaseError("cancelled", 499)),
                { once: true },
              ),
            );
          },
        },
      ],
      vi.fn(),
    );
    await Promise.resolve();
    let attempts = 0;
    const result = await scheduler.acquirePlayback(async () => {
      attempts += 1;
      if (attempts === 1)
        throw new AuthoringMediaSourceLeaseError("resource_limit", 413);
      return "playback";
    });
    expect(result).toBe("playback");
    expect(attempts).toBe(2);
    expect(decorationSignals[0]?.aborted).toBe(true);
    expect(decorationSignals[1]?.aborted).toBe(false);
    scheduler.updateDecorationDemand([], vi.fn());
    await scheduler.whenIdle();
  });

  it("waits for delayed decoration release before the sole playback retry", async () => {
    const release = deferred<void>();
    let released = false;
    const scheduler = createNleLeaseScheduler<string>();
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: async () => ({
            value: "thumbnail",
            async release() {
              await release.promise;
              released = true;
            },
          }),
        },
      ],
      vi.fn(),
    );
    await Promise.resolve();

    let attempts = 0;
    const playback = scheduler.acquirePlayback(async () => {
      attempts += 1;
      expect(released).toBe(true);
      return "playback";
    });
    await Promise.resolve();
    expect(attempts).toBe(0);
    release.resolve();
    await expect(playback).resolves.toBe("playback");
    expect(attempts).toBe(1);
    await scheduler.whenIdle();
  });

  it("joins cleanup before first playback and delays its sole busy retry", async () => {
    const release = deferred<void>();
    let released = false;
    const callbacks: (() => void)[] = [];
    const delays: number[] = [];
    const scheduler = createNleLeaseScheduler<string>({
      schedule(callback, delayMs) {
        callbacks.push(callback);
        delays.push(delayMs);
        return callback;
      },
      cancelScheduled: vi.fn(),
    });
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: async () => ({
            value: "thumbnail",
            async release() {
              await release.promise;
              released = true;
            },
          }),
        },
      ],
      vi.fn(),
    );
    await Promise.resolve();

    let attempts = 0;
    const playback = scheduler.acquirePlayback(async () => {
      attempts += 1;
      expect(released).toBe(true);
      if (attempts === 1) throw new AuthoringMediaSourceLeaseError("busy", 429);
      return "playback";
    });
    const result = playback.catch((error: unknown) => error);
    await Promise.resolve();
    expect(attempts).toBe(0);
    release.resolve();
    await vi.waitFor(() => expect(attempts).toBe(1));
    expect(delays).toEqual([1_000]);
    callbacks.shift()?.();
    await expect(result).resolves.toBe("playback");
    expect(attempts).toBe(2);
    await scheduler.whenIdle();
  });

  it("delays the sole busy playback retry until the server cleanup window settles", async () => {
    const callbacks: (() => void)[] = [];
    const delays: number[] = [];
    const scheduler = createNleLeaseScheduler<string>({
      schedule(callback, delayMs) {
        callbacks.push(callback);
        delays.push(delayMs);
        return callback;
      },
      cancelScheduled: vi.fn(),
    });
    let attempts = 0;
    const playback = scheduler.acquirePlayback(async () => {
      attempts += 1;
      if (attempts === 1) throw new AuthoringMediaSourceLeaseError("busy", 429);
      return "playback";
    });

    await Promise.resolve();
    expect(attempts).toBe(1);
    expect(delays).toEqual([1_000]);
    callbacks.shift()?.();
    await expect(playback).resolves.toBe("playback");
    expect(attempts).toBe(2);
    await scheduler.whenIdle();
  });

  it("cancels a pending busy retry when the scheduler closes", async () => {
    const handle = Symbol("busy-retry");
    const cancelScheduled = vi.fn();
    const scheduler = createNleLeaseScheduler<string>({
      schedule: () => handle,
      cancelScheduled,
    });
    let attempts = 0;
    const playback = scheduler.acquirePlayback(async () => {
      attempts += 1;
      throw new AuthoringMediaSourceLeaseError("busy", 429);
    });
    const rejection = expect(playback).rejects.toMatchObject({
      disposition: "busy",
    });

    await Promise.resolve();
    scheduler.close();
    await rejection;
    expect(attempts).toBe(1);
    expect(cancelScheduled).toHaveBeenCalledOnce();
    expect(cancelScheduled).toHaveBeenCalledWith(handle);
  });

  it("surfaces decoration cleanup failure before starting playback", async () => {
    const cleanupFailure = new Error("cleanup failed");
    const release = deferred<void>();
    const scheduler = createNleLeaseScheduler<string>();
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: async () => ({
            value: "thumbnail",
            release: () => release.promise,
          }),
        },
      ],
      vi.fn(),
    );
    await Promise.resolve();
    let attempts = 0;
    const playback = scheduler.acquirePlayback(async () => {
      attempts += 1;
      return "unreachable";
    });
    const rejection = expect(playback).rejects.toBe(cleanupFailure);
    release.reject(cleanupFailure);
    await rejection;
    expect(attempts).toBe(0);
    await scheduler.whenIdle();
  });

  it("bounds a playback retry when aborted decoration work never settles", async () => {
    vi.useFakeTimers();
    try {
      const scheduler = createNleLeaseScheduler<string>();
      scheduler.updateDecorationDemand(
        [
          {
            key: "stuck",
            acquire: () => new Promise(() => undefined),
          },
        ],
        vi.fn(),
      );
      await Promise.resolve();
      const operation = vi.fn(async () => "unreachable");
      const playback = scheduler.acquirePlayback(operation);
      const rejection = expect(playback).rejects.toMatchObject({
        name: "TimeoutError",
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await rejection;
      expect(operation).not.toHaveBeenCalled();
      scheduler.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards an aborted decode before reacquiring its still-visible demand", async () => {
    const first = deferred<{
      value: string;
      release(): Promise<void>;
      discard(): void;
    }>();
    const discarded = vi.fn();
    const published: string[] = [];
    let attempts = 0;
    const scheduler = createNleLeaseScheduler<string>();
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: () => {
            attempts += 1;
            return attempts === 1
              ? first.promise
              : Promise.resolve({ value: "current", release: async () => {} });
          },
        },
      ],
      (value) => published.push(value),
    );
    await Promise.resolve();
    const playback = scheduler.acquirePlayback(async () => "playback");
    first.resolve({
      value: "stale",
      release: async () => {},
      discard: discarded,
    });
    await playback;
    await scheduler.whenIdle();
    expect(discarded).toHaveBeenCalledTimes(1);
    expect(published).toEqual(["current"]);
    expect(attempts).toBe(2);
  });

  it.each([
    ["resource_limit", 413],
    ["busy", 429],
  ] as const)(
    "backs decoration %s refusals off at 1, 2 and 4 seconds, then waits for a slow re-arm",
    async (disposition, status) => {
      const delays: number[] = [];
      const callbacks: (() => void)[] = [];
      let attempts = 0;
      const scheduler = createNleLeaseScheduler<string>({
        schedule(callback, delayMs) {
          delays.push(delayMs);
          callbacks.push(callback);
          return callback;
        },
        cancelScheduled: vi.fn(),
      });
      scheduler.updateDecorationDemand(
        [
          {
            key: "visible",
            acquire: async () => {
              attempts += 1;
              throw new AuthoringMediaSourceLeaseError(disposition, status);
            },
          },
        ],
        vi.fn(),
      );
      for (let index = 0; index < 3; index += 1) {
        await Promise.resolve();
        callbacks.shift()?.();
      }
      await scheduler.whenIdle();
      expect(delays).toEqual([1_000, 2_000, 4_000, 15_000]);
      expect(attempts).toBe(4);
      expect(scheduler.snapshot().idleAfterBackoff).toBe(true);
      scheduler.updateDecorationDemand([], vi.fn());
      expect(scheduler.snapshot().pendingKeys).toEqual([]);
    },
  );

  it("keeps a bounded busy retry when unrelated decoration keys change", async () => {
    const callbacks: (() => void)[] = [];
    const delays: number[] = [];
    const cancelled: unknown[] = [];
    let attempts = 0;
    const busyThenReady = {
      key: "timeline:filmstrip",
      async acquire() {
        attempts += 1;
        if (attempts === 1)
          throw new AuthoringMediaSourceLeaseError("busy", 429);
        return { value: "filmstrip", release: async () => undefined };
      },
    };
    const scheduler = createNleLeaseScheduler<string>({
      schedule(callback, delayMs) {
        callbacks.push(callback);
        delays.push(delayMs);
        return callback;
      },
      cancelScheduled(handle) {
        cancelled.push(handle);
      },
    });
    scheduler.updateDecorationDemand(
      [
        busyThenReady,
        {
          key: "media:thumbnail-one",
          acquire: async () => ({
            value: "old",
            release: async () => undefined,
          }),
        },
      ],
      vi.fn(),
    );
    await vi.waitFor(() => expect(delays).toEqual([1_000]));

    scheduler.updateDecorationDemand(
      [
        busyThenReady,
        {
          key: "timeline:waveform",
          acquire: async () => ({
            value: "waveform",
            release: async () => undefined,
          }),
        },
      ],
      vi.fn(),
    );

    expect(attempts).toBe(1);
    expect(delays).toEqual([1_000]);
    expect(cancelled).toEqual([]);
    callbacks.shift()?.();
    await scheduler.whenIdle();
    expect(attempts).toBe(2);
    expect(scheduler.snapshot().idleAfterBackoff).toBe(false);
  });

  it("close aborts work and timers without publishing", async () => {
    const pending = deferred<{ value: string; release(): Promise<void> }>();
    const publish = vi.fn();
    const scheduler = createNleLeaseScheduler<string>();
    scheduler.updateDecorationDemand(
      [{ key: "visible", acquire: () => pending.promise }],
      publish,
    );
    await Promise.resolve();
    scheduler.close();
    pending.reject(new AuthoringMediaSourceLeaseError("cancelled", 499));
    await scheduler.whenIdle();
    expect(publish).not.toHaveBeenCalled();
    expect(scheduler.snapshot().closed).toBe(true);
  });
});

describe("lease scheduler slow re-arm", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  // A manual clock: every scheduled callback waits until the test fires it, oldest first.
  const manualTimers = () => {
    const pending = new Map<number, () => void>();
    const delays: number[] = [];
    const cancelled: unknown[] = [];
    let next = 0;
    return {
      pending,
      delays,
      cancelled,
      dependencies: {
        schedule(callback: () => void, delayMs: number) {
          next += 1;
          pending.set(next, callback);
          delays.push(delayMs);
          return next;
        },
        cancelScheduled(handle: unknown) {
          cancelled.push(handle);
          pending.delete(handle as number);
        },
      },
      async fire() {
        const first = pending.entries().next();
        if (first.done) throw new Error("no timer is pending");
        pending.delete(first.value[0]);
        first.value[1]();
        await settle();
      },
      async fireAll(limit = 40) {
        // Let the first refusal reach its scheduling step before the first look at the queue.
        await settle();
        for (let count = 0; pending.size > 0; count += 1) {
          if (count >= limit) throw new Error("timers never ran out");
          await this.fire();
        }
      },
    };
  };
  const busy = () => new AuthoringMediaSourceLeaseError("busy", 429);
  const ready = (value: string) => ({ value, release: async () => undefined });

  it("publishes a decoration that succeeds after the slow re-arm", async () => {
    const timers = manualTimers();
    const published: string[] = [];
    let attempts = 0;
    const scheduler = createNleLeaseScheduler<string>(timers.dependencies);
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: async () => {
            attempts += 1;
            if (attempts <= 4) throw busy();
            return ready("late");
          },
        },
      ],
      (value) => published.push(value),
    );
    for (let index = 0; index < 3; index += 1) {
      await settle();
      await timers.fire();
    }
    await settle();
    expect(attempts).toBe(4);
    expect(scheduler.snapshot().idleAfterBackoff).toBe(true);
    expect(timers.delays).toEqual([1_000, 2_000, 4_000, 15_000]);
    await scheduler.whenIdle();
    await timers.fire();
    await scheduler.whenIdle();
    expect(attempts).toBe(5);
    expect(published).toEqual(["late"]);
    expect(scheduler.snapshot().idleAfterBackoff).toBe(false);
    expect(timers.pending.size).toBe(0);
  });

  it("re-arms three times, slower than the back-off, and then stops scheduling", async () => {
    const timers = manualTimers();
    let attempts = 0;
    const scheduler = createNleLeaseScheduler<string>(timers.dependencies);
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: async () => {
            attempts += 1;
            throw busy();
          },
        },
      ],
      vi.fn(),
    );
    await timers.fireAll();
    expect(attempts).toBe(16);
    expect(timers.delays).toEqual([
      ...[1_000, 2_000, 4_000, 15_000],
      ...[1_000, 2_000, 4_000, 15_000],
      ...[1_000, 2_000, 4_000, 15_000],
      ...[1_000, 2_000, 4_000],
    ]);
    expect(timers.pending.size).toBe(0);
    expect(scheduler.snapshot().idleAfterBackoff).toBe(true);
    await scheduler.whenIdle();
  });

  it("cancels a pending re-arm when the head changes and when the scheduler closes", async () => {
    const refuse = async () => {
      throw busy();
    };
    const timers = manualTimers();
    const scheduler = createNleLeaseScheduler<string>(timers.dependencies);
    scheduler.updateDecorationDemand(
      [{ key: "visible", acquire: refuse }],
      vi.fn(),
    );
    for (let index = 0; index < 3; index += 1) {
      await settle();
      await timers.fire();
    }
    await settle();
    expect(timers.pending.size).toBe(1);
    const [rearm] = [...timers.pending.keys()];
    const replaced = vi.fn(async () => ready("other"));
    scheduler.updateDecorationDemand(
      [{ key: "other", acquire: replaced }],
      vi.fn(),
    );
    expect(timers.cancelled).toContain(rearm);
    await scheduler.whenIdle();
    expect(replaced).toHaveBeenCalledOnce();
    expect(timers.pending.size).toBe(0);

    const closing = manualTimers();
    const second = createNleLeaseScheduler<string>(closing.dependencies);
    second.updateDecorationDemand(
      [{ key: "visible", acquire: refuse }],
      vi.fn(),
    );
    for (let index = 0; index < 3; index += 1) {
      await settle();
      await closing.fire();
    }
    await settle();
    const [pendingRearm] = [...closing.pending.keys()];
    expect(pendingRearm).toBeDefined();
    second.close();
    expect(closing.cancelled).toContain(pendingRearm);
    expect(closing.pending.size).toBe(0);
  });

  it("ignores a repeated head while a timer waits and restarts the full sequence once the re-arms are spent", async () => {
    const timers = manualTimers();
    let attempts = 0;
    const head = {
      key: "visible",
      acquire: async () => {
        attempts += 1;
        throw busy();
      },
    };
    const scheduler = createNleLeaseScheduler<string>(timers.dependencies);
    scheduler.updateDecorationDemand([head], vi.fn());
    for (let index = 0; index < 3; index += 1) {
      await settle();
      await timers.fire();
    }
    await settle();
    expect(attempts).toBe(4);
    expect(timers.pending.size).toBe(1);
    scheduler.updateDecorationDemand(
      [head, { key: "tail", acquire: async () => ready("tail") }],
      vi.fn(),
    );
    await settle();
    expect(attempts).toBe(4);
    expect(timers.pending.size).toBe(1);
    expect(timers.cancelled).toEqual([]);

    await timers.fireAll();
    expect(attempts).toBe(16);
    expect(timers.pending.size).toBe(0);
    scheduler.updateDecorationDemand([head], vi.fn());
    await settle();
    expect(attempts).toBe(17);
    expect(timers.delays[timers.delays.length - 1]).toBe(1_000);
    for (let index = 0; index < 3; index += 1) {
      await timers.fire();
    }
    expect(attempts).toBe(20);
    await settle();
    expect(attempts).toBe(20);
    expect(scheduler.snapshot().idleAfterBackoff).toBe(true);
    // The restart resets the re-arm count, so the new cycle is followed by three slow re-arms of
    // four attempts each. One offer therefore buys at most 16 attempts, and nothing runs after that
    // until another offer arrives; a change to either reading of "restart" must fail here.
    expect(timers.pending.size).toBe(1);
    expect(timers.delays[timers.delays.length - 1]).toBe(15_000);
    await timers.fireAll();
    expect(attempts).toBe(32);
    expect(timers.pending.size).toBe(0);
    expect(scheduler.snapshot().idleAfterBackoff).toBe(true);
  });

  it("holds a re-arm that fires during playback until the playback acquisition ends", async () => {
    const timers = manualTimers();
    let attempts = 0;
    const scheduler = createNleLeaseScheduler<string>(timers.dependencies);
    scheduler.updateDecorationDemand(
      [
        {
          key: "visible",
          acquire: async () => {
            attempts += 1;
            throw busy();
          },
        },
      ],
      vi.fn(),
    );
    for (let index = 0; index < 3; index += 1) {
      await settle();
      await timers.fire();
    }
    await settle();
    expect(attempts).toBe(4);
    const playbackGate = deferred<string>();
    const playback = scheduler.acquirePlayback(() => playbackGate.promise);
    await timers.fire();
    expect(attempts).toBe(4);
    playbackGate.resolve("played");
    await expect(playback).resolves.toBe("played");
    await settle();
    expect(attempts).toBe(5);
  });
});
