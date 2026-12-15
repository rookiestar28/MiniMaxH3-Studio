import { describe, expect, it, vi } from "vitest";

import {
  type AppModeInputs,
  graphProjectionIdentity,
  graphStructureFingerprint,
} from "../src/host/appMode";
import type { GraphInspection } from "../src/host/graphAdapter";
import { diagnosticShellStateSignature } from "../src/state/managedJournal";
import {
  preparedCanvasState,
  retainPreparedCanvasGuidance,
} from "../src/state/preparedCanvasGuidance";
import { reduceShellState, type ShellAction } from "../src/state/shellState";

const inputs: AppModeInputs = {
  task_mode: "i2va",
  user_intent: "Prepare before choosing an image.",
  duration_milliseconds: 5000,
  frame_count: 120,
};
const ready: GraphInspection = {
  status: "ready",
  anchors: [
    { executionId: "8", nodeId: "comfyui_h3_context.H3Context.ProductShell" },
  ],
  existingGraphCompatible: true,
  nodeCount: 18,
};
const prepared = () =>
  preparedCanvasState(inputs, () => ({
    structureFingerprint: "committed-write",
  }));
const refresh = (
  graphFingerprint?: string,
  inspection = ready,
): ShellAction => ({
  type: "graph",
  graphFingerprint,
  inspection,
});

describe("write-bound prepared source guidance", () => {
  // Rewritten with the readiness change (A3 R-B). It used to pin that the first same-write rescan
  // turned `canvas_ready` into `native_preference` while keeping the reminder; on frontend 1.61.x
  // that rescan always follows the publication and hid the "Canvas ready" cue. The reminder
  // assertions are unchanged: same-write rescans keep it, repeatedly, without changing the
  // classification. The classification is now `canvas_ready`, and the state is left untouched.
  it("keeps the reminder and the readiness through repeated same-write rescans without changing classification", () => {
    const initial = prepared();
    let state = initial;
    for (let index = 0; index < 3; index += 1) {
      state = reduceShellState(state, refresh("committed-write"));
      expect(state).toBe(initial);
      expect(state).toMatchObject({
        status: "interactive",
        reason: "canvas_ready",
        preparedGraphFingerprint: "committed-write",
        unchosenSourceRoles: ["firstFrame"],
      });
      expect(diagnosticShellStateSignature(state)).toBe(
        "interactive:canvas_ready",
      );
    }
  });

  // The retention path of a state that already left `canvas_ready` with its reminder. The earlier
  // row's old assertions, kept on a hand-built state: nothing in the product produces this state
  // after the readiness change, and the function stays in this item (plan section 2.9).
  it("keeps the reminder through same-write rescans of a state that carries it", () => {
    let state: ReturnType<typeof prepared> = {
      status: "interactive",
      reason: "native_preference",
      existingGraph: true,
      preparedGraphFingerprint: "committed-write",
      unchosenSourceRoles: ["firstFrame"],
    };
    for (let index = 0; index < 3; index += 1) {
      state = reduceShellState(state, refresh("committed-write"));
      expect(state).toMatchObject({
        status: "interactive",
        reason: "native_preference",
        preparedGraphFingerprint: "committed-write",
        unchosenSourceRoles: ["firstFrame"],
      });
    }
  });

  // Control c1/c2 at the reducer: a changed structure leaves readiness at once, exactly as before.
  it.each(["loader-edited", "foreign-canvas"])(
    "leaves canvas_ready for native_preference when the structure changed (%s)",
    (identity) => {
      expect(reduceShellState(prepared(), refresh(identity))).toMatchObject({
        status: "interactive",
        reason: "native_preference",
      });
    },
  );

  it("keeps the readiness of a preparation that has no unchosen source role", () => {
    const state = preparedCanvasState({ ...inputs, task_mode: "t2va" }, () => ({
      structureFingerprint: "committed-write",
    }));
    expect(state).toMatchObject({
      reason: "canvas_ready",
      preparedGraphFingerprint: "committed-write",
    });
    expect(state).not.toHaveProperty("unchosenSourceRoles");
    expect(reduceShellState(state, refresh("committed-write"))).toBe(state);
    expect(reduceShellState(state, refresh("edited"))).toMatchObject({
      reason: "native_preference",
    });
  });

  it.each(["loader-edited", "foreign-canvas", undefined])(
    "clears guidance after changed or missing identity (%s)",
    (identity) => {
      const changed = reduceShellState(prepared(), refresh(identity));
      expect(changed).not.toHaveProperty("preparedGraphFingerprint");
      expect(changed).not.toHaveProperty("unchosenSourceRoles");
      expect(
        reduceShellState(changed, refresh("committed-write")),
      ).not.toHaveProperty("unchosenSourceRoles");
    },
  );

  it.each([
    { ...ready, status: "missing" as const },
    { ...ready, status: "ambiguous" as const },
    { ...ready, status: "incompatible" as const },
    { ...ready, existingGraphCompatible: false },
  ])("clears guidance after a non-admitted rescan (%j)", (inspection) => {
    const state = reduceShellState(
      prepared(),
      refresh("committed-write", inspection),
    );
    expect(state).not.toHaveProperty("preparedGraphFingerprint");
    expect(state).not.toHaveProperty("unchosenSourceRoles");
  });

  it.each<ShellAction>([
    { type: "working", phase: "materializing", transactionId: 2 },
    { type: "working", phase: "compiling", transactionId: 2 },
    { type: "interactive", reason: "native_preference" },
    { type: "interactive", reason: "cancelled" },
    { type: "reset" },
  ])(
    "clears guidance on a new run, queue or explicit decision (%j)",
    (action) => {
      const state = reduceShellState(prepared(), action);
      expect(state).not.toHaveProperty("preparedGraphFingerprint");
      expect(state).not.toHaveProperty("unchosenSourceRoles");
    },
  );

  it("suspends and restores guidance through a host disconnect", () => {
    const initial = prepared();
    const interrupted = reduceShellState(initial, {
      type: "host_unavailable",
      phase: "lost",
    });
    expect(interrupted).toMatchObject({
      status: "host_unavailable",
      prior: initial,
    });
    expect(reduceShellState(interrupted, { type: "host_restored" })).toBe(
      initial,
    );
  });

  // Rewritten with the readiness change (A3 R-B). It used to pin that a preparation with no
  // unchosen role reads no identity and stores none. Readiness itself now lives until the
  // structure changes, so the identity is read and stored for every preparation; what stays
  // pinned is the part that was about guidance: a fully sourced or T2VA preparation binds no
  // source reminder.
  it.each<AppModeInputs>([
    { ...inputs, first_frame_source: "9" },
    { ...inputs, task_mode: "t2va" },
    { ...inputs, task_mode: "l2va", last_frame_source: "9" },
    {
      ...inputs,
      task_mode: "fl2va",
      first_frame_source: "9",
      last_frame_source: "10",
    },
    { ...inputs, task_mode: "ref2va", reference_image_sources: ["9"] },
  ])(
    "binds no source reminder to a fully sourced or T2VA preparation (%j)",
    (request) => {
      const read = vi.fn(() => ({ structureFingerprint: "committed-write" }));
      const state = preparedCanvasState(request, read);
      expect(read).toHaveBeenCalledTimes(1);
      expect(state).toHaveProperty(
        "preparedGraphFingerprint",
        "committed-write",
      );
      expect(state).not.toHaveProperty("unchosenSourceRoles");
    },
  );

  it.each([undefined, { structureFingerprint: "" }])(
    "fails closed when committed identity is unavailable (%j)",
    (identity) => {
      const state = preparedCanvasState(inputs, () => identity);
      expect(state).not.toHaveProperty("preparedGraphFingerprint");
      expect(state).not.toHaveProperty("unchosenSourceRoles");
    },
  );

  it("leaves an unbound compatible foreign graph on the normal native route", () => {
    const state = reduceShellState(
      { status: "interactive", reason: "pending_capability" },
      refresh("foreign-canvas"),
    );
    expect(state).toMatchObject({ reason: "native_preference" });
    expect(state).not.toHaveProperty("unchosenSourceRoles");
  });

  it("publishes the committed identity before a queued host event can run", async () => {
    let eventObservedPreparedState = false;
    const graphEvents = new EventTarget();
    graphEvents.addEventListener("graphChanged", () => {
      eventObservedPreparedState = state.status === "interactive";
      const changed = reduceShellState(state, refresh("queued-foreign-event"));
      expect(changed).not.toHaveProperty("unchosenSourceRoles");
    });
    const state = preparedCanvasState(inputs, () => {
      queueMicrotask(() =>
        graphEvents.dispatchEvent(new Event("graphChanged")),
      );
      return { structureFingerprint: "committed-write" };
    });
    expect(eventObservedPreparedState).toBe(false);
    expect(state).toHaveProperty("preparedGraphFingerprint", "committed-write");
    await Promise.resolve();
    expect(eventObservedPreparedState).toBe(true);
  });
});

