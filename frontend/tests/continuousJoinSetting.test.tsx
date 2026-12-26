/**
 * The join setting, the per-boundary switch, the continuation fact of readiness and the label of a
 * continuous join, in the browser.
 *
 * Readiness is the only place the browser learns whether this host can join segments
 * continuously, and it can be asked only for an imported plan. So the setting is offered from the
 * start; a report that continuation is unavailable disables it and sets the next plan to cuts, and
 * a later report that it is available enables it again without changing what the user chose.
 */
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import { fill, nleCopy } from "../src/components/nle/nleCopy";
import { plainReason } from "../src/components/plainReasons";
import { ProductionWorkbench } from "../src/components/ProductionWorkbench";
import { productionStateLabel } from "../src/components/productionStateLabels";
import {
  CONTINUATION_UNAVAILABLE_REASONS,
  type ContinuationUnavailableReason,
  type ManagedReadiness,
} from "../src/contracts/managedQualificationCodec";
import type {
  AutomaticPlanProjection,
  PlanningProjection,
} from "../src/contracts/productionPlanningCodec";
import { decodeProductionWorkbenchProjection } from "../src/contracts/productionWorkbenchCodec";
import {
  ManagedSequenceClientError,
  createManagedSequenceClient,
  type ManagedSequenceAction,
} from "../src/host/managedSequenceClient";
import { SUPPORTED_LOCALES, type Locale } from "../src/i18n/catalog";
import {
  createNleWorkspacePlanning,
  type NlePlanningSessionCore,
} from "../src/lifecycle/nleWorkspacePlanning";
import {
  initialNlePlanningState,
  initialNleReadinessState,
  initialNleWorkspaceState,
  type NlePlanningState,
  type NleReadinessState,
  type NleWorkspaceState,
} from "../src/state/nleWorkspaceState";
import { cutReceipt, joinReceipt } from "./support/continuationFixtures";
import {
  CONTEXT_HANDLE,
  HANDLE,
  fp,
  plan,
  planningProjection,
  productionProjection,
  readyReadiness,
} from "./support/nleSequenceFixture";
import {
  bindingFixture,
  expandedState,
  spyActions,
} from "./support/nleWorkspaceBinding";
import {
  ROWS,
  spineBoundaries,
  spineEnding,
} from "./e2e/host/continuousSequenceChecks";
import wireCases from "./fixtures/delivered_geometry_wire_cases.json";
import { unavailableProductionAssemblyWire } from "./support/productionAssemblyWire";

afterEach(cleanup);

function readiness(
  available: boolean,
  reason: ContinuationUnavailableReason | null = available
    ? null
    : "guide_node",
): ManagedReadiness {
  const wire = readyReadiness() as unknown as ManagedReadiness;
  return {
    ...wire,
    qualification: {
      ...wire.qualification!,
      continuation: {
        schema: "h3.context.continuation_readiness.v1",
        available,
        reason,
      },
    },
  };
}

/** A proposal of three 5 s segments: the second continues the first, the third is a cut. */
function joinedProposal(
  joins: readonly ("cut" | "continuation_v1")[] = [
    "cut",
    "continuation_v1",
    "cut",
  ],
  modes: readonly string[] = ["t2va", "t2va", "t2va"],
): PlanningProjection {
  return planningProjection({
    admission_id: "admission_owned",
    proposal: {
      proposal_id: "proposal_owned",
      revision: 1,
      fingerprint: fp("6"),
      importable: true,
      blocker_codes: [],
      start_hold_codes: ["managed_execution_qualification_pending"],
      segments: joins.map((join_policy, index) => ({
        segment_id: `segment_${index + 1}`,
        ordinal: index + 1,
        task_mode: modes[index],
        duration_seconds: 5,
        join_policy,
        local_prompt: "A blue sphere turns.",
      })),
    },
  }) as unknown as PlanningProjection;
}

/** The real planning slice over a session state held here; the server is the mocked client. */
function planningSlice(planning: Partial<NlePlanningState> = {}) {
  let state: NleWorkspaceState = {
    ...initialNleWorkspaceState,
    planning: Object.freeze({ ...initialNlePlanningState, ...planning }),
  };
  const send = vi.fn(async (..._args: unknown[]): Promise<unknown> =>
    planningProjection(),
  );
  const core = {
    ctx: {
      deps: { productionPlanningClient: { send } },
      actions: { runProductionIntent: vi.fn() },
    },
    state: () => state,
    patch: (next: Partial<NleWorkspaceState>) => {
      state = { ...state, ...next };
    },
    nextRequestId: (prefix: string) => `${prefix}.1`,
    productionProjection: () => ({
      workspaceHandle: HANDLE,
      workspaceRevision: 2,
      workspaceFingerprint: fp("a"),
      segments: [],
    }),
    contextProjection: () => ({
      workspace_id: CONTEXT_HANDLE,
      report_revision: 0,
      report_fingerprint: fp("a"),
    }),
  } as unknown as NlePlanningSessionCore;
  return {
    slice: createNleWorkspacePlanning(core),
    planning: () => state.planning,
    send,
  };
}

