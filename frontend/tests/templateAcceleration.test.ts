import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  applyFastGeneration,
  authorizedRequestOf,
  bypassLightningLora,
  decideManagedGenerationAcceleration,
  fastGenerationNoticeToShow,
  fastGenerationStatusLine,
  locateLightningSwitch,
  parseManagedGenerationAcceleration,
  refreshedFastGenerationRequest,
  requestFromSetting,
  resolveFastGeneration,
  type FastGenerationOutcome,
  type FastGenerationRequest,
  type FastGenerationStatusLine,
  type ManagedGenerationAcceleration,
} from "../src/host/templateAcceleration";
import {
  TemplateSpliceError,
  subgraphDefinitions,
  widgetOrder,
  type Json,
} from "../src/host/templateGraphTopology";
import {
  GENERATION_STEPS_DEFAULT,
  type GenerationStepSettings,
} from "../src/host/generationSteps";
import { findContextRepositoryRoot } from "./support/findContextRepositoryRoot";
import {
  SYNTHETIC_WIDGET_ORDER,
  cloneGraph,
  flatLightningGraph,
  subgraphLightningGraph,
  syntheticInnerNode,
  topNode,
} from "./support/lightningSwitchFixture";
import { restoreWidgets } from "./support/widgetRestoreModels";

// The write targets are the two values the template itself drives its Lightning choice from: the
// Boolean that feeds both switches, and the step value the fast branch feeds the scheduler. In a
// subgraph both are linked from subgraph inputs, so the writable copy is the instance's promoted
// widget; the inner node's own widget is overridden by that link and must never be the target.

const widgetsOf = (node: Json): unknown[] => node.widgets_values as unknown[];

describe("locateLightningSwitch: by structure, never by node id", () => {
  it("finds the top-level structure and targets the nodes' own widgets", () => {
    const { workflow, ids } = flatLightningGraph();
    expect(locateLightningSwitch(workflow)).toEqual({
      scope: "top_level",
      boolean: { via: "node", nodeId: ids.boolean, index: 0 },
      steps: { via: "node", nodeId: ids.fastInt, index: 0 },
    });
  });

  it("finds the same structure under other node ids", () => {
    const a = flatLightningGraph(500);
    const b = flatLightningGraph(9100);
    expect(locateLightningSwitch(a.workflow)).toMatchObject({
      boolean: { nodeId: a.ids.boolean },
    });
    expect(locateLightningSwitch(b.workflow)).toMatchObject({
      boolean: { nodeId: b.ids.boolean },
      steps: { nodeId: b.ids.fastInt },
    });
  });

  it("follows a subgraph input to the instance's promoted widget", () => {
    const graph = subgraphLightningGraph();
    expect(locateLightningSwitch(graph.workflow)).toEqual({
      scope: "subgraph",
      boolean: {
        via: "promoted",
        nodeId: graph.instanceId,
        index: graph.toggleIndex,
      },
      steps: {
        via: "promoted",
        nodeId: graph.instanceId,
        index: graph.stepsIndex,
      },
    });
    // The indexes are positions in `widgetOrder`, which skips the IMAGE input listed first.
    expect(graph.toggleIndex).toBe(
      widgetOrder(subgraphDefinitions(graph.workflow)[0]!).indexOf(
        "fast_toggle",
      ),
    );
    expect(graph.toggleIndex).toBe(2);
    expect(graph.stepsIndex).toBe(4);
  });

  it("uses the node's own widget in a subgraph whose inputs are not linked", () => {
    const graph = subgraphLightningGraph();
    // Unlink the two subgraph inputs: the inner widgets are then what the run reads.
    const definition = subgraphDefinitions(graph.workflow)[0]!;
    definition.links = (definition.links as Json[]).filter(
      (link) => link.origin_id !== -10,
    );
    for (const input of definition.inputs as Json[]) input.linkIds = [];
    for (const node of definition.nodes as Json[])
      for (const input of (node.inputs as Json[]) ?? [])
        if (input.name === "value") input.link = null;
    expect(locateLightningSwitch(graph.workflow)).toEqual({
      scope: "subgraph",
      boolean: { via: "node", nodeId: graph.ids.boolean, index: 0 },
      steps: { via: "node", nodeId: graph.ids.fastInt, index: 0 },
    });
  });

  it("answers no structure when there is none", () => {
    const graph = flatLightningGraph();
    graph.workflow.nodes = (graph.workflow.nodes as Json[]).filter(
      (node) => node.type !== "PrimitiveBoolean",
    );
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
    expect(
      locateLightningSwitch({ nodes: [], links: [], version: 0.4 }),
    ).toBeUndefined();
    // A graph that is not a graph is a refusal to locate, not a crash.
    expect(locateLightningSwitch({})).toBeUndefined();
  });

  it("answers no structure when only one switch is fed", () => {
    const graph = flatLightningGraph();
    // Cut the Boolean from the steps switch: it now feeds exactly one switch.
    const stepsSwitch = topNode(graph.workflow, graph.ids.stepsSwitch);
    const switchInput = (stepsSwitch.inputs as Json[]).find(
      (input) => input.name === "switch",
    )!;
    const cut = switchInput.link;
    switchInput.link = null;
    graph.workflow.links = (graph.workflow.links as unknown[][]).filter(
      (link) => link[0] !== cut,
    );
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
  });

  it("answers no structure when the model switch does not take its on_true branch from a LoRA loader", () => {
    const graph = flatLightningGraph();
    topNode(graph.workflow, graph.ids.lora).type = "SomethingElse";
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
  });

  it("answers no structure when the steps switch does not reach a scheduler's steps", () => {
    const graph = flatLightningGraph();
    topNode(graph.workflow, graph.ids.scheduler).type = "SomethingElse";
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
  });

  it("answers no structure for two structures at the top level", () => {
    expect(
      locateLightningSwitch(flatLightningGraph(500, 2).workflow),
    ).toBeUndefined();
  });

  it("answers no structure for one structure at the top level and one in a subgraph", () => {
    const graph = subgraphLightningGraph();
    const flat = flatLightningGraph(500);
    (graph.workflow.nodes as Json[]).push(...(flat.workflow.nodes as Json[]));
    (graph.workflow.links as unknown[]).push(
      ...(flat.workflow.links as unknown[]),
    );
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
  });

  it("answers no structure for a subgraph with two instances", () => {
    const graph = subgraphLightningGraph();
    (graph.workflow.nodes as Json[]).push({
      ...cloneGraph(topNode(graph.workflow, graph.instanceId)),
      id: graph.instanceId + 1,
    });
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
  });

  it("answers no structure for a linked input with no promoted widget", () => {
    // The instance carries fewer widget values than `widgetOrder` lists: nothing to write.
    const short = subgraphLightningGraph();
    topNode(short.workflow, short.instanceId).widgets_values = [
      "a synthetic prompt",
      1344,
    ];
    expect(locateLightningSwitch(short.workflow)).toBeUndefined();

    // The definition has no instance on the graph at all.
    const orphan = subgraphLightningGraph();
    orphan.workflow.nodes = [];
    expect(locateLightningSwitch(orphan.workflow)).toBeUndefined();

    // The link comes from a subgraph input the definition does not list.
    const unlisted = subgraphLightningGraph();
    const definition = subgraphDefinitions(unlisted.workflow)[0]!;
    const links = definition.links as Json[];
    for (const link of links) if (link.origin_id === -10) link.origin_slot = 99;
    expect(locateLightningSwitch(unlisted.workflow)).toBeUndefined();
  });

  it("answers no structure when a target's value is linked from something other than a subgraph input", () => {
    // Top level: the Boolean's `value` input is linked from another node. There is no promoted
    // widget to write, and writing the node's own widget would change nothing the run reads.
    const flat = flatLightningGraph();
    (topNode(flat.workflow, flat.ids.boolean).inputs as Json[]).push({
      name: "value",
      type: "BOOLEAN",
      widget: { name: "value" },
      link: 99,
    });
    (flat.workflow.links as unknown[]).push([
      99,
      flat.ids.loader,
      0,
      flat.ids.boolean,
      0,
      "BOOLEAN",
    ]);
    expect(locateLightningSwitch(flat.workflow)).toBeUndefined();

    // In a subgraph: the link now comes from an inner node, not from the definition's input node.
    const graph = subgraphLightningGraph();
    const definition = subgraphDefinitions(graph.workflow)[0]!;
    for (const link of definition.links as Json[])
      if (link.origin_id === -10) link.origin_id = graph.ids.fullInt;
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
  });

  it("does not change the graph it reads", () => {
    for (const graph of [flatLightningGraph(), subgraphLightningGraph()]) {
      const before = cloneGraph(graph.workflow);
      locateLightningSwitch(graph.workflow);
      expect(graph.workflow).toEqual(before);
    }
  });
});

