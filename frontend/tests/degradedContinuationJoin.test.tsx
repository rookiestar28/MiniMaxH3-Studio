/**
 * The browser end of a continuous join that ran as a cut.
 *
 * The server alone decides a degrade, at the successor's prepare, from its own store; the browser
 * reads the reason and never claims one. Every case goes through the real codecs: the execution
 * of a prepare, the managed sequence projection the Sequence tab reads, and the Production
 * workbench projection whose continuity state now names a continuous join.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import { fill, nleCopy } from "../src/components/nle/nleCopy";
import {
  productionStateLabel,
  productionStateTone,
} from "../src/components/productionStateLabels";
import { decodeProductionWorkbenchProjection } from "../src/contracts/productionWorkbenchCodec";
import {
  DEGRADED_JOIN_REASONS,
  ManagedSequenceClientError,
  decodeManagedSequenceMutationResult,
  decodeManagedSequenceProjection,
} from "../src/host/managedSequenceClient";
import { SUPPORTED_LOCALES } from "../src/i18n/catalog";
import { initialNleSequenceState } from "../src/state/nleWorkspaceState";
import {
  executionWire,
  fp,
  mutationResultWire,
} from "./support/continuationFixtures";
import { bindingFixture, expandedState } from "./support/nleWorkspaceBinding";
import { unavailableProductionAssemblyWire } from "./support/productionAssemblyWire";

afterEach(cleanup);

const decodeExecution = (wire: Record<string, unknown>) =>
  decodeManagedSequenceMutationResult(mutationResultWire(wire)).execution;

describe("the execution of a degraded join", () => {
  it.each(DEGRADED_JOIN_REASONS)(
    "decodes %s and keeps the authorized join, pin and trim",
    (reason) => {
      const execution = decodeExecution(
        executionWire(true, { degraded_join_reason: reason }),
      );
      expect(execution?.continuation).toEqual({
        joinPolicy: "continuation_v1",
        route: "r_g_l",
        pinFrames: 39,
        headTrimFrames: 39,
        degradedJoinReason: reason,
      });
      expect(Object.isFrozen(execution?.continuation)).toBe(true);
    },
  );

  it("decodes every execution that did not degrade to exactly the shape it always had", () => {
    const joined = decodeExecution(executionWire(true));
    expect(joined?.continuation).toBeDefined();
    expect(Object.hasOwn(joined!.continuation!, "degradedJoinReason")).toBe(
      false,
    );
    const cut = decodeExecution(executionWire(false));
    expect(Object.hasOwn(cut!, "continuation")).toBe(false);
  });

  it.each([["live"], [""], [null], ["tail_expired "], [1]])(
    "refuses an unknown reason (%j), never reading it as a join",
    (reason) => {
      expect(() =>
        decodeExecution(executionWire(true, { degraded_join_reason: reason })),
      ).toThrow(ManagedSequenceClientError);
    },
  );

  it("refuses a reason on a cut execution: only a continuous join can degrade", () => {
    for (const reason of DEGRADED_JOIN_REASONS)
      expect(() =>
        decodeExecution(executionWire(false, { degraded_join_reason: reason })),
      ).toThrow(ManagedSequenceClientError);
  });
});

function slotWire(ordinal: number, extra: Record<string, unknown> = {}) {
  return {
    schema: "h3.context.managed_sequence_slot.v1",
    segment_id: `segment.${ordinal}`,
    ordinal,
    state: "succeeded",
    attempt_epoch: 1,
    eligible_execution_fingerprint: fp(String(ordinal)),
    child_run_handle: null,
    child_state_fingerprint: null,
    graph_fingerprint: null,
    compiled_prompt_fingerprint: null,
    canvas_write_fingerprint: null,
    queue_prompt_id: null,
    artifact_receipt_fingerprint: null,
    terminal_fingerprint: null,
    ...extra,
  };
}

function projectionWire(slots: readonly Record<string, unknown>[]) {
  return {
    schema: "h3.context.managed_sequence_projection.v1",
    parent_sequence_id: "managed.sequence.1",
    authorization_fingerprint: fp("1"),
    state: "succeeded",
    revision: 9,
    etag: fp("3"),
    lease: {
      schema: "h3.context.managed_sequence_lease.v1",
      created_at: "4059000000000000",
      idle_deadline: "409f400000000000",
      active_deadline: null,
      absolute_deadline: "40f51f4000000000",
      idle_expiry_handled: false,
    },
    active_segment_id: null,
    slots,
  };
}

/** Segment 2 ran as a cut after a long pause; segment 3's predecessor held no ending. */
const degradedProjection = () =>
  decodeManagedSequenceProjection(
    projectionWire([
      slotWire(1),
      slotWire(2, { degraded_join_reason: "tail_expired" }),
      slotWire(3, { degraded_join_reason: "tail_missing" }),
      slotWire(4),
    ]),
  );

