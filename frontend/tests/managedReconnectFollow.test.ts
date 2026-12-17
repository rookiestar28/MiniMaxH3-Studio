// App Mode follows a managed run that finished while the host socket was down.
// The harness is adapted from `managedAppMode.test.ts` (`managedCorrelationHarness`); its
// dependencies are a closed set, so any seam the follow touched beyond them would throw.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ComfyPromptHistoryError,
  type ComfyPromptHistoryDisposition,
} from "../src/host/comfyPromptHistory";
import { createProductionDestinationStore } from "../src/host/productionDestination";
import {
  decodeSequenceCoordinatorResult,
  type SequenceCoordinatorAction,
  type SequenceCoordinatorResult,
} from "../src/host/sequenceCoordinator";
import { createAppModeCorrelation } from "../src/lifecycle/appModeCorrelation";
import { createManagedArtifactAwait } from "../src/lifecycle/managedArtifactAwait";
import { createManagedReconnectFollow } from "../src/lifecycle/managedReconnectFollow";
import {
  createShellSession,
  type ActiveManagedRun,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import {
  managedCoordinatorResponse,
  managedLifecycleWires,
} from "./support/managedLifecycleWire";
import {
  validProductShell,
  validSidebarWorkspace,
} from "./sidebarWorkspaceFixture";

const PROMPT = "prompt.model.1";
type Step =
  | ComfyPromptHistoryDisposition
  | Error
  | Promise<ComfyPromptHistoryDisposition>;

function coordinatorResult(
  disposition: string,
  state: "running" | "succeeded",
): SequenceCoordinatorResult {
  const wires = managedLifecycleWires(`sha256:${"1".repeat(64)}`);
  return decodeSequenceCoordinatorResult(
    managedCoordinatorResponse(
      disposition,
      wires[state],
      wires.production[state],
    ),
  );
}

function harness(
  responses: readonly (SequenceCoordinatorResult | Error)[],
  history: readonly Step[],
) {
  const session = createShellSession();
  const completeAppModeLifecycle = vi.fn();
  const failAppModeLifecycle = vi.fn();
  const send = vi.fn(
    async (
      _requestId: string,
      _action: SequenceCoordinatorAction,
      _payload: Record<string, unknown>,
    ) => {
      const next = responses[send.mock.calls.length - 1];
      if (next === undefined) throw new Error("unexpected coordinator call");
      if (next instanceof Error) throw next;
      return next;
    },
  );
  const read = vi.fn(async (_promptId: string, _signal?: AbortSignal) => {
    const step =
      history[Math.min(read.mock.calls.length - 1, history.length - 1)];
    if (step instanceof Error) throw step;
    return { disposition: await step };
  });
  const managed = {
    run: 7,
    prepared: {
      observation: {
        route: "existing",
        graph_fingerprint: `sha256:${"1".repeat(64)}`,
        owned_projection_fingerprint: `sha256:${"3".repeat(64)}`,
      },
      productShellNodeId: "17",
      managedIdentity: {
        workflowAuthority: {},
        ownedReference: {
          nodeIds: [],
          linkIds: [],
          anchorNodeId: "17",
          authoredWidgetNodeIds: [],
        },
      },
    },
    bootstrap: {
      projection: structuredClone(validProductShell),
      workspace: structuredClone(validSidebarWorkspace),
    },
    authority: coordinatorResult("running", "running"),
    modelPromptId: PROMPT,
    pendingProjectionPromptIds: new Set<string>(),
    pendingTerminals: new Map(),
    pendingArtifacts: new Map(),
    artifactRetryInFlight: false,
    transition: Promise.resolve(),
    completed: false,
  } as unknown as ActiveManagedRun;
  session.activeManagedRun = managed;
  const working = {
    status: "working",
    phase: "generating",
    transactionId: managed.run,
    existingGraph: true,
    graphFingerprint: managed.prepared.observation.graph_fingerprint,
  } as const;
  session.state = working;
  const actions = {
    browserRequestSessionToken: "test-session",
    isCurrentAppModeRun: vi.fn((run: number) => run === managed.run),
    writeProductionSessionHandle: vi.fn(),
    currentProductionProjection: () => undefined,
    renderCurrent: vi.fn(),
    nleSyncOwnerRenewal: vi.fn(),
    sendAppModeLifecycle: vi.fn(),
    observeManagedSerialTerminal: vi.fn(() => false),
    completeAppModeLifecycle,
    failAppModeLifecycle,
  };
  const known: Record<string, unknown> = {
    sequenceCoordinator: { send },
    comfyPromptHistoryClient: {
      read,
      readSavedVideos: vi.fn(() => new Promise<never>(() => undefined)),
    },
    productionActions: { send: vi.fn() },
    productionDestinations: createProductionDestinationStore(),
    appModeController: { activeWorkflow: () => ({}) },
    pageRegistry: { register: vi.fn() },
    appModeLifecycle: { invalidate: vi.fn() },
    productionProposalDispatcher: {
      advanceProjection: vi.fn(),
      bind: vi.fn(),
      captureCurrent: vi.fn(),
      clearCurrentSource: vi.fn(),
      observe: vi.fn(),
      refreshProjection: vi.fn(),
      resetAll: vi.fn(),
    },
  };
  const deps = new Proxy(known, {
    get(target, key) {
      if (typeof key === "string" && !(key in target))
        throw new Error(`the follow touched an unexpected dependency: ${key}`);
      return Reflect.get(target, key);
    },
  });
  const runtime = { session, actions, deps } as unknown as ShellRuntime;
  const correlation = createAppModeCorrelation(runtime);
  const follow = createManagedReconnectFollow(runtime);
  Object.assign(
    actions,
    correlation,
    createManagedArtifactAwait(runtime),
    follow,
  );
  const closes = () =>
    send.mock.calls.filter((call) => call[1] === "close_managed_run");
  const interruptHost = () => {
    session.state = {
      status: "host_unavailable",
      phase: "lost",
      priorStatus: "working",
      prior: working,
    };
  };
  const reconnect = () => {
    interruptHost();
    correlation.observeHostAvailability({
      phase: "available",
      previous: "reconnecting",
    });
  };
  return {
    session,
    managed,
    send,
    read,
    shell: actions as unknown as ShellRuntime["actions"],
    isCurrent: actions.isCurrentAppModeRun,
    correlation,
    follow,
    closes,
    interruptHost,
    reconnect,
    working,
    completeAppModeLifecycle,
    failAppModeLifecycle,
  };
}

type Harness = ReturnType<typeof harness>;

async function flush(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function deferred() {
  let resolve!: (value: ComfyPromptHistoryDisposition) => void;
  const promise = new Promise<ComfyPromptHistoryDisposition>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("M26-105 managed run follow after a host reconnect", () => {
  it("T1 delivers a prompt that finished in the gap once, through the ordinary close", async () => {
    const h = harness(
      [
        coordinatorResult("current", "running"),
        coordinatorResult("verification_pending", "running"),
      ],
      ["not_yet_observed", "succeeded"],
    );
    h.reconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.closes()).toHaveLength(0);
    await flush(500);
    await h.managed.transition;

    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.read.mock.calls[1]?.[0]).toBe(PROMPT);
    expect(h.closes()).toHaveLength(1);
    expect(h.closes()[0]?.[2]).toMatchObject({
      queue_prompt_id: PROMPT,
      kind: "success",
      artifact: null,
    });
    expect(h.session.state).toMatchObject({
      status: "working",
      phase: "verifying_output",
    });
  });

  it.each([
    ["failed", "error", "execution_failed"],
    ["interrupted", "interrupted", "execution_interrupted"],
  ] as const)(
    "T2 delivers a %s row as the %s terminal the socket would carry",
    async (disposition, kind, code) => {
      const h = harness(
        [
          coordinatorResult("current", "running"),
          coordinatorResult(disposition, "running"),
        ],
        [disposition],
      );
      h.reconnect();
      await flush();
      await h.managed.transition;

      expect(h.closes()).toHaveLength(1);
      expect(h.closes()[0]?.[2]).toMatchObject({ kind, artifact: null });
      expect(h.session.state).toMatchObject({
        status: "error",
        code,
        recovery: "retry",
      });
      expect(h.failAppModeLifecycle).toHaveBeenCalledWith(7, code, "retry");
    },
  );

  it("T3 dispatches through the same three observers as a socket terminal, in the same order", async () => {
    const order = async (own: boolean) => {
      const h = harness([coordinatorResult("running", "running")], []);
      const seen: string[] = [];
      h.shell.observeManagedSerialTerminal = () => {
        seen.push("serial");
        return false;
      };
      const consume = h.shell.consumeManagedTerminal;
      h.shell.consumeManagedTerminal = (event) => {
        seen.push("consume");
        return consume(event);
      };
      const execution = h.shell.observeAppModeExecutionTerminal;
      h.shell.observeAppModeExecutionTerminal = (event) => {
        seen.push("execution");
        execution(event);
      };
      h.follow.deliverExecutionTerminal({
        promptId: own ? PROMPT : "prompt.foreign",
        kind: "success",
      });
      await h.managed.transition;
      return seen;
    };
    expect(await order(true)).toEqual(["serial", "consume"]);
    expect(await order(false)).toEqual(["serial", "consume", "execution"]);
  });

  it("T3 the follow's own delivery takes the same road as a direct dispatch", async () => {
    const seen: string[] = [];
    const h = harness(
      [
        coordinatorResult("current", "running"),
        coordinatorResult("verification_pending", "running"),
      ],
      ["succeeded"],
    );
    const consume = h.shell.consumeManagedTerminal;
    h.shell.observeManagedSerialTerminal = () => {
      seen.push("serial");
      return false;
    };
    h.shell.consumeManagedTerminal = (event) => {
      seen.push("consume");
      return consume(event);
    };
    h.reconnect();
    await flush();
    await h.managed.transition;
    expect(seen).toEqual(["serial", "consume"]);
  });

  it("T4 stops after exactly 12 reads on the schedule and leaves the run as it was", async () => {
    const h = harness(
      [coordinatorResult("current", "running")],
      ["not_yet_observed"],
    );
    h.reconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(1);
    await flush(499);
    expect(h.read).toHaveBeenCalledTimes(1);
    await flush(1);
    expect(h.read).toHaveBeenCalledTimes(2);
    const rest = [
      1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000, 30_000,
      30_000,
    ];
    for (const [index, delay] of rest.entries()) {
      await flush(delay - 1);
      expect(h.read).toHaveBeenCalledTimes(index + 2);
      await flush(1);
      expect(h.read).toHaveBeenCalledTimes(index + 3);
    }
    await flush(600_000);
    expect(h.read).toHaveBeenCalledTimes(12);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.closes()).toHaveLength(0);
    expect(h.session.state).toMatchObject({
      status: "working",
      phase: "generating",
    });
    expect(h.session.activeManagedRun).toBe(h.managed);
  });

  it("T5 a socket terminal that wins the race is the only close", async () => {
    const inFlight = deferred();
    const h = harness(
      [
        coordinatorResult("current", "running"),
        coordinatorResult("verification_pending", "running"),
      ],
      [inFlight.promise],
    );
    h.reconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(1);

    h.correlation.consumeManagedTerminal({ promptId: PROMPT, kind: "success" });
    await h.managed.transition;
    inFlight.resolve("succeeded");
    await flush(200_000);

    expect(h.closes()).toHaveLength(1);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("T6 a terminal already on its way blocks a read and a delivery", async () => {
    const before = harness(
      [coordinatorResult("current", "running")],
      ["succeeded"],
    );
    before.managed.pendingTerminals.set(PROMPT, "success");
    before.reconnect();
    await flush(10_000);
    expect(before.read).not.toHaveBeenCalled();
    expect(before.closes()).toHaveLength(0);

    const during = harness([coordinatorResult("current", "running")], []);
    during.read.mockImplementation(async () => {
      during.managed.pendingTerminals.set(PROMPT, "success");
      return { disposition: "succeeded" as const };
    });
    during.reconnect();
    await flush(10_000);
    expect(during.read).toHaveBeenCalledTimes(1);
    expect(during.closes()).toHaveLength(0);
  });

  it("T7 reads nothing while the host is interrupted and runs one series at a time", async () => {
    const h = harness(
      [coordinatorResult("current", "running")],
      ["not_yet_observed"],
    );
    h.reconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(1);

    h.interruptHost();
    await flush(500);
    expect(h.read).toHaveBeenCalledTimes(1);
    h.session.state = h.working;
    await flush(1_000);
    expect(h.read).toHaveBeenCalledTimes(2);

    h.follow.followManagedRunAfterReconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(3);
    await flush(500);
    expect(h.read).toHaveBeenCalledTimes(4);
  });

  const stops: ReadonlyArray<readonly [string, (h: Harness) => void]> = [
    [
      "the extension is disposed",
      (h) => {
        h.follow.stopManagedReconnectFollow();
      },
    ],
    [
      "the run completed",
      (h) => {
        h.managed.completed = true;
      },
    ],
    [
      "the run was cancelled or released",
      (h) => {
        h.session.activeManagedRun = undefined;
      },
    ],
    [
      "another run replaced it",
      (h) => {
        h.session.activeManagedRun = { ...h.managed } as ActiveManagedRun;
      },
    ],
    [
      "the run is no longer current",
      (h) => {
        h.isCurrent.mockReturnValue(false);
      },
    ],
  ];

  it("T7 a host drop while a read is in flight delivers nothing; the next attempt delivers once", async () => {
    const inFlight = deferred();
    const h = harness(
      [
        coordinatorResult("current", "running"),
        coordinatorResult("verification_pending", "running"),
      ],
      [inFlight.promise, "succeeded"],
    );
    h.reconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(1);

    h.interruptHost();
    inFlight.resolve("succeeded");
    await flush();
    expect(h.closes()).toHaveLength(0);

    h.session.state = h.working;
    await flush(500);
    await h.managed.transition;
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.closes()).toHaveLength(1);
  });

  it.each(stops)("T8 stops when %s", async (_name, stop) => {
    const h = harness(
      [coordinatorResult("current", "running")],
      ["not_yet_observed"],
    );
    h.reconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(1);
    stop(h);
    await flush(200_000);
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.closes()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("T8 a stop leaves no timer behind at once, and a start without a prompt does nothing", async () => {
    const h = harness(
      [coordinatorResult("current", "running")],
      ["not_yet_observed"],
    );
    h.reconnect();
    await flush();
    h.follow.stopManagedReconnectFollow();
    expect(vi.getTimerCount()).toBe(0);

    const idle = harness([], ["succeeded"]);
    idle.managed.modelPromptId = undefined;
    idle.follow.followManagedRunAfterReconnect();
    idle.session.activeManagedRun = undefined;
    idle.follow.followManagedRunAfterReconnect();
    await flush(10_000);
    expect(idle.read).not.toHaveBeenCalled();
  });

  it.each([
    ["unreachable", new ComfyPromptHistoryError("history_unavailable", 0)],
    ["a 503", new ComfyPromptHistoryError("history_route_rejected", 503)],
  ] as const)("T9 retries %s inside the schedule", async (_name, error) => {
    const h = harness(
      [
        coordinatorResult("current", "running"),
        coordinatorResult("verification_pending", "running"),
      ],
      [error, error, "succeeded"],
    );
    h.reconnect();
    await flush(1_500);
    await h.managed.transition;
    expect(h.read).toHaveBeenCalledTimes(3);
    expect(h.closes()).toHaveLength(1);
  });

  it.each([
    ["a 404", new ComfyPromptHistoryError("history_route_rejected", 404)],
    ["a malformed row", new ComfyPromptHistoryError("history_malformed", 422)],
    ["a foreign row", new ComfyPromptHistoryError("history_foreign", 409)],
    ["an oversized row", new ComfyPromptHistoryError("history_oversized", 413)],
  ] as const)(
    "T9 ends the series at %s and leaves the run alone",
    async (_name, error) => {
      const h = harness(
        [coordinatorResult("current", "running")],
        [error, "succeeded"],
      );
      h.reconnect();
      await flush(200_000);
      expect(h.read).toHaveBeenCalledTimes(1);
      expect(h.closes()).toHaveLength(0);
      expect(h.session.state).toMatchObject({
        status: "working",
        phase: "generating",
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("T10 drops a read that returns after the stop", async () => {
    const inFlight = deferred();
    const h = harness(
      [coordinatorResult("current", "running")],
      [inFlight.promise],
    );
    h.reconnect();
    await flush();
    expect(h.read).toHaveBeenCalledTimes(1);
    h.follow.stopManagedReconnectFollow();
    inFlight.resolve("succeeded");
    await flush(200_000);
    expect(h.closes()).toHaveLength(0);
    expect(h.session.state).toMatchObject({ status: "working" });
  });

  it("T11 a reconnect while the prompt still runs does nothing; the socket terminal closes once", async () => {
    const h = harness(
      [
        coordinatorResult("current", "running"),
        coordinatorResult("verification_pending", "running"),
      ],
      ["not_yet_observed"],
    );
    h.reconnect();
    await flush(700);
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.closes()).toHaveLength(0);
    expect(h.session.state).toMatchObject({
      status: "working",
      phase: "generating",
    });

    h.correlation.consumeManagedTerminal({ promptId: PROMPT, kind: "success" });
    await h.managed.transition;
    await flush(200_000);

    expect(h.closes()).toHaveLength(1);
    expect(h.read).toHaveBeenCalledTimes(2);
  });
});
