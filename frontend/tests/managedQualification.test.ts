import {
  assetChoiceFingerprint,
  AUTOMATIC_MODEL_FILES,
  withModelFileChoice,
  type ModelFileChoices,
} from "../src/host/modelFileSettings";
import { describe, expect, it, vi } from "vitest";
import {
  CONTINUATION_UNAVAILABLE_REASONS,
  decodeManagedReadiness,
  encodeManagedReadinessAction,
  type ManagedReadinessSelection,
} from "../src/contracts/managedQualificationCodec";
import {
  createManagedQualificationClient,
  buildQualifiedManagedStartIntent,
} from "../src/host/managedQualificationActions";
import type { CanvasParameters } from "../src/host/canvasParameters";
import type { AutomaticPlanProjection } from "../src/contracts/productionPlanningCodec";

// Closed-wire unit vectors only. Product qualification is exercised by the backend/root journey.
const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
const selection: ManagedReadinessSelection = {
  workspace_handle: `pw_${"a".repeat(40)}`,
  expected_workspace_revision: 2,
  expected_workspace_fingerprint: fp("a"),
  expected_plan_fingerprint: fp("b"),
};
const LIGHTNING_6 = {
  image_to_video: { mode: "lightning", steps: 6 },
} as const;
function importedPlan(): AutomaticPlanProjection {
  return {
    schema: "h3.context.production_automatic_plan_projection.v1",
    request_id: "import.plan",
    workspace_id: "workspace.plan",
    proposal_id: "proposal.plan",
    proposal_revision: 1,
    proposal_fingerprint: fp("7"),
    plan_fingerprint: selection.expected_plan_fingerprint,
    workspace_revision: selection.expected_workspace_revision,
    workspace_fingerprint: selection.expected_workspace_fingerprint,
    segment_ids: ["segment.one", "segment.two"],
    materialization_receipt_fingerprints: [fp("1"), fp("2")],
    cut_boundary_receipts: [],
    manifest_fingerprints: [fp("8"), fp("9")],
    reconstruction_order: ["segment.one", "segment.two"],
    start_hold_codes: ["managed_execution_qualification_pending"],
    startable: false,
  };
}
function ready(requestId = "prepare.readiness") {
  return {
    schema: "h3.context.managed_readiness.v1",
    request_id: requestId,
    status: "ready",
    reason: "qualified",
    qualification_fingerprint: fp("c"),
    qualification: {
      schema: "h3.context.managed_mode_qualification.v3",
      baseline: {
        schema: "h3.context.managed_mode_qualification.v1",
        host_capability_fingerprint: fp("d"),
        compiler_fingerprint: fp("e"),
        qualified_global_modes: ["t2va", "i2va", "fl2va", "l2va", "ref2va"],
        qualified_materialization_receipts: [fp("1"), fp("2")],
        observed_at: "4024000000000000",
        expires_at: "4051800000000000",
      },
      production_plan_fingerprint: fp("b"),
      composition_fingerprints: [fp("3"), fp("4")],
      guide_readiness: ["incomplete", "modified"],
      host_profile_fingerprint: fp("5"),
      asset_resolution_fingerprint: fp("6"),
      continuation: {
        schema: "h3.context.continuation_readiness.v1",
        available: true,
        reason: null,
      },
    },
  };
}

