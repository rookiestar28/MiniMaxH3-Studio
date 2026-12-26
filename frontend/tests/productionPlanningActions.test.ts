import { describe, expect, it, vi } from "vitest";
import {
  type AutomaticPlanProjection,
  continuousJoinSuccessors,
  decodeProductionPlanningResponse,
  type PlanningProjection,
  encodeProductionPlanningAction,
  PRODUCTION_PLANNING_PROJECTION_SCHEMA,
  planningSelectors,
} from "../src/contracts/productionPlanningCodec";
import {
  createProductionPlanningClient,
  PRODUCTION_PLANNING_ROUTE,
} from "../src/host/productionPlanningActions";

const fp = `sha256:${"a".repeat(64)}`;
const handle = `pw_${"a".repeat(43)}`;
const prepare = {
  workspace_handle: handle,
  expected_workspace_revision: 1,
  expected_workspace_fingerprint: fp,
  context_workspace_handle: `ws_${"b".repeat(43)}`,
  expected_report_revision: 0,
  expected_report_fingerprint: fp,
  expected_planning_revision: 0,
  target_seconds: 20,
  policy: "fixed_10",
};
function projection() {
  return {
    schema: PRODUCTION_PLANNING_PROJECTION_SCHEMA,
    request_id: "prepare",
    workspace_handle: handle,
    workspace_id: "workspace_actual",
    workspace_revision: 1,
    workspace_fingerprint: fp,
    planning_context_id: "planning_owned",
    planning_revision: 1,
    source_duration_seconds: 10,
    target_seconds: 20,
    policy: "fixed_10",
    segment_joins: "continuous",
    admission_id: null,
    proposal: null,
  };
}
function proposed() {
  return {
    ...projection(),
    admission_id: "admission_owned",
    proposal: {
      proposal_id: "proposal_owned",
      revision: 1,
      fingerprint: fp,
      importable: true,
      blocker_codes: [],
      start_hold_codes: ["managed_execution_qualification_pending"],
      segments: [1, 2].map((ordinal) => ({
        segment_id: `segment_${ordinal}`,
        ordinal,
        task_mode: "t2va",
        duration_seconds: 10,
        join_policy: "cut",
        local_prompt: "A blue sphere turns.",
      })),
    },
  };
}