const payloadOf = (send: ReturnType<typeof vi.fn>, call: number) =>
  send.mock.calls[call]![2] as Record<string, unknown>;

describe("the join setting", () => {
  it("prepares the default without the member, and any other setting with it", async () => {
    const subject = planningSlice();
    await subject.slice.nlePrepareContext();
    expect(subject.send.mock.calls[0]![1]).toBe("prepare_context");
    expect(Object.hasOwn(payloadOf(subject.send, 0), "segment_joins")).toBe(
      false,
    );

    subject.slice.nleSetSegmentJoins("cuts");
    // Prepare binds the setting, so a change asks for a new prepare.
    expect(subject.planning()).toMatchObject({
      segmentJoins: "cuts",
      projection: null,
      status: "idle",
    });
    subject.send.mockResolvedValueOnce(
      planningProjection({ segment_joins: "cuts" }),
    );
    await subject.slice.nlePrepareContext();
    expect(payloadOf(subject.send, 1)).toMatchObject({ segment_joins: "cuts" });
    expect(subject.planning().segmentJoins).toBe("cuts");
  });

  it("is set to cuts and refuses Continuous after a report that continuation is unavailable", () => {
    const subject = planningSlice();
    subject.slice.nleAdoptContinuationReadiness(
      readiness(false, "guide_schema"),
    );
    expect(subject.planning()).toMatchObject({
      continuationUnavailable: "guide_schema",
      segmentJoins: "cuts",
    });
    subject.slice.nleSetSegmentJoins("continuous");
    expect(subject.planning().segmentJoins).toBe("cuts");
  });

  it("enables Continuous again on a report that it is available, without changing the choice", () => {
    const subject = planningSlice();
    subject.slice.nleAdoptContinuationReadiness(readiness(false));
    subject.slice.nleAdoptContinuationReadiness(readiness(true));
    expect(subject.planning()).toMatchObject({
      continuationUnavailable: null,
      segmentJoins: "cuts",
    });
    subject.slice.nleSetSegmentJoins("continuous");
    expect(subject.planning().segmentJoins).toBe("continuous");
    // A user who chose cuts keeps cuts through an available report.
    subject.slice.nleSetSegmentJoins("cuts");
    subject.slice.nleAdoptContinuationReadiness(readiness(true));
    expect(subject.planning().segmentJoins).toBe("cuts");
  });

  it("keeps the setting and the fact through a target edit, and ignores a held report", () => {
    const subject = planningSlice();
    subject.slice.nleAdoptContinuationReadiness(
      readiness(false, "host_modules"),
    );
    subject.slice.nleSetTargetSeconds(30);
    expect(subject.planning()).toMatchObject({
      targetSeconds: 30,
      continuationUnavailable: "host_modules",
      segmentJoins: "cuts",
    });
    const before = subject.planning();
    subject.slice.nleAdoptContinuationReadiness({
      ...readiness(true),
      status: "held",
      reason: "qualification_unavailable",
      qualification_fingerprint: null,
      qualification: null,
    });
    expect(subject.planning()).toBe(before);
  });
});