describe("managed qualification closed boundary", () => {
  it("requires explicit prepare/read and rejects browser-supplied authority", () => {
    expect(
      encodeManagedReadinessAction(
        "prepare.readiness",
        "prepare_managed_readiness",
        selection,
      ).payload,
    ).toEqual(selection);
    expect(() =>
      encodeManagedReadinessAction(
        "prepare.readiness",
        "prepare_managed_readiness",
        { ...selection, ready: true } as ManagedReadinessSelection,
      ),
    ).toThrow();
    expect(() =>
      encodeManagedReadinessAction(
        "read.readiness",
        "read_managed_readiness",
        selection,
      ),
    ).toThrow();
  });

  it("preserves independent guide dispositions and does not retain mutable wire aliases", () => {
    const wire = ready();
    const decoded = decodeManagedReadiness(wire);
    wire.qualification.guide_readiness[0] = "ready";
    expect(decoded.qualification?.guide_readiness).toEqual([
      "incomplete",
      "modified",
    ]);
  });

  it.each(["v1", "mode", "receipt", "composition", "guide", "extra"])(
    "rejects incomplete %s claims",
    (change) => {
      const wire = ready();
      if (change === "v1")
        wire.qualification.schema = "h3.context.managed_mode_qualification.v1";
      if (change === "mode")
        wire.qualification.baseline.qualified_global_modes.pop();
      if (change === "receipt")
        wire.qualification.baseline.qualified_materialization_receipts
          .reverse()
          .pop();
      if (change === "composition")
        wire.qualification.composition_fingerprints.pop();
      if (change === "guide")
        wire.qualification.guide_readiness[0] = "approved";
      if (change === "extra")
        Object.assign(wire.qualification, { private_path: "untrusted" });
      expect(() => decodeManagedReadiness(wire)).toThrow();
    },
  );

  it("held responses cannot retain a stale executable fingerprint", () => {
    const wire = {
      ...ready(),
      status: "held",
      reason: "qualification_expired",
      qualification: null,
    };
    expect(() => decodeManagedReadiness(wire)).toThrow();
    expect(
      decodeManagedReadiness({ ...wire, qualification_fingerprint: null })
        .status,
    ).toBe("held");
  });

  it("performs no request before explicit action and never retries a hold", async () => {
    const fetchApi = vi.fn(async (_path: string, _init: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({
        schema: "h3.context.managed_readiness.v1",
        request_id: "prepare.readiness",
        status: "held",
        reason: "qualification_host_unqualified",
        qualification_fingerprint: null,
        qualification: null,
      }),
    }));
    const client = createManagedQualificationClient({ fetchApi });
    expect(fetchApi).not.toHaveBeenCalled();
    expect(
      (
        await client.send(
          "prepare.readiness",
          "prepare_managed_readiness",
          selection,
        )
      ).status,
    ).toBe("held");
    expect(fetchApi).toHaveBeenCalledOnce();
    expect(fetchApi.mock.calls[0]?.[0]).toBe(
      "/h3-context/v1/production/planning/action",
    );
  });

  it("joins exact ordered import receipts before constructing the real runner intent", () => {
    const plan = importedPlan();
    const intent = buildQualifiedManagedStartIntent(
      decodeManagedReadiness(ready()),
      selection,
      plan,
      fp("6"),
      LIGHTNING_6,
    );
    expect(intent.authorization.host_capability_fingerprint).toBe(fp("d"));
    expect(intent.segmentIds).toEqual(plan.segment_ids);
    expect(() =>
      buildQualifiedManagedStartIntent(
        decodeManagedReadiness(ready()),
        { ...selection, workspace_handle: "foreign-workspace" },
        plan,
        fp("6"),
        LIGHTNING_6,
      ),
    ).toThrow();
    expect(() =>
      buildQualifiedManagedStartIntent(
        decodeManagedReadiness(ready()),
        selection,
        {
          ...plan,
          materialization_receipt_fingerprints: [
            ...plan.materialization_receipt_fingerprints,
          ].reverse(),
        },
        fp("6"),
        LIGHTNING_6,
      ),
    ).toThrow();
  });

  // . Start decides the generation acceleration once and the intent carries it, closed, into
  // the authorization. A shape that is not the closed per-group record never reaches the backend.
  it.each([
    [{ image_to_video: { mode: "lightning", steps: 1 } }],
    [{ reference_to_video: { mode: "lightning", steps: 50 } }],
    [
      {
        image_to_video: { mode: "standard", steps: 20 },
        reference_to_video: { mode: "lightning", steps: 8 },
      },
    ],
  ] as const)(
    "carries the closed acceleration %j into the authorization",
    (value) => {
      const intent = buildQualifiedManagedStartIntent(
        decodeManagedReadiness(ready()),
        selection,
        importedPlan(),
        fp("6"),
        value,
      );
      expect(intent.authorization.generation_acceleration).toEqual(value);
    },
  );

  it("carries a digest of the chosen files, and nothing when every file is automatic", () => {
    const build = (modelFiles?: ModelFileChoices) =>
      buildQualifiedManagedStartIntent(
        decodeManagedReadiness(ready()),
        selection,
        importedPlan(),
        fp("6"),
        LIGHTNING_6,
        modelFiles,
      );
    const chosen = withModelFileChoice(AUTOMATIC_MODEL_FILES, "text_encoder", {
      mode: "custom",
      value: "own-encoder.safetensors",
    });

    for (const plain of [build(), build(AUTOMATIC_MODEL_FILES)]) {
      expect(Object.hasOwn(plain, "modelFiles")).toBe(false);
      expect(
        Object.hasOwn(plain.authorization, "asset_choice_fingerprint"),
      ).toBe(false);
    }
    const intent = build(chosen);
    expect(intent.modelFiles).toEqual(chosen);
    expect(intent.authorization.asset_choice_fingerprint).toBe(
      assetChoiceFingerprint(chosen),
    );
    expect(JSON.stringify(intent.authorization)).not.toContain("own-encoder");
  });

  it("carries the canvas values in their closed form, and nothing when the user set none", () => {
    const build = (canvas?: CanvasParameters) =>
      buildQualifiedManagedStartIntent(
        decodeManagedReadiness(ready()),
        selection,
        importedPlan(),
        fp("6"),
        LIGHTNING_6,
        undefined,
        canvas,
      ).authorization;

    for (const plain of [build(), build({})])
      expect(Object.hasOwn(plain, "canvas_parameters")).toBe(false);
    expect(
      build({ sampler_name: "euler", megapixels: 0.42 }).canvas_parameters,
    ).toEqual({
      schema: "h3.context.canvas_parameters.v1",
      sampler_name: "euler",
      megapixels: "3fdae147ae147ae1",
    });
  });

  it.each([
    ["is missing", undefined],
    ["is null", null],
    ["is a string", "lightning"],
    ["is empty", {}],
    ["has no step count", { mode: "lightning" }],
    ["has a zero step count", { mode: "lightning", steps: 0 }],
    ["has a ninth step", { mode: "lightning", steps: 9 }],
    ["has a fractional step count", { mode: "lightning", steps: 2.5 }],
    ["has a textual step count", { mode: "lightning", steps: "6" }],
    ["gives standard a step count", { mode: "standard", steps: 6 }],
    ["carries an extra key", { mode: "standard", extra: 1 }],
  ])("refuses to build an intent whose acceleration %s", (_title, value) => {
    expect(() =>
      buildQualifiedManagedStartIntent(
        decodeManagedReadiness(ready()),
        selection,
        importedPlan(),
        fp("6"),
        value as never,
      ),
    ).toThrow();
  });
});