describe("owned planning action codec and transport", () => {
  it("sends one explicit same-origin action and adopts only its correlated response", async () => {
    const fetchApi = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => projection(),
    }));
    const client = createProductionPlanningClient({ fetchApi });
    const result = await client.send("prepare", "prepare_context", prepare);
    expect(fetchApi).toHaveBeenCalledOnce();
    expect(fetchApi.mock.calls[0]).toEqual([
      PRODUCTION_PLANNING_ROUTE,
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
      }),
    ]);
    expect(result).toEqual(projection());
    expect(Object.isFrozen(result)).toBe(true);
  });
  it.each([
    "materialize",
    "source_request_fingerprint",
    "report",
    "qualification",
    "path",
  ])("rejects injected %s before transport", async (key) => {
    const fetchApi = vi.fn();
    await expect(
      createProductionPlanningClient({ fetchApi }).send(
        "prepare",
        "prepare_context",
        { ...prepare, [key]: "untrusted" },
      ),
    ).rejects.toThrow();
    expect(fetchApi).not.toHaveBeenCalled();
  });
  it("takes a detached immutable request snapshot for exact retry", () => {
    const mutable = { ...prepare };
    const request = encodeProductionPlanningAction(
      "prepare",
      "prepare_context",
      mutable,
    );
    mutable.target_seconds = 30;
    expect(request.payload.target_seconds).toBe(20);
    expect(Object.isFrozen(request.payload)).toBe(true);
  });
  it.each([
    { workspace_revision: 2 },
    { workspace_fingerprint: `sha256:${"b".repeat(64)}` },
    { planning_revision: 2 },
    { target_seconds: 30 },
    { policy: "fixed_5" },
  ])(
    "rejects a response that does not echo exact planning intent/CAS: %j",
    async (drift) => {
      const fetchApi = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ...projection(), ...drift }),
      }));
      await expect(
        createProductionPlanningClient({ fetchApi }).send(
          "prepare",
          "prepare_context",
          prepare,
        ),
      ).rejects.toThrow();
    },
  );
  it.each(["request_id", "workspace_handle", "planning_context_id"])(
    "rejects a mismatched %s response",
    async (key) => {
      const value = {
        ...projection(),
        [key]: key === "workspace_handle" ? `pw_${"c".repeat(43)}` : "foreign",
      };
      const fetchApi = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => value,
      }));
      const source = decodeProductionPlanningResponse(projection());
      if (source.schema !== PRODUCTION_PLANNING_PROJECTION_SCHEMA)
        throw new Error("fixture");
      await expect(
        createProductionPlanningClient({ fetchApi }).send(
          "prepare",
          "read_plan",
          planningSelectors(source),
        ),
      ).rejects.toThrow();
    },
  );
  it("rejects a foreign schema and every unexpected response field", () => {
    expect(() =>
      decodeProductionPlanningResponse({
        ...projection(),
        schema: "h3.context.production_planning.projection.v0",
      }),
    ).toThrow();
    expect(() =>
      decodeProductionPlanningResponse({ ...projection(), context_report: {} }),
    ).toThrow();
  });
  it("checks complete ordered segment duration, closure and importability", () => {
    expect(decodeProductionPlanningResponse(proposed())).toEqual(proposed());
    for (const change of [
      (value: ReturnType<typeof proposed>) => {
        value.proposal.segments[1]!.ordinal = 1;
      },
      (value: ReturnType<typeof proposed>) => {
        value.proposal.segments[1]!.duration_seconds = 9;
      },
      (value: ReturnType<typeof proposed>) => {
        value.proposal.segments[1]!.segment_id = "segment_1";
      },
      (value: ReturnType<typeof proposed>) => {
        value.proposal.importable = false;
      },
    ]) {
      const value = proposed();
      change(value);
      expect(() => decodeProductionPlanningResponse(value)).toThrow();
    }
  });
  it("rejects refusal without interpreting arbitrary response bodies or retrying", async () => {
    const json = vi.fn(async () => ({ error: "anything_else" }));
    const fetchApi = vi.fn(async () => ({ ok: false, status: 409, json }));
    await expect(
      createProductionPlanningClient({ fetchApi }).send(
        "prepare",
        "prepare_context",
        prepare,
      ),
    ).rejects.toMatchObject({ status: 409, code: undefined });
    expect(fetchApi).toHaveBeenCalledOnce();
  });

  it("reads a refusal body only where the route puts a code", async () => {
    const json = vi.fn(async () => ({ error: "planning_source_mismatch" }));
    const refusedWith = (status: number) =>
      createProductionPlanningClient({
        fetchApi: vi.fn(async () => ({ ok: false, status, json })),
      }).send("prepare", "prepare_context", prepare);

    // A Prepare refused for any other status carries no code, so its body is not read.
    await expect(refusedWith(422)).rejects.toMatchObject({ code: undefined });
    expect(json).not.toHaveBeenCalled();
    await expect(refusedWith(409)).rejects.toMatchObject({
      status: 409,
      code: "planning_source_mismatch",
    });
  });
});

