import { describe, expect, it } from "vitest";

import {
  PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA,
  decodeProductionPlanningResponse,
  type AutomaticPlanProjection,
} from "../src/contracts/productionPlanningCodec";
import {
  decodeManagedSequenceMutationResult,
  ManagedSequenceClientError,
} from "../src/host/managedSequenceClient";
import {
  MANAGED_PREPARED_CONTEXT_SCHEMA,
  MANAGED_PREPARED_CONTEXT_V2_SCHEMA,
  MANAGED_PREPARED_CONTEXT_V3_SCHEMA,
  decodeProductionManagedPreparedContext,
} from "../src/host/productionManagedChildResolver";
import {
  CAPTURE_HANDLE,
  CONSUME_HANDLE,
  automaticPlanWire,
  continuationContextWire,
  cutReceipt,
  executionWire,
  fp,
  joinReceipt,
  mutationResultWire,
  withoutJoin,
} from "./support/continuationFixtures";

function plan(receipts: readonly unknown[]): AutomaticPlanProjection {
  return decodeProductionPlanningResponse(
    automaticPlanWire(receipts),
  ) as AutomaticPlanProjection;
}

describe("boundary receipts of a continuous join", () => {
  it("keeps every cut receipt and its decoded bytes exactly as before", () => {
    const wire = automaticPlanWire([
      cutReceipt("segment.1", "segment.2", 5_000),
      cutReceipt("segment.2", "segment.3", 10_000),
    ]);
    expect(decodeProductionPlanningResponse(wire)).toEqual(wire);
  });

  it("accepts a continuation receipt next to a cut receipt", () => {
    const decoded = plan([
      cutReceipt("segment.1", "segment.2", 5_000),
      joinReceipt("segment.2", "segment.3", 10_000),
    ]);
    expect(decoded.cut_boundary_receipts.map((row) => row.join_policy)).toEqual(
      ["cut", "continuation_v1"],
    );
    expect(decoded.cut_boundary_receipts[1]).toMatchObject({
      predecessor_artifact_required: true,
      route: "r_g_l",
    });
  });

  it("accepts a plan whose every boundary is a continuous join", () => {
    expect(() =>
      plan([
        joinReceipt("segment.1", "segment.2", 5_000),
        joinReceipt("segment.2", "segment.3", 10_000),
      ]),
    ).not.toThrow();
  });

  it("does not alias the transport object", () => {
    const wire = automaticPlanWire([
      cutReceipt("segment.1", "segment.2", 5_000),
      joinReceipt("segment.2", "segment.3", 10_000),
    ]);
    const decoded = decodeProductionPlanningResponse(
      wire,
    ) as AutomaticPlanProjection;
    (wire.cut_boundary_receipts[1] as { route: string }).route = "r_x";
    expect(decoded.cut_boundary_receipts[1]).toMatchObject({ route: "r_g_l" });
  });

  const cut = () => cutReceipt("segment.1", "segment.2", 5_000);
  const join = () => joinReceipt("segment.2", "segment.3", 10_000);
  it.each([
    ["needs the predecessor pair", { predecessor_artifact_required: false }],
    ["has another join policy", { join_policy: "cut" }],
    ["names another route", { route: "r_x" }],
    [
      "names a digest that is not a fingerprint",
      { trim_receipt_fingerprint: "x" },
    ],
    ["names no trim", { trim_receipt_fingerprint: null }],
    ["carries an extra key", { host_path: "untrusted" }],
    [
      "has another boundary than the order allows",
      { boundary_milliseconds: 5_000 },
    ],
    ["names the wrong predecessor", { predecessor_segment_id: "segment.1" }],
    [
      "is of a version this reader does not know",
      {
        schema: "h3.context.production_continuation_boundary_receipt.v2",
      },
    ],
  ])("refuses a continuation receipt that %s", (_title, change) => {
    expect(() => plan([cut(), { ...join(), ...change }])).toThrow();
  });

  it("refuses a missing member of a continuation receipt", () => {
    const { route: _route, ...missing } = join();
    expect(() => plan([cut(), missing])).toThrow();
  });

  it("never reads a continuation receipt as a cut or the reverse", () => {
    // A cut receipt that borrows the join's members.
    expect(() =>
      plan([
        { ...cut(), route: "r_g_l", trim_receipt_fingerprint: fp("9") },
        join(),
      ]),
    ).toThrow();
    // A continuation schema that says cut, and a cut schema that says continuation.
    expect(() => plan([cut(), { ...join(), join_policy: "cut" }])).toThrow();
    expect(() =>
      plan([{ ...cut(), join_policy: "continuation_v1" }, join()]),
    ).toThrow();
    // A cut receipt that needs a predecessor artifact.
    expect(() =>
      plan([{ ...cut(), predecessor_artifact_required: true }, join()]),
    ).toThrow();
  });

  it("names the one continuation schema it reads", () => {
    expect(PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA).toBe(
      "h3.context.production_continuation_boundary_receipt.v1",
    );
  });
});