// Frontend 1.61.13 resolves the switch slot types after the publication sampled the identity.
// These rows use the real structure identity, as the refresh does.
describe("prepared source guidance across late slot types", () => {
  const canvas = (type: string, switched = false) => ({
    nodes: [],
    definitions: {
      subgraphs: [
        {
          id: "private-definition",
          nodes: [
            {
              id: 1,
              type: "ComfySwitchNode",
              inputs: [{ name: "on_true", type, link: 3 }],
              outputs: [{ name: "output", type, links: [4] }],
              widgets_values: [switched],
            },
          ],
        },
      ],
    },
  });
  const sampled = (mode: "i2va" | "ref2va") =>
    preparedCanvasState({ ...inputs, task_mode: mode }, () =>
      graphProjectionIdentity(canvas("*")),
    );
  const roles = { i2va: ["firstFrame"], ref2va: ["referenceImages"] };

  it.each(["i2va", "ref2va"] as const)(
    "keeps the readiness and the reminder when only slot types resolved (%s)",
    (mode) => {
      const initial = sampled(mode);
      expect(initial).toMatchObject({ unchosenSourceRoles: roles[mode] });
      const late = graphStructureFingerprint(canvas("MODEL"));
      expect(reduceShellState(initial, refresh(late))).toBe(initial);
      expect(retainPreparedCanvasGuidance(initial, ready, late)).toMatchObject({
        unchosenSourceRoles: roles[mode],
      });
    },
  );

  it.each(["i2va", "ref2va"] as const)(
    "drops both when a widget value changed as well (%s)",
    (mode) => {
      const initial = sampled(mode);
      const edited = graphStructureFingerprint(canvas("MODEL", true));
      const changed = reduceShellState(initial, refresh(edited));
      expect(changed).toMatchObject({ reason: "native_preference" });
      expect(changed).not.toHaveProperty("unchosenSourceRoles");
      expect(retainPreparedCanvasGuidance(initial, ready, edited)).toEqual({});
    },
  );
});
