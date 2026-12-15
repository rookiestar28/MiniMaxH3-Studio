import { describe, expect, it, vi } from "vitest";

import {
  configuredGraphOf,
  currentRootGraph,
  probeApiEventTarget,
  probeExtensionRegistrar,
  probeFetchApi,
  probeGraph,
  probeGraphSerializer,
  probeGraphSwapSource,
  probeSidebarTabManager,
} from "../src/host/hostSeams";

describe("typed host seam probes", () => {
  it("binds callable members to their host owners", async () => {
    const hostApi = {
      marker: "bound",
      fetchApi(this: { marker: string }) {
        return Promise.resolve(this.marker);
      },
    };
    const result = probeFetchApi(hostApi);
    expect(result.status).toBe("ready");
    if (result.status === "ready")
      await expect(result.value.call({ marker: "ignored" })).resolves.toBe(
        "bound",
      );

    const registerExtension = vi.fn();
    const registrar = probeExtensionRegistrar({ registerExtension });
    expect(registrar.status).toBe("ready");
    if (registrar.status === "ready") registrar.value({ name: "fixture" });
    expect(registerExtension).toHaveBeenCalledWith({ name: "fixture" });
  });

  it("returns closed named refusals for absent or throwing graph seams", () => {
    expect(probeGraph({})).toEqual({
      status: "unavailable",
      reason: "graph_unavailable",
    });
    expect(
      probeGraph({
        get graph() {
          throw new Error("private host detail");
        },
      }),
    ).toEqual({ status: "unavailable", reason: "graph_unreadable" });
    expect(probeGraphSerializer({ graph: {} })).toEqual({
      status: "unavailable",
      reason: "graph_serialize_unavailable",
    });
    expect(probeApiEventTarget({})).toEqual({
      status: "unavailable",
      reason: "api_event_target_unavailable",
    });
  });

  it("admits documented sidebar registration without undocumented helpers", () => {
    const registerSidebarTab = vi.fn();
    const result = probeSidebarTabManager({
      extensionManager: { registerSidebarTab },
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.value.enumerate).toBeUndefined();
    expect(result.value.unregister).toBeUndefined();
    result.value.register({
      id: "fixture",
      title: "Fixture",
      tooltip: "Fixture",
      icon: "fixture",
      type: "custom",
      render() {},
      destroy() {},
    });
    expect(registerSidebarTab).toHaveBeenCalledOnce();
  });
});

describe("root graph, configure context and swap-source probes", () => {
  it("reads the root graph by member presence, quietest accessor first", () => {
    const shown = { marker: "shown" };
    const alias = { marker: "alias" };
    const legacy = { marker: "legacy" };
    const reads: string[] = [];
    // The three shapes frontends 1.57.1 through 1.61.7 can have: all three names, the 1.57 names
    // without a quiet accessor, and the single `graph` an older frontend has.
    const all = probeGraph({
      get rootGraphOrUndefined() {
        reads.push("rootGraphOrUndefined");
        return shown;
      },
      get rootGraph() {
        reads.push("rootGraph");
        return alias;
      },
      get graph() {
        reads.push("graph");
        return legacy;
      },
    });
    expect(all).toEqual({ status: "ready", value: shown });
    // `rootGraph` logs a console error on the host before its graph exists, so it is never touched
    // when the quiet accessor is there, and neither is the deprecated alias.
    expect(reads).toEqual(["rootGraphOrUndefined"]);
    expect(probeGraph({ rootGraph: alias, graph: legacy })).toEqual({
      status: "ready",
      value: alias,
    });
    expect(probeGraph({ graph: legacy })).toEqual({
      status: "ready",
      value: legacy,
    });
  });

  it("answers unavailable before the host has a graph and never falls through to a louder alias", () => {
    const reads: string[] = [];
    const early = probeGraph({
      get rootGraphOrUndefined() {
        reads.push("rootGraphOrUndefined");
        return undefined;
      },
      get rootGraph() {
        reads.push("rootGraph");
        throw new Error("the host logs and throws before init");
      },
      get graph() {
        reads.push("graph");
        return undefined;
      },
    });
    expect(early).toEqual({
      status: "unavailable",
      reason: "graph_unavailable",
    });
    expect(reads).toEqual(["rootGraphOrUndefined"]);
    expect(
      probeGraph({
        get rootGraphOrUndefined(): unknown {
          throw new Error("private host detail");
        },
      }),
    ).toEqual({ status: "unavailable", reason: "graph_unreadable" });
  });

  it("names the root graph by identity, or nothing", () => {
    const first = { id: "first" };
    const second = { id: "second" };
    let shown: object | undefined = first;
    const host = {
      get rootGraphOrUndefined() {
        return shown;
      },
    };
    expect(currentRootGraph(host)).toBe(first);
    shown = second;
    expect(currentRootGraph(host)).toBe(second);
    shown = undefined;
    expect(currentRootGraph(host)).toBeUndefined();
    expect(currentRootGraph({})).toBeUndefined();
    expect(
      currentRootGraph({
        get graph(): unknown {
          throw new Error("private host detail");
        },
      }),
    ).toBeUndefined();
  });

  it("reads the configured graph from the hook context by shape only", () => {
    const own = { id: "own" };
    // 1.61.6 and later pass `(graphData, missingNodeTypes, app, context)`.
    expect(configuredGraphOf([{}, [], {}, { graph: own, workflow: {} }])).toBe(
      own,
    );
    // Earlier frontends pass no fourth argument, and anything that is not an object carrying an
    // object `graph` reads as no context, which keeps the behaviour from before the context.
    expect(configuredGraphOf([{}, [], {}])).toBeUndefined();
    expect(configuredGraphOf([{}, [], {}, null])).toBeUndefined();
    expect(configuredGraphOf([{}, [], {}, "context"])).toBeUndefined();
    expect(configuredGraphOf([{}, [], {}, {}])).toBeUndefined();
    expect(configuredGraphOf([{}, [], {}, { graph: "own" }])).toBeUndefined();
    expect(configuredGraphOf([{}, [], {}, { graph: null }])).toBeUndefined();
    expect(
      configuredGraphOf([
        {},
        [],
        {},
        {
          get graph(): unknown {
            throw new Error("private host detail");
          },
        },
      ]),
    ).toBeUndefined();
  });

  it("finds the swap-event source only when the canvas element can take listeners", () => {
    const element = new EventTarget();
    expect(probeGraphSwapSource({ canvas: { canvas: element } })).toBe(element);
    // Absence is a capability, not a refusal: every shape below answers `undefined`.
    expect(probeGraphSwapSource({})).toBeUndefined();
    expect(probeGraphSwapSource({ canvas: undefined })).toBeUndefined();
    expect(probeGraphSwapSource({ canvas: null })).toBeUndefined();
    expect(probeGraphSwapSource({ canvas: "canvas" })).toBeUndefined();
    expect(probeGraphSwapSource({ canvas: {} })).toBeUndefined();
    expect(probeGraphSwapSource({ canvas: { canvas: {} } })).toBeUndefined();
    expect(
      probeGraphSwapSource({
        canvas: { canvas: { addEventListener: () => undefined } },
      }),
    ).toBeUndefined();
    expect(
      probeGraphSwapSource({
        get canvas(): unknown {
          throw new Error("private host detail");
        },
      }),
    ).toBeUndefined();
    expect(
      probeGraphSwapSource({
        canvas: {
          get canvas(): unknown {
            throw new Error("private host detail");
          },
        },
      }),
    ).toBeUndefined();
  });
});