describe("the per-boundary switch", () => {
  const proposed = () =>
    planningSlice({
      status: "proposed",
      projection: joinedProposal(),
      boundWorkspaceFingerprint: fp("a"),
    });

  it("switches a continuous boundary to a cut and restores it, at its running start", async () => {
    const subject = proposed();
    subject.send.mockResolvedValueOnce(joinedProposal(["cut", "cut", "cut"]));
    await subject.slice.nleSwitchJoinBoundary(5_000);
    expect(subject.send.mock.calls[0]![1]).toBe("propose");
    expect(payloadOf(subject.send, 0).cut_boundaries_milliseconds).toEqual([
      5_000,
    ]);
    expect(subject.planning().cutBoundaries).toEqual([5_000]);

    subject.send.mockResolvedValueOnce(joinedProposal());
    await subject.slice.nleSwitchJoinBoundary(5_000);
    expect(
      Object.hasOwn(payloadOf(subject.send, 1), "cut_boundaries_milliseconds"),
    ).toBe(false);
    expect(subject.planning().cutBoundaries).toEqual([]);
  });

  it("never switches a boundary the plan made a cut, nor one that is not a boundary", async () => {
    const subject = proposed();
    await subject.slice.nleSwitchJoinBoundary(10_000);
    await subject.slice.nleSwitchJoinBoundary(0);
    await subject.slice.nleSwitchJoinBoundary(2_500);
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("keeps the shown switches when the server refuses one", async () => {
    const subject = proposed();
    subject.send.mockRejectedValueOnce(
      Object.assign(new Error("stale"), { status: 409 }),
    );
    await subject.slice.nleSwitchJoinBoundary(5_000);
    expect(subject.planning()).toMatchObject({
      cutBoundaries: [],
      error: "planning_refused_409",
    });
  });
});

describe("the refusal codes a continuous plan can meet", () => {
  async function refusalCode(
    action: ManagedSequenceAction,
    payload: Record<string, unknown>,
    body: unknown,
  ): Promise<string> {
    const fetchApi = vi.fn(async () => ({
      ok: false,
      status: 409,
      headers: { get: () => null },
      json: async () => body,
    }));
    const client = createManagedSequenceClient({ fetchApi });
    try {
      await client.send("request.1", action, payload);
    } catch (error) {
      expect(error).toBeInstanceOf(ManagedSequenceClientError);
      // The server's refusal is what is read here, so the request must have reached it.
      if (action === "bind_prepared_child")
        expect(fetchApi).toHaveBeenCalledTimes(1);
      return (error as ManagedSequenceClientError).code;
    }
    throw new Error("the refusal was not raised");
  }

  it.each([
    ["start_sequence", {}, "qualification_continuation_unavailable"],
    [
      "start_sequence",
      { media_bindings: [] },
      "qualification_continuation_unavailable",
    ],
    ["authorize_sequence", {}, "continuation_unavailable"],
    ["prepare_sequence_child", {}, "continuation_unavailable"],
    ["prepare_sequence_child", {}, "sequence_media_changed"],
    ["prepare_sequence_child", {}, "sequence_media_unavailable"],
    ["start_sequence", { opening_source: {} }, "sequence_media_changed"],
    ["start_sequence", { opening_source: {} }, "sequence_media_unavailable"],
  ] as const)("passes %s's own code %j %s", async (action, payload, code) => {
    expect(await refusalCode(action, payload, { error: code })).toBe(code);
  });

  it.each([
    [
      "authorize_sequence",
      {},
      { error: "qualification_continuation_unavailable" },
    ],
    [
      "prepare_sequence_child",
      {},
      { error: "qualification_continuation_unavailable" },
    ],
    ["start_sequence", {}, { error: "continuation_unavailable" }],
    ["start_sequence", {}, { error: "sequence_media_changed" }],
    [
      "bind_prepared_child",
      { observation: { owned_node_ids: ["1"], owned_link_ids: [] } },
      { error: "continuation_unavailable" },
    ],
    ["authorize_sequence", {}, { error: "workspace_busy" }],
    [
      "authorize_sequence",
      {},
      { error: "continuation_unavailable", detail: "x" },
    ],
    ["start_sequence", {}, "qualification_continuation_unavailable"],
  ] as const)(
    "keeps %s's refusal %#  generic when the code is not its own",
    async (action, payload, body) => {
      expect(await refusalCode(action, payload, body)).toBe(
        "managed_sequence_rejected",
      );
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "has typed copy for both codes in %s",
    (locale) => {
      const fallback = plainReason(locale, "sequence", "an_unknown_code");
      for (const code of [
        "qualification_continuation_unavailable",
        "continuation_unavailable",
      ]) {
        const sentence = plainReason(locale, "sequence", code);
        expect(sentence).not.toBe(fallback);
        expect(sentence).not.toContain(code);
        if (locale !== "en")
          expect(sentence).not.toBe(plainReason("en", "sequence", code));
      }
    },
  );
});

describe.each(SUPPORTED_LOCALES)("the planning section in %s", (locale) => {
  const text = nleCopy(locale).sequence;

  function section(
    planning: Partial<NlePlanningState>,
    readinessState: NleReadinessState = initialNleReadinessState,
  ) {
    const actions = {
      ...spyActions(),
      setSegmentJoins: vi.fn(),
      switchJoinBoundary: vi.fn(async () => undefined),
    };
    const rendered = render(
      <NlePlanningSection
        locale={locale as Locale}
        planning={{ ...initialNlePlanningState, ...planning }}
        readiness={readinessState}
        workspaceFingerprint={fp("a")}
        enabled
        actions={actions}
      />,
    );
    return { actions, container: rendered.container };
  }

  const select = (container: HTMLElement) =>
    container.querySelector<HTMLSelectElement>(
      '[data-h3-nle-control="planning.segment_joins"]',
    )!;

  it("offers Continuous by default and sends a change as the setting", () => {
    const { actions, container } = section({});
    const control = select(container);
    expect(control.value).toBe("continuous");
    expect(
      [...control.options].map((option) => [option.value, option.disabled]),
    ).toEqual([
      ["continuous", false],
      ["cuts", false],
    ]);
    expect(
      container.querySelector('[data-h3-nle-status="planning-continuation"]'),
    ).toBeNull();
    fireEvent.change(control, { target: { value: "cuts" } });
    expect(actions.setSegmentJoins).toHaveBeenCalledWith("cuts");
  });

  it.each(CONTINUATION_UNAVAILABLE_REASONS)(
    "disables Continuous and names the missing capability %s",
    (reason) => {
      const { container } = section({
        segmentJoins: "cuts",
        continuationUnavailable: reason,
      });
      const control = select(container);
      expect(control.value).toBe("cuts");
      expect(control.options[0]!.disabled).toBe(true);
      const note = container.querySelector(
        '[data-h3-nle-status="planning-continuation"]',
      )!;
      expect(note.getAttribute("data-code")).toBe(reason);
      expect(note.textContent).toBe(
        fill(text.continuationUnavailable, {
          reason: text.continuationReasons[reason],
        }),
      );
    },
  );

  it("names every missing capability in its own words, never in internal terms", () => {
    const sentences = CONTINUATION_UNAVAILABLE_REASONS.map(
      (reason) => text.continuationReasons[reason],
    );
    expect(new Set(sentences).size).toBe(sentences.length);
    for (const sentence of sentences)
      expect(sentence).not.toMatch(
        /handle|tail|receipt|route|fingerprint|probe|sch_|r_g_l|torch|FRAME_/iu,
      );
  });

  it("shows each boundary's join, switches a continuous one and restores a switched one", () => {
    const joined = section({
      status: "proposed",
      projection: joinedProposal(),
      boundWorkspaceFingerprint: fp("a"),
    });
    const rows = [...joined.container.querySelectorAll("[data-h3-nle-join]")];
    expect(
      rows.map((row) => [
        row.getAttribute("data-h3-nle-join"),
        row.querySelector("small")?.textContent,
      ]),
    ).toEqual([
      ["continuation_v1", fill(text.boundaryJoin, { previous: 1 })],
      ["cut", fill(text.boundaryCut, { previous: 2 })],
    ]);
    const switches = joined.container.querySelectorAll(
      '[data-h3-nle-control="planning.switch_join"]',
    );
    expect(switches).toHaveLength(1);
    expect(switches[0]!.getAttribute("aria-label")).toBe(
      fill(text.switchToCutLabel, { previous: 1, ordinal: 2 }),
    );
    // The button stands in the strip of the boundary it switches: the first one, at 5 000 ms.
    expect(switches[0]!.closest("[data-h3-nle-join]")).toBe(rows[0]);
    fireEvent.click(switches[0]!);
    expect(joined.actions.switchJoinBoundary).toHaveBeenCalledWith(5_000);
    cleanup();

    const switched = section({
      status: "proposed",
      projection: joinedProposal(["cut", "cut", "cut"]),
      boundWorkspaceFingerprint: fp("a"),
      cutBoundaries: [5_000],
    });
    const restore = within(switched.container).getByRole("button", {
      name: fill(text.restoreJoinLabel, { previous: 1, ordinal: 2 }),
    });
    expect(
      switched.container.querySelector(
        '[data-h3-nle-join-switched="true"] > small',
      )?.textContent,
    ).toBe(fill(text.boundarySwitched, { previous: 1 }));
    expect(restore.closest("[data-h3-nle-join]")).toBe(
      switched.container.querySelector("[data-h3-nle-join]"),
    );
    fireEvent.click(restore);
    expect(switched.actions.switchJoinBoundary).toHaveBeenCalledWith(5_000);
  });

  // The notice follows the joinable modes the backend decides with: every segment in one and the
  // same member of CONTINUOUS_TASK_MODES. A plan of the user's own references is all Ref2VA and
  // joins continuously, so telling it that every boundary is a cut would be false.
  const joinsNotice = (modes: readonly string[]) => {
    const { container } = section({
      status: "proposed",
      projection: joinedProposal(undefined, modes),
      boundWorkspaceFingerprint: fp("a"),
    });
    const notice = container.querySelector(
      '[data-h3-nle-status="planning-joins-mode"]',
    );
    const shown = notice?.textContent ?? null;
    cleanup();
    return shown;
  };

  it("says that a plan with frames keeps every boundary a cut", () => {
    expect(joinsNotice(["i2va", "t2va", "t2va"])).toBe(text.joinsTextOnly);
    expect(joinsNotice(["fl2va", "fl2va", "fl2va"])).toBe(text.joinsTextOnly);
    // One and the same mode: two modes that can each join do not join each other.
    expect(joinsNotice(["t2va", "ref2va", "ref2va"])).toBe(text.joinsTextOnly);
  });

  it("says nothing of a plan whose segments are all in one continuous mode", () => {
    expect(joinsNotice(["t2va", "t2va", "t2va"])).toBeNull();
    expect(joinsNotice(["ref2va", "ref2va", "ref2va"])).toBeNull();
  });

  it("gives the remedy at readiness when a continuous plan meets a host without continuation", () => {
    const joinedPlan = plan({
      cut_boundary_receipts: [
        joinReceipt("segment.one", "segment.two", 10_000),
      ] as unknown as AutomaticPlanProjection["cut_boundary_receipts"],
    });
    const cutPlan = plan({
      cut_boundary_receipts: [
        cutReceipt("segment.one", "segment.two", 10_000),
      ] as unknown as AutomaticPlanProjection["cut_boundary_receipts"],
    });
    const checked = (available: boolean): NleReadinessState => ({
      status: "ready",
      readiness: readiness(available, available ? null : "layout_behaviour"),
      boundPlanFingerprint: joinedPlan.plan_fingerprint,
      error: null,
    });
    const planned = (value: AutomaticPlanProjection) => ({
      status: "imported" as const,
      plan: value,
      boundWorkspaceFingerprint: fp("a"),
    });
    const remedy = (container: HTMLElement) =>
      container.querySelector('[data-h3-nle-status="readiness-continuation"]');

    const unavailable = section(planned(joinedPlan), checked(false));
    expect(remedy(unavailable.container)?.getAttribute("data-code")).toBe(
      "layout_behaviour",
    );
    expect(remedy(unavailable.container)?.textContent).toBe(
      fill(text.continuationRemedy, {
        reason: text.continuationReasons.layout_behaviour,
      }),
    );
    cleanup();
    expect(
      remedy(section(planned(joinedPlan), checked(true)).container),
    ).toBeNull();
    cleanup();
    expect(
      remedy(section(planned(cutPlan), checked(false)).container),
    ).toBeNull();
  });
});

describe.each(SUPPORTED_LOCALES)("the Sequence tab in %s", (locale) => {
  const text = nleCopy(locale).sequence;

  function threeSegments() {
    const base = productionProjection();
    const first = base.segments[0]!;
    return {
      ...base,
      segments: ["segment.one", "segment.two", "segment.three"].map(
        (segmentId, index) => ({ ...first, segmentId, ordinal: index + 1 }),
      ),
    };
  }

  function boundaryRows(receipts: readonly unknown[]) {
    const rendered = render(
      <NleSequencePanel
        binding={bindingFixture({
          locale: locale as Locale,
          production: { status: "ready", projection: threeSegments() },
          state: expandedState({
            planning: {
              ...initialNlePlanningState,
              status: "imported",
              plan: plan({
                segment_ids: ["segment.one", "segment.two", "segment.three"],
                cut_boundary_receipts:
                  receipts as AutomaticPlanProjection["cut_boundary_receipts"],
              }),
              boundWorkspaceFingerprint: fp("a"),
            },
          }),
        })}
      />,
    );
    return [...rendered.container.querySelectorAll("[data-h3-nle-join]")].map(
      (row) => [row.getAttribute("data-h3-nle-join"), row.textContent],
    );
  }

  it("shows the join or cut at each boundary of a plan with a continuous join", () => {
    expect(
      boundaryRows([
        joinReceipt("segment.one", "segment.two", 4_000),
        cutReceipt("segment.two", "segment.three", 8_000),
      ]),
    ).toEqual([
      ["continuation_v1", fill(text.boundaryJoin, { previous: 1 })],
      ["cut", fill(text.boundaryCut, { previous: 2 })],
    ]);
  });

  it("adds nothing to a plan whose every boundary is a cut", () => {
    expect(
      boundaryRows([
        cutReceipt("segment.one", "segment.two", 4_000),
        cutReceipt("segment.two", "segment.three", 8_000),
      ]),
    ).toEqual([]);
  });
});

describe.each(SUPPORTED_LOCALES)(
  "the workbench label of a boundary in %s",
  (locale) => {
    const handoff = productionStateLabel(
      locale,
      "boundaryKind",
      "native_handoff",
    );
    const joined = productionStateLabel(
      locale,
      "boundaryKind",
      "continuation_v1",
    );

    function workbench(selected: readonly string[] = []) {
      const segment = (ordinal: number) => ({
        segment_id: `segment_${ordinal}`,
        ordinal,
        task_mode: "t2va",
        duration: {
          duration_milliseconds: 5_000,
          delivered_milliseconds: 5_000,
          frame_count: 124,
          snapped: false,
        },
        relation: ordinal === 1 ? "independent" : "predecessor",
        predecessor_segment_id: ordinal === 1 ? null : `segment_${ordinal - 1}`,
        boundary_kind: ordinal === 1 ? "independent" : "native_handoff",
        closure_state: "clean",
        job_state: "planned",
        artifact_state: "unavailable",
        continuity_state: "unavailable",
        delivered_geometry: null,
      });
      return decodeProductionWorkbenchProjection({
        schema: "h3.context.production_workbench.projection.v1",
        workspace_handle: HANDLE,
        workspace_id: "workspace_actual",
        workspace_revision: 2,
        workspace_fingerprint: fp("a"),
        segments: [segment(1), segment(2), segment(3)],
        selected_segment_ids: selected,
        run: { state: "unavailable", completed: 0, total: 3 },
        generation_sequence: null,
        reconstruction: { state: "unavailable" },
        assembly: unavailableProductionAssemblyWire(),
        authority_versions: [],
        outputs: [],
        allowed_actions: ["read_projection"],
        blocker_codes: [],
        limits: { max_segments: 64, max_outputs: 65 },
      });
    }

    /** A live plan that joins segment 2 to segment 1; segment 3's boundary is the plan's cut. */
    function livePlan(workspaceFingerprint = fp("a")): NlePlanningState {
      return {
        ...initialNlePlanningState,
        status: "imported",
        plan: plan({
          workspace_fingerprint: workspaceFingerprint,
          segment_ids: ["segment_1", "segment_2", "segment_3"],
          cut_boundary_receipts: [
            joinReceipt("segment_1", "segment_2", 5_000),
            cutReceipt("segment_2", "segment_3", 10_000),
          ] as unknown as AutomaticPlanProjection["cut_boundary_receipts"],
        }),
        boundWorkspaceFingerprint: workspaceFingerprint,
      };
    }

    function spines(planning?: NlePlanningState, selected?: readonly string[]) {
      const rendered = render(
        <ProductionWorkbench
          locale={locale as Locale}
          state={{ status: "ready", projection: workbench(selected) }}
          onIntent={vi.fn()}
          planning={
            planning === undefined
              ? undefined
              : {
                  state: expandedState({ planning }),
                  contextAvailable: true,
                  actions: spyActions(),
                }
          }
        />,
      );
      return rendered.container;
    }

    const spineNames = (container: HTMLElement) =>
      [...container.querySelectorAll(".h3p-sp")].map(
        (spine) => spine.getAttribute("aria-label") ?? "",
      );

    it("labels a continuous join of the live plan as the join, and every other handoff as before", () => {
      const names = spineNames(spines(livePlan()));
      expect(names).toHaveLength(3);
      expect(names[1]).toContain(joined);
      expect(names[1]).not.toContain(handoff);
      expect(names[2]).toContain(handoff);
      expect(names[2]).not.toContain(joined);
    });

    it("keeps the relation on the state marks, so only the words change", () => {
      const container = spines(livePlan());
      const boundaryMarks = [...container.querySelectorAll(".h3p-sp")].map(
        (spine) => spine.querySelectorAll("i")[4]?.getAttribute("data-state"),
      );
      expect(boundaryMarks).toEqual([
        "independent",
        "native_handoff",
        "native_handoff",
      ]);
    });

    it("labels the selected joined segment's boundary row as the join", () => {
      const container = spines(livePlan(), ["segment_2"]);
      const row = container.querySelector('dd[data-state="native_handoff"]');
      expect(row?.textContent).toBe(joined);
      expect(row?.getAttribute("title")).toBe("native_handoff");
    });

    it("names every handoff by its relation without a plan, or with a plan of another workspace", () => {
      for (const planning of [undefined, livePlan(fp("f"))]) {
        const names = spineNames(spines(planning));
        expect(names[1]).toContain(handoff);
        expect(names[2]).toContain(handoff);
        expect(names.join(" ")).not.toContain(joined);
        cleanup();
      }
    });
  },
);

// A published run names its own boundary: the trim it delivered decides whenever a run exists, and
// a live plan names only a joined boundary that has not run yet. The runs come from the shared
// fixture's accepted cases, which are the server's own output.
describe.each(SUPPORTED_LOCALES)(
  "the workbench label of a boundary from its published run in %s",
  (locale) => {
    type GeometryCase = Readonly<{
      duration: Record<string, unknown>;
      delivered_geometry: Record<string, unknown>;
    }>;
    type Run =
      | "joined"
      | "joined_after_a_selection_change"
      | "cut"
      | "degraded_join_at_its_cut_shape"
      | null;
    const runs = wireCases.accepted as Record<string, GeometryCase>;
    const handoff = productionStateLabel(
      locale,
      "boundaryKind",
      "native_handoff",
    );
    const joined = productionStateLabel(
      locale,
      "boundaryKind",
      "continuation_v1",
    );

    /** Segments 1 to 3 of one workspace; segments 2 and 3 hold the given published runs, or none. */
    function workbench(
      second: Run,
      third: Run,
      selected: readonly string[] = [],
    ) {
      const segment = (ordinal: number, run: Run) => {
        const published = run === null ? undefined : runs[run];
        return {
          segment_id: `segment_${ordinal}`,
          ordinal,
          task_mode: "t2va",
          duration: published?.duration ?? {
            duration_milliseconds: 5_000,
            delivered_milliseconds: 5_000,
            frame_count: 124,
            snapped: false,
          },
          relation: ordinal === 1 ? "independent" : "predecessor",
          predecessor_segment_id:
            ordinal === 1 ? null : `segment_${ordinal - 1}`,
          boundary_kind: ordinal === 1 ? "independent" : "native_handoff",
          closure_state: "clean",
          job_state: published === undefined ? "planned" : "clean",
          artifact_state: published === undefined ? "unavailable" : "complete",
          continuity_state: "unavailable",
          delivered_geometry: published?.delivered_geometry ?? null,
        };
      };
      return decodeProductionWorkbenchProjection({
        schema: "h3.context.production_workbench.projection.v1",
        workspace_handle: HANDLE,
        workspace_id: "workspace_actual",
        workspace_revision: 2,
        workspace_fingerprint: fp("a"),
        segments: [
          segment(1, second === null && third === null ? null : "cut"),
          segment(2, second),
          segment(3, third),
        ],
        selected_segment_ids: selected,
        run: { state: "unavailable", completed: 0, total: 3 },
        generation_sequence: null,
        reconstruction: { state: "unavailable" },
        assembly: unavailableProductionAssemblyWire(),
        authority_versions: [],
        outputs: [],
        allowed_actions: ["read_projection"],
        blocker_codes: [],
        limits: { max_segments: 64, max_outputs: 65 },
      });
    }

    /** A plan that joins segment 2 to segment 1 and cuts at segment 3, bound to a workspace. */
    function planOf(workspaceFingerprint: string): NlePlanningState {
      return {
        ...initialNlePlanningState,
        status: "imported",
        plan: plan({
          workspace_fingerprint: workspaceFingerprint,
          segment_ids: ["segment_1", "segment_2", "segment_3"],
          cut_boundary_receipts: [
            joinReceipt("segment_1", "segment_2", 5_000),
            cutReceipt("segment_2", "segment_3", 10_000),
          ] as unknown as AutomaticPlanProjection["cut_boundary_receipts"],
        }),
        boundWorkspaceFingerprint: workspaceFingerprint,
      };
    }
    const livePlan = () => planOf(fp("a"));
    // The plan of the workspace before an edit: a replace or a selection change makes a new one.
    const stalePlan = () => planOf(fp("f"));

    function rendered(
      projection: ReturnType<typeof workbench>,
      planning?: NlePlanningState,
    ) {
      return render(
        <ProductionWorkbench
          locale={locale as Locale}
          state={{ status: "ready", projection }}
          onIntent={vi.fn()}
          planning={
            planning === undefined
              ? undefined
              : {
                  state: expandedState({ planning }),
                  contextAvailable: true,
                  actions: spyActions(),
                }
          }
        />,
      ).container;
    }

    /** The boundary names of segments 2 and 3, after checking that the marks keep the relation. */
    function boundaryNames(container: HTMLElement): [string, string] {
      const spines = [...container.querySelectorAll(".h3p-sp")];
      expect(
        spines.map((spine) =>
          spine.querySelectorAll("i")[4]?.getAttribute("data-state"),
        ),
      ).toEqual(["independent", "native_handoff", "native_handoff"]);
      const names = spines.map(
        (spine) => spine.getAttribute("aria-label") ?? "",
      );
      const name = (label: string) =>
        label.includes(joined) && !label.includes(handoff)
          ? "joined"
          : label.includes(handoff) && !label.includes(joined)
            ? "handoff"
            : "unclear";
      return [name(names[1]!), name(names[2]!)];
    }

    it("names a published joined run as the join with no plan", () => {
      expect(boundaryNames(rendered(workbench("joined", "joined")))).toEqual([
        "joined",
        "joined",
      ]);
    });

    it("keeps the join's name with the plan of an earlier workspace, as after a reload or a selection change", () => {
      expect(
        boundaryNames(
          rendered(
            workbench("joined_after_a_selection_change", "joined"),
            stalePlan(),
          ),
        ),
      ).toEqual(["joined", "joined"]);
    });

    it("names a degraded join's published cut run by its relation while a live plan joins it", () => {
      expect(
        boundaryNames(
          rendered(
            workbench("degraded_join_at_its_cut_shape", "cut"),
            livePlan(),
          ),
        ),
      ).toEqual(["handoff", "handoff"]);
    });

    it("names a planned join that has not run as the join, from the live plan", () => {
      expect(
        boundaryNames(rendered(workbench(null, null), livePlan())),
      ).toEqual(["joined", "handoff"]);
    });

    it("names every boundary by its relation with no run and no plan", () => {
      expect(boundaryNames(rendered(workbench(null, null)))).toEqual([
        "handoff",
        "handoff",
      ]);
    });

    it("names a manual handoff's published cut run by its relation", () => {
      expect(boundaryNames(rendered(workbench("cut", "cut")))).toEqual([
        "handoff",
        "handoff",
      ]);
    });

    it("names the boundaries by their relation after a replace, which drops the plan and every run", () => {
      expect(
        boundaryNames(rendered(workbench(null, null), stalePlan())),
      ).toEqual(["handoff", "handoff"]);
      cleanup();
      // The control: a selection change drops the plan too, but keeps the runs and their trims.
      expect(
        boundaryNames(
          rendered(
            workbench("joined_after_a_selection_change", "joined"),
            stalePlan(),
          ),
        ),
      ).toEqual(["joined", "joined"]);
    });

    it("labels the selected joined segment's boundary row as the join and keeps the relation's code", () => {
      const container = rendered(
        workbench("joined", "joined", ["segment_2"]),
        stalePlan(),
      );
      const row = container.querySelector('dd[data-state="native_handoff"]');
      expect(row?.textContent).toBe(joined);
      expect(row?.getAttribute("title")).toBe("native_handoff");
    });
  },
);

// The A4 host journey's boundary check, run offline on the real workbench: the spine names and marks
// it reads after the selection changes, for each of its rows, and the shapes it must refuse.
describe.each(SUPPORTED_LOCALES)(
  "the host journey's boundary check on the rendered workbench in %s",
  (locale) => {
    type Shape = "joined" | "cut" | "degraded";
    const runs = wireCases.accepted as Record<
      string,
      Readonly<{
        duration: Record<string, unknown>;
        delivered_geometry: Record<string, unknown>;
      }>
    >;
    const labels = Object.fromEntries(
      (["continuation_v1", "native_handoff", "cut"] as const).map((code) => [
        code,
        SUPPORTED_LOCALES.map((each) =>
          productionStateLabel(each, "boundaryKind", code),
        ),
      ]),
    );

    /** Segments 1 to 3 after the run and the selection changes, with no live plan. */
    function rendered(shape: Shape) {
      const run = {
        joined: "joined",
        cut: "cut",
        degraded: "degraded_join_at_its_cut_shape",
      }[shape];
      const segment = (ordinal: number) => {
        const published = runs[ordinal === 1 ? "cut" : run]!;
        const joinedRelation = ordinal > 1 && shape !== "cut";
        return {
          segment_id: `segment_${ordinal}`,
          ordinal,
          task_mode: "t2va",
          duration: published.duration,
          relation:
            ordinal === 1
              ? "independent"
              : joinedRelation
                ? "predecessor"
                : "cut",
          predecessor_segment_id: joinedRelation
            ? `segment_${ordinal - 1}`
            : null,
          boundary_kind:
            ordinal === 1
              ? "independent"
              : joinedRelation
                ? "native_handoff"
                : "cut",
          closure_state: "clean",
          job_state: "clean",
          artifact_state: "complete",
          continuity_state: "unavailable",
          delivered_geometry: published.delivered_geometry,
        };
      };
      const projection = decodeProductionWorkbenchProjection({
        schema: "h3.context.production_workbench.projection.v1",
        workspace_handle: HANDLE,
        workspace_id: "workspace_actual",
        workspace_revision: 2,
        workspace_fingerprint: fp("a"),
        segments: [segment(1), segment(2), segment(3)],
        selected_segment_ids: ["segment_1", "segment_2", "segment_3"],
        run: { state: "unavailable", completed: 0, total: 3 },
        generation_sequence: null,
        reconstruction: { state: "unavailable" },
        assembly: unavailableProductionAssemblyWire(),
        authority_versions: [],
        outputs: [],
        allowed_actions: ["read_projection"],
        blocker_codes: [],
        limits: { max_segments: 64, max_outputs: 65 },
      });
      return render(
        <ProductionWorkbench
          locale={locale as Locale}
          state={{ status: "ready", projection }}
          onIntent={vi.fn()}
        />,
      ).container;
    }

    /** The journey's own reading: true when every boundary shows the row's mark and label. */
    function journeyAccepts(container: HTMLElement, row: keyof typeof ROWS) {
      const spines = [...container.querySelectorAll(".h3p-sp")];
      return spineBoundaries(ROWS[row]).every((expected, offset) => {
        const spine = spines[offset + 1]!;
        return (
          spine.querySelectorAll("i")[4]?.getAttribute("data-state") ===
            expected.mark &&
          spineEnding(spine.getAttribute("aria-label") ?? "", labels) ===
            expected.label
        );
      });
    }

    it("accepts the joined row's workbench and the cut-reference row's, each only for its own row", () => {
      expect(journeyAccepts(rendered("joined"), "joined")).toBe(true);
      expect(journeyAccepts(rendered("joined"), "cut-reference")).toBe(false);
      cleanup();
      expect(journeyAccepts(rendered("cut"), "cut-reference")).toBe(true);
      expect(journeyAccepts(rendered("cut"), "joined")).toBe(false);
    });

    it("refuses a degraded join's cut run in the joined row", () => {
      expect(journeyAccepts(rendered("degraded"), "joined")).toBe(false);
    });

    it("reads only the boundary at the end of a name, and refuses a name with no boundary label", () => {
      const joined = labels.continuation_v1![0]!;
      const cut = labels.cut![0]!;
      expect(spineEnding(`${joined}, x, ${cut}`, labels)).toBe("cut");
      expect(spineEnding(`${cut}, x, ${joined}`, labels)).toBe(
        "continuation_v1",
      );
      expect(spineEnding("no boundary", labels)).toBeNull();
    });
  },
);
