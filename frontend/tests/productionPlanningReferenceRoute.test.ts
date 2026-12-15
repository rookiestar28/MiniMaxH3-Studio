// The planning contract of the reference route: the request `propose` may carry, and the execution
// descriptor a proposal then shows. The descriptor cases are the file the backend decoder reads.
import { describe, expect, it } from "vitest";
import members from "../../tests/fixtures/reference_still_members_v1.json";
import shared from "../../tests/fixtures/sequence_execution_descriptor_v1.json";
import {
  decodeProductionPlanningResponse,
  encodeProductionPlanningAction,
} from "../src/contracts/productionPlanningCodec";

const digest = (character: string) => `sha256:${character.repeat(64)}`;

function proposed(taskMode: string, execution?: unknown) {
  const segment = (ordinal: number, join: string) => ({
    segment_id: `segment_${ordinal}`,
    ordinal,
    task_mode: taskMode,
    duration_seconds: 10,
    join_policy: join,
    local_prompt: "A blue sphere turns slowly.",
  });
  return {
    schema: "h3.context.production_planning.projection.v1",
    request_id: "propose.one",
    workspace_handle: `pw_${"a".repeat(43)}`,
    workspace_id: "workspace.one",
    workspace_revision: 1,
    workspace_fingerprint: digest("1"),
    planning_context_id: "planning_one",
    planning_revision: 3,
    source_duration_seconds: 10,
    target_seconds: 20,
    policy: "fixed_10",
    segment_joins: "continuous",
    admission_id: "admission.one",
    proposal: {
      proposal_id: "proposal.one",
      revision: 1,
      fingerprint: digest("2"),
      importable: true,
      blocker_codes: [],
      start_hold_codes: [],
      segments: [segment(1, "cut"), segment(2, "continuation_v1")],
      ...(execution === undefined ? {} : { execution }),
    },
  };
}

const taskModeOf = (descriptor: { origin: string }) =>
  descriptor.origin === "user_references" ? "ref2va" : "t2va";

describe("the execution descriptor of a proposal", () => {
  it("is absent from a proposal that did not ask for the reference route", () => {
    expect(decodeProductionPlanningResponse(proposed("t2va"))).toEqual(
      proposed("t2va"),
    );
  });

  it.each(Object.entries(shared.legal))(
    "reads %s unchanged",
    (_name, descriptor) => {
      const wire = proposed(taskModeOf(descriptor), descriptor);
      expect(decodeProductionPlanningResponse(wire)).toEqual(wire);
    },
  );

  it.each(Object.entries(shared.illegal))("refuses %s", (_name, descriptor) => {
    // Under both task modes, so the refusal is the descriptor's and not a mode mismatch.
    for (const taskMode of ["t2va", "ref2va"])
      expect(() =>
        decodeProductionPlanningResponse(proposed(taskMode, descriptor)),
      ).toThrow();
  });

  it("refuses a descriptor that does not match the plan's task mode", () => {
    for (const descriptor of Object.values(shared.legal)) {
      const other = taskModeOf(descriptor) === "t2va" ? "ref2va" : "t2va";
      expect(() =>
        decodeProductionPlanningResponse(proposed(other, descriptor)),
      ).toThrow();
    }
  });

  it("refuses a descriptor member that is present and empty", () => {
    for (const descriptor of [null, {}])
      expect(() =>
        decodeProductionPlanningResponse(proposed("t2va", descriptor)),
      ).toThrow();
  });
});

const propose = {
  workspace_handle: `pw_${"a".repeat(43)}`,
  expected_workspace_revision: 1,
  expected_workspace_fingerprint: digest("1"),
  planning_context_id: "planning_one",
  expected_planning_revision: 2,
  admission_id: "admission.one",
};
const textOnly = {
  origin: "text_only",
  asset_binding_fingerprint: digest("a"),
  steps: 8,
  fast_generation: true,
};

describe("the request to run a plan on the reference route", () => {
  it.each([textOnly, { origin: "user_references" }])(
    "is carried by propose: %o",
    (reference_route) => {
      const action = encodeProductionPlanningAction("propose.one", "propose", {
        ...propose,
        reference_route,
      });
      expect(action.payload).toEqual({ ...propose, reference_route });
    },
  );

  it("is carried together with switched boundaries", () => {
    const payload = {
      ...propose,
      cut_boundaries_milliseconds: [10000],
      reference_route: textOnly,
    };
    expect(
      encodeProductionPlanningAction("propose.one", "propose", payload).payload,
    ).toEqual(payload);
  });

  // The same rows the backend decoder refuses.
  it.each([
    null,
    "text_only",
    {},
    { origin: "text" },
    { origin: ["text_only"] },
    {
      origin: "text_only",
      asset_binding_fingerprint: digest("a"),
      fast_generation: true,
    },
    { ...textOnly, recipe_key: digest("a") },
    { ...textOnly, asset_binding_fingerprint: "model.safetensors" },
    { ...textOnly, steps: 0 },
    { ...textOnly, steps: 201 },
    { ...textOnly, steps: true },
    { ...textOnly, fast_generation: 1 },
    { origin: "user_references", steps: 8 },
  ])("is refused when malformed: %o", (reference_route) => {
    expect(() =>
      encodeProductionPlanningAction("propose.one", "propose", {
        ...propose,
        reference_route,
      }),
    ).toThrow();
  });

  it("belongs to propose only", () => {
    const { admission_id: _omitted, ...selectors } = propose;
    expect(() =>
      encodeProductionPlanningAction("read.one", "read_plan", {
        ...selectors,
        reference_route: textOnly,
      }),
    ).toThrow();
  });
});