describe("the degraded boundary state in the managed sequence projection", () => {
  it("names each degraded slot's reason and leaves every other slot unchanged", () => {
    const projection = degradedProjection();
    expect(projection.slots.map((slot) => slot.degradedJoinReason)).toEqual([
      undefined,
      "tail_expired",
      "tail_missing",
      undefined,
    ]);
    expect(Object.hasOwn(projection.slots[0]!, "degradedJoinReason")).toBe(
      false,
    );
    expect(Object.hasOwn(projection.slots[3]!, "degradedJoinReason")).toBe(
      false,
    );
  });

  it.each([["live"], [""], [null], ["TAIL_EXPIRED"]])(
    "refuses a slot whose reason (%j) is not one the server names",
    (reason) => {
      expect(() =>
        decodeManagedSequenceProjection(
          projectionWire([
            slotWire(1),
            slotWire(2, { degraded_join_reason: reason }),
          ]),
        ),
      ).toThrow(ManagedSequenceClientError);
    },
  );
});

describe.each(SUPPORTED_LOCALES)("the Sequence tab in %s", (locale) => {
  const copy = nleCopy(locale).sequence.degradedJoin;

  it("shows the degraded state on each degraded boundary and nowhere else", () => {
    const binding = bindingFixture({
      locale,
      state: expandedState({
        sequence: {
          ...initialNleSequenceState,
          projection: degradedProjection(),
        },
      }),
    });
    const rendered = render(<NleSequencePanel binding={binding} />);
    const lines = [
      ...rendered.container.querySelectorAll("[data-h3-nle-degraded-join]"),
    ];
    expect(
      lines.map((line) => [
        line
          .closest("[data-h3-nle-segment]")
          ?.getAttribute("data-h3-nle-segment"),
        line.getAttribute("data-h3-nle-degraded-join"),
        line.textContent,
      ]),
    ).toEqual([
      ["segment.2", "tail_expired", fill(copy.tail_expired, { previous: 1 })],
      ["segment.3", "tail_missing", fill(copy.tail_missing, { previous: 2 })],
    ]);
    expect(binding.actions.startSequence).not.toHaveBeenCalled();
  });

  it("says that the boundary ran as a cut, and why, in its own words", () => {
    for (const reason of DEGRADED_JOIN_REASONS) {
      const text = copy[reason];
      expect(text).toContain("{previous}");
      expect(text).not.toMatch(
        /handle|tail|receipt|route|fingerprint|continuation|sch_|r_g_l/iu,
      );
      if (locale !== "en")
        expect(text).not.toBe(nleCopy("en").sequence.degradedJoin[reason]);
    }
    expect(copy.tail_expired).not.toBe(copy.tail_missing);
  });
});

function workbenchWire(continuityState: string): Record<string, unknown> {
  const duration = {
    duration_milliseconds: 5_000,
    delivered_milliseconds: 5_000,
    frame_count: 120,
    snapped: false,
  };
  const segment = (ordinal: number, continuity: string) => ({
    segment_id: `segment_${ordinal}`,
    ordinal,
    task_mode: "t2va",
    duration,
    relation: "independent",
    predecessor_segment_id: null,
    boundary_kind: "independent",
    closure_state: "clean",
    job_state: "succeeded",
    artifact_state: "complete",
    continuity_state: continuity,
    delivered_geometry: null,
  });
  return {
    schema: "h3.context.production_workbench.projection.v1",
    workspace_handle: `pw_${"a".repeat(43)}`,
    workspace_id: "workspace.continuous",
    workspace_revision: 1,
    workspace_fingerprint: fp("a"),
    segments: [segment(1, "unavailable"), segment(2, continuityState)],
    selected_segment_ids: [],
    run: { state: "ready", completed: 2, total: 2 },
    generation_sequence: null,
    reconstruction: { state: "unavailable" },
    assembly: unavailableProductionAssemblyWire(),
    authority_versions: ["h3.context.generation_sequence_projection.v1"],
    outputs: [],
    allowed_actions: ["read_projection"],
    blocker_codes: [],
    limits: { max_segments: 64, max_outputs: 65 },
  };
}

describe("the continuity state of a continuous join in the workbench", () => {
  it("decodes the server's continuation_v1 state and still refuses an unknown one", () => {
    const projection = decodeProductionWorkbenchProjection(
      workbenchWire("continuation_v1"),
    );
    expect(projection.segments[1]?.continuityState).toBe("continuation_v1");
    expect(() =>
      decodeProductionWorkbenchProjection(workbenchWire("continuous")),
    ).toThrow("segment continuity state is invalid");
  });

  it.each(SUPPORTED_LOCALES)(
    "labels it in %s, never with the raw code",
    (locale) => {
      const label = productionStateLabel(
        locale,
        "continuityState",
        "continuation_v1",
      );
      expect(label).not.toBe("continuation_v1");
      expect(label).not.toMatch(/continuation|route|r_g_l/iu);
      expect(productionStateTone("continuation_v1")).toBe("ok");
    },
  );
});