describe("eligible execution of a continuous join", () => {
  const decode = (execution: Record<string, unknown> | null) =>
    decodeManagedSequenceMutationResult(mutationResultWire(execution));

  it("decodes a cut execution to exactly the shape it always had", () => {
    const result = decode(executionWire(false));
    expect(result.execution).toEqual({
      parentSequenceId: "managed.sequence.1",
      parentAuthorizationFingerprint: fp("1"),
      segmentId: "segment.2",
      slotRevision: 4,
      attemptEpoch: 1,
      materializationReceiptFingerprint: fp("2"),
      predecessorTerminalFingerprint: null,
      requestId: "prepare.segment.2",
      jobCount: 1,
      fingerprint: fp("3"),
    });
    expect(result.execution).not.toHaveProperty("continuation");
  });

  it("decodes a continuation execution and names its join", () => {
    const result = decode(executionWire(true));
    expect(result.execution?.continuation).toEqual({
      joinPolicy: "continuation_v1",
      route: "r_g_l",
      pinFrames: 39,
      headTrimFrames: 39,
    });
    expect(result.execution?.predecessorTerminalFingerprint).toBe(fp("8"));
    expect(Object.isFrozen(result.execution?.continuation)).toBe(true);
  });

  it.each([
    ["another join policy", { join_policy: "cut" }],
    ["another route", { route: "r_x" }],
    ["another pin", { pin_frames: 38 }],
    ["another trim", { head_trim_frames: 0 }],
    ["no predecessor to pin to", { predecessor_terminal_fingerprint: null }],
    ["an extra member", { host_path: "untrusted" }],
  ])("refuses a continuation execution with %s", (_title, change) => {
    expect(() => decode(executionWire(true, change))).toThrow(
      ManagedSequenceClientError,
    );
  });

  it("refuses a continuation member on a cut execution and an unknown version", () => {
    expect(() =>
      decode(executionWire(false, { join_policy: "continuation_v1" })),
    ).toThrow(ManagedSequenceClientError);
    expect(() =>
      decode(
        executionWire(true, {
          schema: "h3.context.eligible_segment_execution.v3",
        }),
      ),
    ).toThrow(ManagedSequenceClientError);
  });
});