const selectorsOf = {
  workspace_handle: `pw_${"a".repeat(43)}`,
  expected_workspace_revision: 1,
  expected_workspace_fingerprint: digest("1"),
  planning_context_id: "planning_one",
  expected_planning_revision: 3,
  proposal_id: "proposal.one",
};
const operation = members.still_run.operation_id;
const report = {
  operation_id: operation,
  filename: "still_00001_.png",
  subfolder: `h3-context/stills/${operation}`,
};

describe("the three actions of the still", () => {
  it.each([
    ["begin_reference_still", {}],
    ["complete_reference_still", report],
    // A Windows host reports the folder with backslashes; the backend normalises it.
    [
      "complete_reference_still",
      { ...report, subfolder: `h3-context\\stills\\${operation}` },
    ],
    ["cancel_reference_still", { operation_id: operation }],
  ] as const)("sends %s", (action, extra) => {
    const payload = { ...selectorsOf, ...extra };
    expect(
      encodeProductionPlanningAction("still.one", action, payload).payload,
    ).toEqual(payload);
  });

  it.each([
    ["begin_reference_still", { operation_id: operation }],
    ["cancel_reference_still", {}],
    ["cancel_reference_still", { operation_id: "../other" }],
    ["complete_reference_still", { operation_id: operation }],
    ["complete_reference_still", { ...report, filename: 1 }],
    ["complete_reference_still", { ...report, filename: "x".repeat(129) }],
    ["complete_reference_still", { ...report, subfolder: "x".repeat(257) }],
  ] as const)("refuses a malformed %s", (action, extra) => {
    expect(() =>
      encodeProductionPlanningAction("still.one", action, {
        ...selectorsOf,
        ...extra,
      }),
    ).toThrow();
  });
});

const descriptorFor = (state: "pending" | "ready") => ({
  schema: "h3.context.sequence_execution_descriptor.v1",
  execution_mode: "ref2va",
  origin: "text_only",
  card: {
    state,
    recipe_key: digest("3"),
    receipt_fingerprint: state === "ready" ? digest("4") : null,
  },
});

function withMembers(
  state: "pending" | "ready",
  extra: Record<string, unknown>,
) {
  const wire = proposed("t2va", descriptorFor(state));
  return { ...wire, proposal: { ...wire.proposal, ...extra } };
}

describe("what a proposal says about its still", () => {
  it("reads the open run of a pending card", () => {
    const wire = withMembers("pending", { still_run: members.still_run });
    expect(decodeProductionPlanningResponse(wire)).toEqual(wire);
  });

  it("reads the adopted file of a ready card", () => {
    const wire = withMembers("ready", { card_file: members.card_file });
    expect(decodeProductionPlanningResponse(wire)).toEqual(wire);
  });

  it.each([
    ["a run on a ready card", "ready", { still_run: members.still_run }],
    ["a file on a pending card", "pending", { card_file: members.card_file }],
    [
      "a run whose folder is another operation's",
      "pending",
      {
        still_run: {
          ...members.still_run,
          output_prefix: "h3-context/stills/still_ffffffffffffffff/still",
        },
      },
    ],
    [
      "a run with an extra member",
      "pending",
      { still_run: { ...members.still_run, model: "x" } },
    ],
    [
      "a seed past the exact integers",
      "pending",
      { still_run: { ...members.still_run, noise_seed: 2 ** 52 } },
    ],
    [
      "a file that is not named by its digest",
      "ready",
      {
        card_file: {
          ...members.card_file,
          locator: "h3-context/stills/other.png",
        },
      },
    ],
  ] as const)("refuses %s", (_name, state, extra) => {
    expect(() =>
      decodeProductionPlanningResponse(withMembers(state, extra)),
    ).toThrow();
  });

  it("refuses either member on a proposal without the reference route", () => {
    for (const extra of [
      { still_run: members.still_run },
      { card_file: members.card_file },
    ]) {
      const wire = proposed("t2va");
      expect(() =>
        decodeProductionPlanningResponse({
          ...wire,
          proposal: { ...wire.proposal, ...extra },
        }),
      ).toThrow();
    }
  });
});