describe("applyFastGeneration: writes the Boolean and the step value, and nothing else", () => {
  it("turns the top-level structure on at the requested steps", () => {
    const { workflow, ids } = flatLightningGraph();
    const before = cloneGraph(workflow);
    expect(applyFastGeneration(workflow, { enabled: true, steps: 6 })).toEqual({
      applied: true,
    });
    expect(widgetsOf(topNode(workflow, ids.boolean))).toEqual([true]);
    // The fast int keeps its second widget value (the control-after-generate word).
    expect(widgetsOf(topNode(workflow, ids.fastInt))).toEqual([6, "fixed"]);

    // Put the two values back and the graph is byte-for-byte what it was: no other write happened.
    topNode(workflow, ids.boolean).widgets_values = [false];
    topNode(workflow, ids.fastInt).widgets_values = [6, "fixed"];
    expect(workflow).toEqual(before);
  });

  it("uses the step count it is given", () => {
    for (const steps of [1, 4, 8]) {
      const { workflow, ids } = flatLightningGraph();
      applyFastGeneration(workflow, { enabled: true, steps });
      expect(widgetsOf(topNode(workflow, ids.fastInt))[0]).toBe(steps);
    }
  });

  it("turns the Boolean off and writes the normal-mode count, leaving the fast value", () => {
    const { workflow, ids } = flatLightningGraph(500, 1, true);
    topNode(workflow, ids.boolean).widgets_values = [true];
    const before = cloneGraph(workflow);
    expect(
      applyFastGeneration(workflow, { enabled: false, steps: 33 }),
    ).toEqual({ applied: true });
    expect(widgetsOf(topNode(workflow, ids.boolean))).toEqual([false]);
    expect(widgetsOf(topNode(workflow, ids.fullInt))).toEqual([33, "fixed"]);
    expect(topNode(workflow, ids.fullInt).widgets_values_named).toEqual({
      value: 33,
      fixed: "fixed",
    });

    // Put the values back and the graph is what it was: no other write happened.
    topNode(workflow, ids.boolean).widgets_values = [true];
    topNode(workflow, ids.boolean).widgets_values_named = { value: false };
    topNode(workflow, ids.fullInt).widgets_values = [20, "fixed"];
    topNode(workflow, ids.fullInt).widgets_values_named = {
      value: 20,
      fixed: "fixed",
    };
    expect(workflow).toEqual(before);
  });

  it("writes the instance's promoted widgets in a subgraph and never the inner nodes", () => {
    const graph = subgraphLightningGraph();
    const before = cloneGraph(graph.workflow);
    const beforeValues = widgetsOf(topNode(before, graph.instanceId));
    const instance = topNode(graph.workflow, graph.instanceId);
    const oldArray = instance.widgets_values;

    expect(
      applyFastGeneration(graph.workflow, { enabled: true, steps: 6 }),
    ).toEqual({ applied: true });

    const after = widgetsOf(instance);
    expect(after[graph.toggleIndex]).toBe(true);
    expect(after[graph.stepsIndex]).toBe(6);
    // The pattern copies the array and changes the two indexes: the array the template loaded is untouched.
    expect(after).not.toBe(oldArray);
    expect(oldArray).toEqual(beforeValues);
    // Every other promoted value is as it was.
    after.forEach((value, index) => {
      if (index !== graph.toggleIndex && index !== graph.stepsIndex)
        expect(value).toEqual(beforeValues[index]);
    });
    // The inner nodes, which the links override, are not written.
    for (const id of [graph.ids.boolean, graph.ids.fastInt])
      expect(syntheticInnerNode(graph.workflow, id)).toEqual(
        syntheticInnerNode(before, id),
      );
    // Nothing outside the one instance array changed.
    instance.widgets_values = beforeValues;
    expect(graph.workflow).toEqual(before);
  });

  it("writes the normal-mode count into the inner node when off in a subgraph", () => {
    const graph = subgraphLightningGraph(700, 900, true);
    const instance = topNode(graph.workflow, graph.instanceId);
    (instance.widgets_values as unknown[])[graph.toggleIndex] = true;
    const before = cloneGraph(graph.workflow);
    const stepsBefore = widgetsOf(instance)[graph.stepsIndex];

    expect(
      applyFastGeneration(graph.workflow, { enabled: false, steps: 33 }),
    ).toEqual({ applied: true });

    expect(widgetsOf(instance)[graph.toggleIndex]).toBe(false);
    expect(widgetsOf(instance)[graph.stepsIndex]).toBe(stepsBefore);
    const full = syntheticInnerNode(graph.workflow, graph.ids.fullInt);
    expect(widgetsOf(full)).toEqual([33, "fixed"]);
    expect(full.widgets_values_named).toEqual({ value: 33, fixed: "fixed" });
    // Only the instance's Boolean and that inner value changed.
    const restored = syntheticInnerNode(before, graph.ids.fullInt);
    full.widgets_values = restored.widgets_values;
    full.widgets_values_named = restored.widgets_values_named;
    instance.widgets_values = topNode(before, graph.instanceId).widgets_values;
    instance.widgets_values_named = topNode(
      before,
      graph.instanceId,
    ).widgets_values_named;
    expect(graph.workflow).toEqual(before);
  });

  it("writes the Boolean only when it is given no count", () => {
    for (const enabled of [true, false]) {
      const { workflow, ids } = flatLightningGraph();
      expect(applyFastGeneration(workflow, { enabled })).toEqual({
        applied: true,
      });
      expect(widgetsOf(topNode(workflow, ids.boolean))).toEqual([enabled]);
      expect(widgetsOf(topNode(workflow, ids.fastInt))).toEqual([6, "fixed"]);
      expect(widgetsOf(topNode(workflow, ids.fullInt))).toEqual([20, "fixed"]);
    }
  });

  it("says so when the graph has no place for the normal-mode count", () => {
    const { workflow, ids } = flatLightningGraph();
    topNode(workflow, ids.fullInt).type = "PrimitiveFloat";
    expect(
      applyFastGeneration(workflow, { enabled: false, steps: 33 }),
    ).toEqual({ applied: true, countUnwritten: true });
    expect(widgetsOf(topNode(workflow, ids.fullInt))).toEqual([20, "fixed"]);
    // The accelerated count has its own place, so a lightning write is whole.
    expect(applyFastGeneration(workflow, { enabled: true, steps: 7 })).toEqual({
      applied: true,
    });
  });

  // An inner node is shared by every instance of its definition.
  it.each([
    [
      "a second instance",
      (workflow: Json, instanceId: number) => {
        (workflow.nodes as Json[]).push({
          ...cloneGraph(topNode(workflow, instanceId)),
          id: instanceId + 1,
        });
      },
    ],
    [
      "an instance inside another definition",
      (workflow: Json, instanceId: number) => {
        const { subgraphs } = workflow.definitions as { subgraphs: Json[] };
        subgraphs.push({
          id: "synthetic-outer",
          inputs: [],
          outputs: [],
          nodes: [cloneGraph(topNode(workflow, instanceId))],
          links: [],
        });
      },
    ],
    [
      "no top-level instance",
      (workflow: Json) => {
        workflow.nodes = [];
      },
    ],
  ] as const)("writes nothing into a definition with %s", (_title, change) => {
    const graph = subgraphLightningGraph();
    change(graph.workflow, graph.instanceId);
    const before = cloneGraph(graph.workflow);
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
    for (const enabled of [true, false])
      expect(
        applyFastGeneration(graph.workflow, { enabled, steps: 7 }),
      ).toEqual({ applied: false });
    expect(graph.workflow).toEqual(before);
  });

  it("never touches the scheduler, the switches, the LoRA loader or the full-steps value", () => {
    const { workflow, ids } = flatLightningGraph();
    const watched = [
      ids.scheduler,
      ids.modelSwitch,
      ids.stepsSwitch,
      ids.lora,
      ids.fullInt,
      ids.loader,
      ids.guider,
    ];
    const before = watched.map((id) => cloneGraph(topNode(workflow, id)));
    applyFastGeneration(workflow, { enabled: true, steps: 8 });
    expect(watched.map((id) => topNode(workflow, id))).toEqual(before);
  });

  it("keeps the name-indexed mirror aligned with the positional array", () => {
    const flat = flatLightningGraph(500, 1, true);
    applyFastGeneration(flat.workflow, { enabled: true, steps: 5 });
    expect(topNode(flat.workflow, flat.ids.boolean)).toMatchObject({
      widgets_values: [true],
      widgets_values_named: { value: true },
    });
    expect(topNode(flat.workflow, flat.ids.fastInt)).toMatchObject({
      widgets_values: [5, "fixed"],
      widgets_values_named: { value: 5, fixed: "fixed" },
    });
    // The full-steps value and its mirror stay as the template has them.
    expect(topNode(flat.workflow, flat.ids.fullInt)).toMatchObject({
      widgets_values: [20, "fixed"],
      widgets_values_named: { value: 20, fixed: "fixed" },
    });

    const graph = subgraphLightningGraph(700, 900, true);
    const instance = topNode(graph.workflow, graph.instanceId);
    const mirrorBefore = cloneGraph(instance.widgets_values_named as Json);
    applyFastGeneration(graph.workflow, { enabled: true, steps: 5 });
    expect(instance.widgets_values_named).toEqual({
      ...mirrorBefore,
      fast_toggle: true,
      fast_steps: 5,
    });
    expect(widgetsOf(instance)[graph.toggleIndex]).toBe(true);
    expect(widgetsOf(instance)[graph.stepsIndex]).toBe(5);
  });

  it("keeps every widget of a reordered promoted instance when the host restores names first", () => {
    // The instance's positional values follow an older promoted order than the definition's:
    // `size` and `fast_toggle` have traded places. The named map is complete and correct.
    const graph = subgraphLightningGraph(700, 900, true);
    const instance = topNode(graph.workflow, graph.instanceId);
    const intended = { ...(instance.widgets_values_named as Json) };
    const sizeSlot = SYNTHETIC_WIDGET_ORDER.indexOf("size");
    const stale = [...widgetsOf(instance)];
    [stale[sizeSlot], stale[graph.toggleIndex]] = [
      stale[graph.toggleIndex],
      stale[sizeSlot],
    ];
    instance.widgets_values = stale;
    const disagreeingSlots = (): number[] =>
      SYNTHETIC_WIDGET_ORDER.flatMap((name, slot) =>
        widgetsOf(instance)[slot] ===
        (instance.widgets_values_named as Json)[name]
          ? []
          : [slot],
      );
    // The reordered serialization already disagrees with itself at the two traded slots.
    expect(disagreeingSlots()).toEqual([sizeSlot, graph.toggleIndex]);

    expect(
      applyFastGeneration(graph.workflow, { enabled: true, steps: 5 }),
    ).toMatchObject({ applied: true });

    // Named-first restore: every widget of the instance, not only the two written, comes back as intended.
    expect(
      restoreWidgets(instance, SYNTHETIC_WIDGET_ORDER, "named_first"),
    ).toEqual({ ...intended, fast_toggle: true, fast_steps: 5 });
    // The write lands on the definition's slots, so the toggle's slot now agrees with its named value
    // and only the traded `size` slot still holds the stale value. The write removes one disagreement
    // and adds none; what a position-based host reads at the `size` slot comes from the serialization.
    expect(disagreeingSlots()).toEqual([sizeSlot]);
  });

  it("answers no structure when a mirror lacks the name of a target", () => {
    // Writing the positional array alone would leave the mirror stale: refuse, as the asset
    // resolver does for a loader whose mirror lacks its key.
    const flat = flatLightningGraph(500, 1, true);
    delete (
      topNode(flat.workflow, flat.ids.boolean).widgets_values_named as Json
    ).value;
    const before = cloneGraph(flat.workflow);
    expect(locateLightningSwitch(flat.workflow)).toBeUndefined();
    expect(
      applyFastGeneration(flat.workflow, { enabled: true, steps: 6 }),
    ).toEqual({ applied: false });
    expect(flat.workflow).toEqual(before);

    const graph = subgraphLightningGraph(700, 900, true);
    delete (
      topNode(graph.workflow, graph.instanceId).widgets_values_named as Json
    ).fast_steps;
    expect(locateLightningSwitch(graph.workflow)).toBeUndefined();
  });

  it("writes nothing and says so when there is no structure", () => {
    const graph = flatLightningGraph(500, 2);
    const before = cloneGraph(graph.workflow);
    expect(
      applyFastGeneration(graph.workflow, { enabled: true, steps: 6 }),
    ).toEqual({ applied: false });
    expect(graph.workflow).toEqual(before);

    const short = subgraphLightningGraph();
    topNode(short.workflow, short.instanceId).widgets_values = ["x"];
    const shortBefore = cloneGraph(short.workflow);
    expect(
      applyFastGeneration(short.workflow, { enabled: false, steps: 6 }),
    ).toEqual({ applied: false });
    expect(short.workflow).toEqual(shortBefore);
  });

  it.each([1, 9, 50])("writes a step count of %i", (steps) => {
    const { workflow, ids } = flatLightningGraph();
    expect(applyFastGeneration(workflow, { enabled: true, steps })).toEqual({
      applied: true,
    });
    expect(widgetsOf(topNode(workflow, ids.fastInt))[0]).toBe(steps);
  });

  it("refuses a step count outside one to fifty before it writes anything", () => {
    for (const steps of [
      0,
      51,
      -1,
      4.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      for (const enabled of [true, false]) {
        const { workflow } = flatLightningGraph();
        const before = cloneGraph(workflow);
        let thrown: unknown;
        try {
          applyFastGeneration(workflow, { enabled, steps });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(TemplateSpliceError);
        expect((thrown as TemplateSpliceError).code).toBe(
          "invalid_fast_generation_request",
        );
        expect(workflow).toEqual(before);
      }
    }
  });
});

// The decision a route makes from one request: apply, fall back to the standard path with a notice,
// or refuse. The setting-driven single clip degrades and never blocks; a managed child authorized
// as lightning is refused instead, because its parent was fixed when it was authorized.
describe("resolveFastGeneration: apply, fall back, or refuse", () => {
  const setting = (enabled: boolean, steps = 6): FastGenerationRequest => ({
    source: "setting",
    enabled,
    lightningSteps: steps,
    normalSteps: 33,
  });
  const lightning = (steps = 6): FastGenerationRequest => ({
    source: "authorized",
    mode: "lightning",
    steps,
  });
  const standard: FastGenerationRequest = {
    source: "authorized",
    mode: "standard",
    steps: 20,
  };
  const withoutStructure = () => {
    const graph = flatLightningGraph();
    graph.workflow.nodes = (graph.workflow.nodes as Json[]).filter(
      (node) => node.type !== "PrimitiveBoolean",
    );
    return graph;
  };

  it("applies the setting when the structure is there and the turbo file resolves", () => {
    for (const graph of [flatLightningGraph(), subgraphLightningGraph()]) {
      const resolution = resolveFastGeneration(
        graph.workflow,
        setting(true),
        true,
      );
      expect(resolution).toEqual({
        kind: "outcome",
        outcome: { mode: "lightning", steps: 6 },
      });
      const location = locateLightningSwitch(graph.workflow)!;
      const holder = topNode(graph.workflow, Number(location.boolean.nodeId));
      expect(widgetsOf(holder)[location.boolean.index]).toBe(true);
    }
  });

  it("takes the standard path with a notice when the turbo file does not resolve", () => {
    const graph = flatLightningGraph();
    topNode(graph.workflow, graph.ids.boolean).widgets_values = [true];
    expect(resolveFastGeneration(graph.workflow, setting(true), false)).toEqual(
      {
        kind: "outcome",
        outcome: { mode: "standard", notice: "fast_generation_lora_missing" },
      },
    );
    expect(widgetsOf(topNode(graph.workflow, graph.ids.boolean))).toEqual([
      false,
    ]);
    expect(widgetsOf(topNode(graph.workflow, graph.ids.fullInt))).toEqual([
      33,
      "fixed",
    ]);
    expect(widgetsOf(topNode(graph.workflow, graph.ids.fastInt))).toEqual([
      6,
      "fixed",
    ]);
  });

  it("falls back with a notice, writing nothing, when the template has no structure", () => {
    const graph = withoutStructure();
    const before = cloneGraph(graph.workflow);
    expect(resolveFastGeneration(graph.workflow, setting(true), true)).toEqual({
      kind: "outcome",
      outcome: { mode: "standard", notice: "fast_generation_unavailable" },
    });
    expect(graph.workflow).toEqual(before);
  });

  it("names the missing structure first when both conditions hold", () => {
    // Installing the LoRA cannot enable it on a template without the switch, so that notice leads.
    const graph = withoutStructure();
    expect(resolveFastGeneration(graph.workflow, setting(true), false)).toEqual(
      {
        kind: "outcome",
        outcome: { mode: "standard", notice: "fast_generation_unavailable" },
      },
    );
  });

  it("with the setting off sets the Boolean to false and writes the normal-mode count", () => {
    const graph = flatLightningGraph();
    topNode(graph.workflow, graph.ids.boolean).widgets_values = [true];
    topNode(graph.workflow, graph.ids.fastInt).widgets_values = [4, "fixed"];
    // Off needs neither the turbo file nor the accelerated count.
    expect(
      resolveFastGeneration(graph.workflow, setting(false, 0), false),
    ).toEqual({
      kind: "outcome",
      outcome: { mode: "standard" },
    });
    expect(widgetsOf(topNode(graph.workflow, graph.ids.boolean))).toEqual([
      false,
    ]);
    expect(widgetsOf(topNode(graph.workflow, graph.ids.fullInt))).toEqual([
      33,
      "fixed",
    ]);
    expect(widgetsOf(topNode(graph.workflow, graph.ids.fastInt))).toEqual([
      4,
      "fixed",
    ]);
  });

  it.each([
    ["no switch structure", withoutStructure],
    [
      "no place for the normal-mode count",
      () => {
        const graph = flatLightningGraph();
        topNode(graph.workflow, graph.ids.fullInt).type = "PrimitiveFloat";
        return graph;
      },
    ],
  ] as const)(
    "says the count could not be written where there is %s",
    (_title, build) => {
      for (const [request, turbo] of [
        [setting(false), true],
        [{ source: "authorized", mode: "standard", steps: 33 }, true],
      ] as const) {
        const graph = build();
        expect(resolveFastGeneration(graph.workflow, request, turbo)).toEqual({
          kind: "outcome",
          outcome: { mode: "standard", notice: "fast_generation_unavailable" },
        });
      }
    },
  );

  it("writes the count of a child authorized as standard", () => {
    const graph = subgraphLightningGraph();
    expect(
      resolveFastGeneration(
        graph.workflow,
        { source: "authorized", mode: "standard", steps: 33 },
        false,
      ),
    ).toEqual({ kind: "outcome", outcome: { mode: "standard" } });
    expect(
      widgetsOf(syntheticInnerNode(graph.workflow, graph.ids.fullInt))[0],
    ).toBe(33);
  });

  it("applies a child authorized as lightning, and refuses one the host can no longer honour", () => {
    const ok = subgraphLightningGraph();
    expect(resolveFastGeneration(ok.workflow, lightning(8), true)).toEqual({
      kind: "outcome",
      outcome: { mode: "lightning", steps: 8 },
    });
    expect(widgetsOf(topNode(ok.workflow, ok.instanceId))[ok.stepsIndex]).toBe(
      8,
    );

    const bare = withoutStructure();
    const bareBefore = cloneGraph(bare.workflow);
    expect(resolveFastGeneration(bare.workflow, lightning(), true)).toEqual({
      kind: "refused",
      reason: "no_structure",
    });
    expect(bare.workflow).toEqual(bareBefore);

    const noTurbo = flatLightningGraph();
    const turboBefore = cloneGraph(noTurbo.workflow);
    expect(resolveFastGeneration(noTurbo.workflow, lightning(), false)).toEqual(
      {
        kind: "refused",
        reason: "turbo_unresolved",
      },
    );
    expect(noTurbo.workflow).toEqual(turboBefore);
  });

  it("sets a child authorized as standard to false where it can, and writes nothing where it cannot", () => {
    // An authorized child always carries its count, so a template that cannot take it says so.
    const graph = flatLightningGraph();
    topNode(graph.workflow, graph.ids.boolean).widgets_values = [true];
    expect(resolveFastGeneration(graph.workflow, standard, false)).toEqual({
      kind: "outcome",
      outcome: { mode: "standard" },
    });
    expect(widgetsOf(topNode(graph.workflow, graph.ids.boolean))).toEqual([
      false,
    ]);

    const bare = withoutStructure();
    const before = cloneGraph(bare.workflow);
    expect(resolveFastGeneration(bare.workflow, standard, true)).toEqual({
      kind: "outcome",
      outcome: { mode: "standard", notice: "fast_generation_unavailable" },
    });
    expect(bare.workflow).toEqual(before);
  });
});

// A request is built from the stored setting only where a single clip starts. A replay refreshes a
// request that came from the setting and leaves every other request exactly as it was, so a managed
// child's authorized value survives a retry and no request is ever invented where none was made.
describe("the fast-generation status line", () => {
  const value = (fastGeneration: boolean): GenerationStepSettings => ({
    fastGeneration,
    normalSteps: 33,
    lightningSteps: { image_to_video: 7, reference_to_video: 9 },
  });
  const GROUPS = [
    ["image_to_video", 7],
    ["reference_to_video", 9],
  ] as const;

  describe.each(GROUPS)("for the %s group", (family, steps) => {
    it.each(["present", "relocated", undefined] as const)(
      // A host that could not be asked is no verdict, so an unknown status stays on.
      "is on at the group's accelerated count when the host's LoRA status is %s",
      (turbo) => {
        expect(fastGenerationStatusLine(value(true), family, turbo)).toEqual({
          kind: "on",
          steps,
        });
      },
    );
  });

  it("says unavailable, with the normal count and the closed LoRA notice, when the host has no LoRA", () => {
    expect(
      fastGenerationStatusLine(value(true), "image_to_video", "absent"),
    ).toEqual({
      kind: "unavailable",
      steps: 33,
      notice: "fast_generation_lora_missing",
    });
  });

  it.each(["present", "relocated", "absent", undefined] as const)(
    "is off at the normal count, with no notice, when the setting is off and the host's LoRA is %s",
    (turbo) => {
      expect(
        fastGenerationStatusLine(value(false), "reference_to_video", turbo),
      ).toEqual({ kind: "off", steps: 33 });
    },
  );

  describe("the notice shown with it", () => {
    const warn: FastGenerationStatusLine = {
      kind: "unavailable",
      steps: 33,
      notice: "fast_generation_lora_missing",
    };
    const lightning: FastGenerationOutcome = { mode: "lightning", steps: 6 };

    it("is the line's own notice before any run has reported", () => {
      expect(fastGenerationNoticeToShow(warn, undefined)).toBe(
        "fast_generation_lora_missing",
      );
    });

    it.each([
      { kind: "on", steps: 6 },
      { kind: "off", steps: 33 },
    ] as const)("is none for a %j line before any run", (line) => {
      expect(fastGenerationNoticeToShow(line, undefined)).toBeNull();
    });

    it("is the run's own notice once a run has reported, including the one only a run can know", () => {
      expect(
        fastGenerationNoticeToShow(
          { kind: "on", steps: 6 },
          { mode: "standard", notice: "fast_generation_unavailable" },
        ),
      ).toBe("fast_generation_unavailable");
      expect(
        fastGenerationNoticeToShow(warn, {
          mode: "standard",
          notice: "fast_generation_lora_missing",
        }),
      ).toBe("fast_generation_lora_missing");
    });

    it("is none after a run that got fast generation, and none after a standard run that carried no notice", () => {
      expect(fastGenerationNoticeToShow(warn, lightning)).toBeNull();
      expect(fastGenerationNoticeToShow(warn, { mode: "standard" })).toBeNull();
    });
  });
});

describe("building and refreshing a fast-generation request", () => {
  const stored = (
    enabled: boolean,
    image = 3,
    reference = 4,
  ): GenerationStepSettings => ({
    fastGeneration: enabled,
    normalSteps: 33,
    lightningSteps: {
      image_to_video: image,
      reference_to_video: reference,
    },
  });

  it.each([
    ["image_to_video", 7],
    ["reference_to_video", 9],
  ] as const)(
    "builds a setting request with the counts of the %s group",
    (family, steps) => {
      expect(requestFromSetting(stored(false, 7, 9), family)).toEqual({
        source: "setting",
        enabled: false,
        lightningSteps: steps,
        normalSteps: 33,
      });
    },
  );

  it("re-reads a request that came from the setting", () => {
    const stale: FastGenerationRequest = {
      source: "setting",
      enabled: true,
      lightningSteps: 6,
      normalSteps: 20,
    };
    const now = () => requestFromSetting(stored(false, 2), "image_to_video");
    expect(refreshedFastGenerationRequest(stale, now)).toEqual({
      source: "setting",
      enabled: false,
      lightningSteps: 2,
      normalSteps: 33,
    });
  });

  it("returns an authorized request untouched and never reads the setting for it", () => {
    for (const authorized of [
      { source: "authorized", mode: "lightning", steps: 4 },
      { source: "authorized", mode: "standard", steps: 20 },
    ] as const) {
      const read = vi.fn(() =>
        requestFromSetting(stored(true, 6), "image_to_video"),
      );
      expect(refreshedFastGenerationRequest(authorized, read)).toBe(authorized);
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("does not invent a request where none was made", () => {
    const read = vi.fn(() =>
      requestFromSetting(stored(true, 6), "image_to_video"),
    );
    expect(refreshedFastGenerationRequest(undefined, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});

// The three real templates (ComfyUI workflow_templates package 0.1.122) are read from the ignored
// reference corpus. Their bytes are asserted by hash first, so a changed file fails here instead of
// quietly testing something else; the test skips only when a file is absent.
const REPOSITORY_ROOT = findContextRepositoryRoot(
  dirname(fileURLToPath(import.meta.url)),
);
const LATEST_TEMPLATES = join(
  REPOSITORY_ROOT,
  "reference",
  "workflow_templates-zimage-latest",
  "templates",
);
const OLDER_TEMPLATES = join(
  REPOSITORY_ROOT,
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
);

// Re-pinned 2026-12-16 to Comfy-Org/workflow_templates b78a0d5. Since the earlier pins the
// three templates changed only in MarkdownNote text (1ae3909, ea7faae, e0f5574, ece24f0,
// eabca39) and in the R2V example prompt, which lost a dangling <Audio 1> clause (0831d6d).
const LATEST: ReadonlyArray<readonly [string, string]> = [
  [
    "video_minimax_h3_r2v",
    "b210eaffb9383503324a458091426d8ae913cf7cf8e9389e1e34053c6a2219c0", // pragma: allowlist secret -- pinned template file hash
  ],
  [
    "video_minimax_h3_t2v",
    "e8aa0281dd524fe73a45dcac92bf12d5795be2b499e11f007f773a4ed8dcaf79", // pragma: allowlist secret -- pinned template file hash
  ],
  [
    "video_minimax_h3_i2v",
    "dbe7dcf201fbc66fc48fba13fd0fe824d3cec2b074176c0fc94a986cf4ee76d9", // pragma: allowlist secret -- pinned template file hash
  ],
];
const OLDER: ReadonlyArray<readonly [string, string]> = [
  [
    "video_minimax_h3_r2v",
    "099d24eda6263854818975c7209db6f29ebfd0339936c928f12293d5ab029ffb", // pragma: allowlist secret -- pinned template file hash
  ],
  [
    "video_minimax_h3_t2v",
    "31ab33fdb053a7834cc866bd7aa08b887518fc656e4a796c89779c6b5e1786e6", // pragma: allowlist secret -- pinned template file hash
  ],
  [
    "video_minimax_h3_i2v",
    "bb71aecdd3c0b62e56eafe03acb14d1cfeabec7072eaed9cbdf473c2aaf73009", // pragma: allowlist secret -- pinned template file hash
  ],
];

function readPinned(directory: string, name: string, sha256: string): Json {
  const bytes = readFileSync(join(directory, `${name}.json`));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
  return JSON.parse(bytes.toString("utf8")) as Json;
}

describe("the managed generation acceleration: one closed entry per model group", () => {
  const image = (mode: "lightning" | "standard", steps: number) => ({
    image_to_video: { mode, steps },
  });

  it("parses both modes from 1 to 50 for either group", () => {
    for (const mode of ["lightning", "standard"] as const)
      for (const steps of [1, 8, 20, 50]) {
        expect(parseManagedGenerationAcceleration(image(mode, steps))).toEqual(
          image(mode, steps),
        );
        expect(
          parseManagedGenerationAcceleration({
            reference_to_video: { mode, steps },
          }),
        ).toEqual({ reference_to_video: { mode, steps } });
      }
  });

  it("returns one key order, whatever order the value arrived in", () => {
    // The child check compares serialized records, so the order is part of the value.
    const parsed = parseManagedGenerationAcceleration({
      reference_to_video: { steps: 30, mode: "standard" },
      image_to_video: { steps: 4, mode: "lightning" },
    });
    expect(JSON.stringify(parsed)).toBe(
      '{"image_to_video":{"mode":"lightning","steps":4},' +
        '"reference_to_video":{"mode":"standard","steps":30}}',
    );
  });

  it("refuses every other shape whole, with no coercion", () => {
    const entry = { mode: "lightning", steps: 6 };
    const refused: unknown[] = [
      undefined,
      null,
      "standard",
      [],
      {},
      // The single value this record replaced: no group, and no count on standard.
      { mode: "standard" },
      { mode: "lightning", steps: 6 },
      { text_to_video: entry },
      { image_to_video: entry, extra: 1 },
      { image_to_video: entry, reference_to_video: undefined },
      { image_to_video: null },
      { image_to_video: { mode: "standard" } },
      { image_to_video: { mode: "lightning", steps: 0 } },
      { image_to_video: { mode: "standard", steps: 51 } },
      { image_to_video: { mode: "lightning", steps: 6.5 } },
      { image_to_video: { mode: "lightning", steps: "6" } },
      { image_to_video: { mode: "lightning", steps: true } },
      { image_to_video: { mode: "lightning", steps: 6, extra: 1 } },
      { image_to_video: { mode: "turbo", steps: 6 } },
      { image_to_video: { steps: 6 } },
      { image_to_video: entry, reference_to_video: { mode: "standard" } },
    ];
    for (const value of refused)
      expect(
        parseManagedGenerationAcceleration(value),
        JSON.stringify(value),
      ).toBeUndefined();
  });

  it("is frozen, so a caller cannot edit a decided value in place", () => {
    const parsed = parseManagedGenerationAcceleration(image("lightning", 6));
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed?.image_to_video)).toBe(true);
  });

  it("becomes an authorized request that never reads the live setting", () => {
    expect(authorizedRequestOf({ mode: "lightning", steps: 5 })).toEqual({
      source: "authorized",
      mode: "lightning",
      steps: 5,
    });
    expect(authorizedRequestOf({ mode: "standard", steps: 30 })).toEqual({
      source: "authorized",
      mode: "standard",
      steps: 30,
    });
    // A request that was authorized resolves to itself, whatever the setting reads now.
    const request = authorizedRequestOf({ mode: "lightning", steps: 5 });
    const readSetting = vi.fn(() =>
      requestFromSetting(GENERATION_STEPS_DEFAULT, "image_to_video"),
    );
    expect(refreshedFastGenerationRequest(request, readSetting)).toBe(request);
    expect(readSetting).not.toHaveBeenCalled();
  });

  describe("decideManagedGenerationAcceleration", () => {
    const ready = { turbo: "present", hasSwitch: true } as const;
    const absent = { turbo: "absent", hasSwitch: true } as const;
    const noSwitch = { turbo: "present", hasSwitch: false } as const;
    const settings = {
      fastGeneration: true,
      normalSteps: 30,
      lightningSteps: { image_to_video: 4, reference_to_video: 12 },
    } as const;
    const lightningImage = { mode: "lightning", steps: 4 } as const;
    const lightningReference = { mode: "lightning", steps: 12 } as const;
    const normal = { mode: "standard", steps: 30 } as const;

    it("gives each group its own accelerated count", () => {
      expect(
        decideManagedGenerationAcceleration(settings, {
          image_to_video: [
            ready,
            { turbo: "relocated", hasSwitch: true },
            { turbo: undefined, hasSwitch: true },
          ],
          reference_to_video: [ready],
        }),
      ).toEqual({
        acceleration: {
          image_to_video: lightningImage,
          reference_to_video: lightningReference,
        },
        notices: {},
      });
    });

    it("runs every group at the normal-mode count with no notice when off", () => {
      expect(
        decideManagedGenerationAcceleration(
          { ...settings, fastGeneration: false },
          {
            image_to_video: [],
            reference_to_video: [{ turbo: "absent", hasSwitch: false }],
          },
        ),
      ).toEqual({
        acceleration: {
          image_to_video: normal,
          reference_to_video: normal,
        },
        notices: {},
      });
    });

    it.each([
      ["reference_to_video", "image_to_video", lightningImage],
      ["image_to_video", "reference_to_video", lightningReference],
    ] as const)(
      "keeps the other group on Lightning when %s lacks its LoRA",
      (missing, other, lightning) => {
        expect(
          decideManagedGenerationAcceleration(settings, {
            [missing]: [absent],
            [other]: [ready],
          }),
        ).toEqual({
          acceleration: { [missing]: normal, [other]: lightning },
          notices: { [missing]: "fast_generation_lora_missing" },
        });
      },
    );

    it("puts a whole group on normal mode when one of its modes cannot run fast", () => {
      expect(
        decideManagedGenerationAcceleration(settings, {
          image_to_video: [ready, absent],
        }),
      ).toEqual({
        acceleration: { image_to_video: normal },
        notices: { image_to_video: "fast_generation_lora_missing" },
      });
    });

    it.each([
      ["a template without the switch", [ready, noSwitch]],
      // The switch is judged first: such a group runs at the template's own count, so it must
      // not be reported as running the normal-mode count for want of its LoRA.
      ["no switch and no LoRA", [{ turbo: "absent", hasSwitch: false }]],
      ["a group nobody could be asked about", []],
    ] as const)("names the switch for %s", (_title, families) => {
      expect(
        decideManagedGenerationAcceleration(settings, {
          image_to_video: families,
          reference_to_video: [ready],
        }),
      ).toEqual({
        acceleration: {
          image_to_video: normal,
          reference_to_video: lightningReference,
        },
        notices: { image_to_video: "fast_generation_unavailable" },
      });
    });

    it("decides nothing for a plan that names no group", () => {
      expect(decideManagedGenerationAcceleration(settings, {})).toEqual({
        acceleration: {},
        notices: {},
      });
    });

    it("returns a value the closed parser accepts", () => {
      const decided = decideManagedGenerationAcceleration(settings, {
        reference_to_video: [ready],
        image_to_video: [ready],
      });
      const value: ManagedGenerationAcceleration = decided.acceleration;
      expect(JSON.stringify(parseManagedGenerationAcceleration(value))).toBe(
        JSON.stringify(value),
      );
    });
  });
});

describe("the real 0.1.122 templates", () => {
  for (const [name, sha256] of LATEST) {
    const file = join(LATEST_TEMPLATES, `${name}.json`);
    it.skipIf(!existsSync(file))(
      `${name}: one structure is found and the two promoted or own values are written`,
      () => {
        const workflow = readPinned(LATEST_TEMPLATES, name, sha256);
        const location = locateLightningSwitch(workflow);
        expect(location).toBeDefined();
        // What the file must look like afterwards: the same file with the two values changed, in the
        // positional array and in the name-indexed mirror every real node carries.
        const expected = cloneGraph(workflow);

        expect(
          applyFastGeneration(workflow, { enabled: true, steps: 6 }),
        ).toEqual({ applied: true });

        if (name.endsWith("r2v")) {
          // Top level: the Boolean is node 146 and the fast branch's int is node 144.
          expect(location).toEqual({
            scope: "top_level",
            boolean: { via: "node", nodeId: 146, index: 0 },
            steps: { via: "node", nodeId: 144, index: 0 },
          });
          expect(widgetsOf(topNode(workflow, 146))).toEqual([true]);
          expect(widgetsOf(topNode(workflow, 144))).toEqual([6, "fixed"]);
          expect(topNode(workflow, 146).widgets_values_named).toEqual({
            value: true,
          });
          expect(topNode(workflow, 144).widgets_values_named).toEqual({
            value: 6,
            fixed: "fixed",
          });
          topNode(expected, 146).widgets_values = [true];
          topNode(expected, 146).widgets_values_named = { value: true };
          topNode(expected, 144).widgets_values = [6, "fixed"];
          topNode(expected, 144).widgets_values_named = {
            value: 6,
            fixed: "fixed",
          };
        } else {
          // A subgraph: the instance's promoted `value` (Boolean) and `value_2` (steps).
          const definition = subgraphDefinitions(workflow)[0]!;
          const order = widgetOrder(definition);
          const instance = (workflow.nodes as Json[]).find(
            (node) => node.type === definition.id,
          )!;
          const toggle = order.indexOf("value");
          const steps = order.indexOf("value_2");
          expect(location).toEqual({
            scope: "subgraph",
            boolean: { via: "promoted", nodeId: instance.id, index: toggle },
            steps: { via: "promoted", nodeId: instance.id, index: steps },
          });
          expect(widgetsOf(instance)[toggle]).toBe(true);
          expect(widgetsOf(instance)[steps]).toBe(6);
          expect(instance.widgets_values_named).toMatchObject({
            value: true,
            value_2: 6,
          });
          const wanted = (expected.nodes as Json[]).find(
            (node) => node.id === instance.id,
          )!;
          const values = [...widgetsOf(wanted)];
          values[toggle] = true;
          values[steps] = 6;
          wanted.widgets_values = values;
          wanted.widgets_values_named = {
            ...(wanted.widgets_values_named as Json),
            value: true,
            value_2: 6,
          };
        }
        // Everything else in the real file, inner nodes and links included, is as it was.
        expect(workflow).toEqual(expected);
      },
    );
  }

  // The node that holds each template's normal-mode count.
  const NORMAL_COUNT_NODE: Readonly<Record<string, number>> = {
    video_minimax_h3_r2v: 143,
    video_minimax_h3_t2v: 137,
    video_minimax_h3_i2v: 124,
  };
  for (const [name, sha256] of LATEST) {
    const file = join(LATEST_TEMPLATES, `${name}.json`);
    it.skipIf(!existsSync(file))(
      `${name}: the standard path writes the normal-mode count and only the Boolean beside it`,
      () => {
        const workflow = readPinned(LATEST_TEMPLATES, name, sha256);
        const location = locateLightningSwitch(workflow)!;
        const expected = cloneGraph(workflow);
        expect(
          resolveFastGeneration(
            workflow,
            {
              source: "setting",
              enabled: false,
              lightningSteps: 7,
              normalSteps: 33,
            },
            true,
          ),
        ).toEqual({ kind: "outcome", outcome: { mode: "standard" } });

        const id = NORMAL_COUNT_NODE[name]!;
        const count = name.endsWith("r2v")
          ? topNode(expected, id)
          : (subgraphDefinitions(expected)[0]!.nodes as Json[]).find(
              (node) => node.id === id,
            )!;
        count.widgets_values = [33, ...widgetsOf(count).slice(1)];
        count.widgets_values_named = {
          ...(count.widgets_values_named as Json),
          value: 33,
        };
        const holder = (expected.nodes as Json[]).find(
          (node) => node.id === location.boolean.nodeId,
        )!;
        const values = [...widgetsOf(holder)];
        values[location.boolean.index] = false;
        holder.widgets_values = values;
        holder.widgets_values_named = {
          ...(holder.widgets_values_named as Json),
          value: false,
        };
        expect(workflow).toEqual(expected);
      },
    );
  }

  for (const [name, sha256] of OLDER) {
    const file = join(OLDER_TEMPLATES, `${name}.json`);
    it.skipIf(!existsSync(file))(
      `${name} from the older pinned corpus has no switch, so nothing is found or written`,
      () => {
        const workflow = readPinned(OLDER_TEMPLATES, name, sha256);
        const before = cloneGraph(workflow);
        expect(locateLightningSwitch(workflow)).toBeUndefined();
        expect(
          applyFastGeneration(workflow, { enabled: true, steps: 6 }),
        ).toEqual({ applied: false });
        expect(workflow).toEqual(before);
      },
    );
  }
});

describe("bypassLightningLora: the seat's loader and nothing else", () => {
  it("bypasses the loader on a copy of a top-level graph", () => {
    const { workflow, ids } = flatLightningGraph();
    const before = cloneGraph(workflow);
    const expected = cloneGraph(workflow);
    topNode(expected, ids.lora).mode = 4;
    expect(bypassLightningLora(workflow)).toEqual(expected);
    expect(workflow).toEqual(before);
  });

  it("bypasses the loader inside the subgraph definition", () => {
    const { workflow, ids } = subgraphLightningGraph();
    const before = cloneGraph(workflow);
    const expected = cloneGraph(workflow);
    syntheticInnerNode(expected, ids.lora).mode = 4;
    expect(bypassLightningLora(workflow)).toEqual(expected);
    expect(workflow).toEqual(before);
  });

  it.each([
    ["no switch structure", { nodes: [], links: [] }],
    ["two switch structures", flatLightningGraph(500, 2).workflow],
  ])("returns the input itself when there is %s", (_name, workflow) => {
    expect(bypassLightningLora(workflow)).toBe(workflow);
  });
});