describe("continuous joins in the planning codec", () => {
  const source = decodeProductionPlanningResponse(projection());
  if (source.schema !== PRODUCTION_PLANNING_PROJECTION_SCHEMA)
    throw new Error("fixture");
  const propose = {
    ...planningSelectors(source),
    admission_id: "admission_owned",
  };
  const encode = (
    action: "prepare_context" | "propose",
    payload: Record<string, unknown>,
  ) => encodeProductionPlanningAction("request", action, payload).payload;

  it("keeps an existing payload exact and admits the join setting as an optional member", () => {
    expect(encode("prepare_context", prepare)).toEqual(prepare);
    expect(encode("propose", propose)).toEqual(propose);
    for (const joins of ["continuous", "cuts"])
      expect(
        encode("prepare_context", { ...prepare, segment_joins: joins }),
      ).toEqual({ ...prepare, segment_joins: joins });
    for (const joins of ["continuously", "", 1, null, ["cuts"]])
      expect(() =>
        encode("prepare_context", { ...prepare, segment_joins: joins }),
      ).toThrow();
    // Each optional member belongs to one action only.
    expect(() =>
      encode("propose", { ...propose, segment_joins: "cuts" }),
    ).toThrow();
    expect(() =>
      encode("prepare_context", {
        ...prepare,
        cut_boundaries_milliseconds: [10000],
      }),
    ).toThrow();
  });

  it("admits a switch only as a short ascending list of whole milliseconds", () => {
    expect(
      encode("propose", {
        ...propose,
        cut_boundaries_milliseconds: [10000, 40000],
      }),
    ).toEqual({ ...propose, cut_boundaries_milliseconds: [10000, 40000] });
    expect(
      encode("propose", { ...propose, cut_boundaries_milliseconds: [] }),
    ).toEqual({ ...propose, cut_boundaries_milliseconds: [] });
    for (const switched of [
      [40000, 10000],
      [10000, 10000],
      [0],
      [60000],
      [1.5],
      ["10000"],
      10000,
      Array.from({ length: 15 }, (_, index) => (index + 1) * 1000),
    ])
      expect(() =>
        encode("propose", {
          ...propose,
          cut_boundaries_milliseconds: switched,
        }),
      ).toThrow();
  });

  it("decodes the join setting and each segment's join, and nothing else", () => {
    const joined = proposed();
    joined.proposal.segments[1] = {
      ...joined.proposal.segments[1]!,
      join_policy: "continuation_v1",
    };
    expect(decodeProductionPlanningResponse(joined)).toEqual(joined);
    expect(
      decodeProductionPlanningResponse({
        ...projection(),
        segment_joins: "cuts",
      }),
    ).toEqual({ ...projection(), segment_joins: "cuts" });
    const { segment_joins: _omitted, ...withoutJoins } = projection();
    for (const value of [
      withoutJoins,
      { ...projection(), segment_joins: "sometimes" },
    ])
      expect(() => decodeProductionPlanningResponse(value)).toThrow();
    for (const change of [
      (value: ReturnType<typeof proposed>) => {
        // The first segment has no predecessor to join.
        value.proposal.segments[0]!.join_policy = "continuation_v1";
      },
      (value: ReturnType<typeof proposed>) => {
        value.proposal.segments[1]!.join_policy = "continuous";
      },
      (value: ReturnType<typeof proposed>) => {
        delete (value.proposal.segments[1] as Record<string, unknown>)
          .join_policy;
      },
    ]) {
      const value = proposed();
      change(value);
      expect(() => decodeProductionPlanningResponse(value)).toThrow();
    }
  });

  it("joins the first segment exactly when the plan continues a video", () => {
    const opening_source = {
      width: 1280,
      height: 720,
      duration_milliseconds: 8_000,
      has_sound: false,
    };
    const joined = proposed();
    joined.proposal.segments[0]!.join_policy = "continuation_v1";
    expect(
      decodeProductionPlanningResponse({ ...joined, opening_source }),
    ).toEqual({ ...joined, opening_source });
    // Neither half without the other.
    expect(() => decodeProductionPlanningResponse(joined)).toThrow();
    expect(() =>
      decodeProductionPlanningResponse({ ...proposed(), opening_source }),
    ).toThrow();
    // A fixed length that cannot be joined keeps a cut first segment, and is blocked.
    const blocked = proposed();
    const value = {
      ...blocked,
      opening_source,
      proposal: {
        ...blocked.proposal,
        importable: false,
        blocker_codes: ["fixed_segment_too_long_to_continue"],
      },
    };
    expect(decodeProductionPlanningResponse(value)).toEqual(value);
  });

  it("counts the join to the user's video, which has no boundary receipt", () => {
    const joined = proposed();
    joined.proposal.segments[0]!.join_policy = "continuation_v1";
    const plan = {
      segment_ids: ["segment_1", "segment_2"],
      cut_boundary_receipts: [],
    } as unknown as AutomaticPlanProjection;
    const successors = (
      imported: AutomaticPlanProjection,
      projected: unknown,
    ) => [
      ...continuousJoinSuccessors(
        imported,
        projected as PlanningProjection | null,
      ),
    ];
    expect(successors(plan, joined)).toEqual(["segment_1"]);
    expect(successors(plan, proposed())).toEqual([]);
    expect(successors(plan, null)).toEqual([]);
    // A projection of another plan says nothing about this one.
    expect(
      successors(
        { ...plan, segment_ids: ["other"] } as AutomaticPlanProjection,
        joined,
      ),
    ).toEqual([]);
  });

  it.each([
    "continuation_head_not_quiet",
    "continuation_shot_change_too_late",
    "fixed_segment_too_long_to_continue",
  ])("decodes the %s blocker on a proposal that is not importable", (code) => {
    const value = proposed();
    value.proposal.importable = false;
    value.proposal.blocker_codes = [code] as never;
    expect(decodeProductionPlanningResponse(value)).toEqual(value);
  });

  it("decodes a proposal that carries every blocker at once", () => {
    const value = proposed();
    value.proposal.importable = false;
    value.proposal.blocker_codes = [
      "hard_content_crosses_boundary",
      "native_mapping_unavailable",
      "required_asset_missing",
      "managed_execution_qualification_pending",
      "managed_execution_unsupported",
      "local_reference_unavailable",
      "sequence_reference_capacity_exceeded",
      "continuation_head_not_quiet",
      "fixed_segment_too_long_to_continue",
      "continuation_shot_change_too_late",
    ] as never;
    expect(decodeProductionPlanningResponse(value)).toEqual(value);
  });

  it.each([
    [{}, "cuts"],
    [{ segment_joins: "cuts" }, "continuous"],
    [{ segment_joins: "continuous" }, "cuts"],
  ])(
    "rejects a prepare response whose join setting differs from the request %j",
    async (requested, answered) => {
      const fetchApi = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ...projection(), segment_joins: answered }),
      }));
      await expect(
        createProductionPlanningClient({ fetchApi }).send(
          "prepare",
          "prepare_context",
          { ...prepare, ...requested },
        ),
      ).rejects.toThrow();
    },
  );

  it("adopts a prepare response that echoes the requested join setting", async () => {
    const fetchApi = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ...projection(), segment_joins: "cuts" }),
    }));
    const result = await createProductionPlanningClient({ fetchApi }).send(
      "prepare",
      "prepare_context",
      { ...prepare, segment_joins: "cuts" },
    );
    expect(result).toEqual({ ...projection(), segment_joins: "cuts" });
  });
});

describe("the identity receipt of an opening video", () => {
  const selection = (length: number) => ({
    ...prepare,
    opening_source: {
      locator: "clip.mp4",
      source_identity: {
        schema: "h3.context.input_geometry.receipt.v3",
        kind: "video",
        receipt_handle: `ig_${"a".repeat(length)}`,
        source_fingerprint: fp,
      },
    },
  });
  const encode = (length: number) =>
    encodeProductionPlanningAction(
      "prepare",
      "prepare_context",
      selection(length),
    );

  // The server issues `secrets.token_urlsafe(40)`, which is 54 characters.
  it.each([32, 54, 96])("takes a handle of %i characters", (length) => {
    expect(encode(length).payload.opening_source).toEqual(
      selection(length).opening_source,
    );
  });
  it.each([31, 97])("refuses a handle of %i characters", (length) => {
    expect(() => encode(length)).toThrow();
  });
});