describe("continuation readiness member", () => {
  it("accepts an available host with no reason", () => {
    const decoded = decodeManagedReadiness(ready());
    expect(decoded.qualification?.continuation).toEqual({
      schema: "h3.context.continuation_readiness.v1",
      available: true,
      reason: null,
    });
  });

  it.each([...CONTINUATION_UNAVAILABLE_REASONS])(
    "accepts an unavailable host naming the closed reason %s and still reads the five-mode evidence",
    (reason) => {
      const wire = ready();
      wire.qualification.continuation = {
        schema: "h3.context.continuation_readiness.v1",
        available: false,
        reason,
      } as never;
      const decoded = decodeManagedReadiness(wire);
      expect(decoded.status).toBe("ready");
      expect(decoded.qualification?.continuation.reason).toBe(reason);
      expect(
        decoded.qualification?.baseline.qualified_global_modes,
      ).toHaveLength(5);
    },
  );

  it("keeps the backend reason list closed and free of version words", () => {
    expect([...CONTINUATION_UNAVAILABLE_REASONS]).toEqual([
      "host_modules",
      "template_endpoints",
      "grid_constants",
      "guide_node",
      "guide_schema",
      "layout_behaviour",
    ]);
    expect(
      CONTINUATION_UNAVAILABLE_REASONS.some((reason) =>
        /version|revision|digest|hash|signature/.test(reason),
      ),
    ).toBe(false);
  });

  it("refuses a qualification of the previous schema instead of reading it as the new one", () => {
    const wire = ready();
    wire.qualification.schema = "h3.context.managed_mode_qualification.v2";
    expect(() => decodeManagedReadiness(wire)).toThrow();
  });

  it.each([
    [
      "the member is missing",
      (q: Record<string, unknown>) => delete q.continuation,
    ],
    [
      "the member is null",
      (q: Record<string, unknown>) => (q.continuation = null),
    ],
    [
      "an available host names a reason",
      (q: Record<string, unknown>) =>
        (q.continuation = {
          schema: "h3.context.continuation_readiness.v1",
          available: true,
          reason: "guide_node",
        }),
    ],
    [
      "an unavailable host names no reason",
      (q: Record<string, unknown>) =>
        (q.continuation = {
          schema: "h3.context.continuation_readiness.v1",
          available: false,
          reason: null,
        }),
    ],
    [
      "the reason is outside the closed list",
      (q: Record<string, unknown>) =>
        (q.continuation = {
          schema: "h3.context.continuation_readiness.v1",
          available: false,
          reason: "host_version_too_old",
        }),
    ],
    [
      "the reason is a digest",
      (q: Record<string, unknown>) =>
        (q.continuation = {
          schema: "h3.context.continuation_readiness.v1",
          available: false,
          reason: fp("f"),
        }),
    ],
    [
      "availability is not a boolean",
      (q: Record<string, unknown>) =>
        (q.continuation = {
          schema: "h3.context.continuation_readiness.v1",
          available: 1,
          reason: null,
        }),
    ],
    [
      "the member carries an extra key",
      (q: Record<string, unknown>) =>
        (q.continuation = {
          schema: "h3.context.continuation_readiness.v1",
          available: true,
          reason: null,
          host_path: "untrusted",
        }),
    ],
    [
      "the member has another schema",
      (q: Record<string, unknown>) =>
        (q.continuation = {
          schema: "h3.context.continuation_readiness.v2",
          available: true,
          reason: null,
        }),
    ],
  ])("rejects a readiness whose %s", (_title, mutate) => {
    const wire = ready();
    mutate(wire.qualification as unknown as Record<string, unknown>);
    expect(() => decodeManagedReadiness(wire)).toThrow();
  });

  it("does not retain an alias to the transport object", () => {
    const wire = ready();
    const decoded = decodeManagedReadiness(wire);
    (wire.qualification.continuation as { available: boolean }).available =
      false;
    expect(decoded.qualification?.continuation.available).toBe(true);
  });
});