describe("prepared context of a continuous join (v3)", () => {
  const decode = (wire: unknown) =>
    decodeProductionManagedPreparedContext(wire);

  it("decodes a segment joined to its predecessor, with both handles", () => {
    const decoded = decode(continuationContextWire(true));
    expect(decoded.schema).toBe(MANAGED_PREPARED_CONTEXT_V3_SCHEMA);
    expect(decoded).toMatchObject({
      sequence_task_mode: "t2va",
      media_bindings: null,
      join_policy: "continuation_v1",
      pin_frames: 39,
      head_trim_frames: 39,
      generated_frames: 175,
      expected_frames: 136,
      pin_guide: "continuation_pin",
      capture_handle: CAPTURE_HANDLE,
      consume_handle: CONSUME_HANDLE,
    });
    expect(Object.isFrozen(decoded)).toBe(true);
  });

  it("decodes the first segment of a join, which only records its tail", () => {
    const decoded = decode(continuationContextWire(false));
    expect(decoded).toMatchObject({
      join_policy: "cut",
      pin_frames: 0,
      generated_frames: 158,
      expected_frames: 158,
      pin_guide: null,
      consume_handle: null,
      capture_handle: CAPTURE_HANDLE,
    });
  });

  it("is the only version that carries a text-only sequence", () => {
    const earlier = withoutJoin(
      continuationContextWire(true),
      MANAGED_PREPARED_CONTEXT_V2_SCHEMA,
    );
    expect(() => decode(earlier)).toThrow();
  });

  it("keeps v1 closed against the join members", () => {
    const wire = {
      ...withoutJoin(
        continuationContextWire(false),
        MANAGED_PREPARED_CONTEXT_SCHEMA,
      ),
    } as Record<string, unknown>;
    delete wire.sequence_task_mode;
    delete wire.media_bindings;
    delete wire.geometry_donor_asset_id;
    expect(decode(wire).schema).toBe(MANAGED_PREPARED_CONTEXT_SCHEMA);
    expect(() => decode({ ...wire, join_policy: "cut" })).toThrow();
  });

  it.each([
    ["an unknown join policy", { join_policy: "fast" }],
    ["another route", { route: "r_x" }],
    ["a pin that is not 39 for a join", { pin_frames: 38 }],
    ["a trim that is not 39 for a join", { head_trim_frames: 0 }],
    ["a generated count off the 5 + 17k lattice", { generated_frames: 176 }],
    [
      "a generated count beyond the trained 362",
      { generated_frames: 379, expected_frames: 340 },
    ],
    ["a kept count that is not generated minus trim", { expected_frames: 137 }],
    ["no pin guide for a join", { pin_guide: null }],
    ["another pin guide", { pin_guide: "keyframe" }],
    ["no consume handle for a join", { consume_handle: null }],
    ["no capture handle", { capture_handle: null }],
    ["a capture handle that is not a handle", { capture_handle: "sch_short" }],
    [
      "a consume handle with a path in it",
      { consume_handle: "sch_../../etc/passwd/x1" },
    ],
    ["a handle of another prefix", { capture_handle: `ws_${"a".repeat(22)}` }],
    ["an extra member", { host_path: "untrusted" }],
  ])("refuses a join with %s", (_title, change) => {
    expect(() => decode(continuationContextWire(true, change))).toThrow();
  });

  it.each([
    ["a pin guide", { pin_guide: "continuation_pin" }],
    ["a consume handle", { consume_handle: CONSUME_HANDLE }],
    ["a pin", { pin_frames: 39, head_trim_frames: 39 }],
    ["a frame count other than the generated one", { frame_count: 100 }],
  ])(
    "refuses a segment with no predecessor that carries %s",
    (_title, change) => {
      expect(() => decode(continuationContextWire(false, change))).toThrow();
    },
  );

  it("refuses a missing join member and a version it does not know", () => {
    const missing = continuationContextWire(true);
    delete missing.route;
    expect(() => decode(missing)).toThrow();
    expect(() =>
      decode(
        continuationContextWire(true, {
          schema: "h3.context.managed_prepared_context.v4",
        }),
      ),
    ).toThrow();
  });

  it("holds its private handles out of any serialized error", () => {
    let message = "";
    try {
      decode(continuationContextWire(true, { generated_frames: 176 }));
    } catch (error) {
      message = String(error instanceof Error ? error.message : error);
    }
    expect(message).not.toContain(CAPTURE_HANDLE);
    expect(message).not.toContain(CONSUME_HANDLE);
  });
});
