// The planning side of the reference route: whether a proposal asks for it, and the still that
// must be made before its plan is imported.
import { describe, expect, it, vi } from "vitest";
import members from "../../tests/fixtures/reference_still_members_v1.json";
import type { PlanningProjection } from "../src/contracts/productionPlanningCodec";
import type { ReferenceRouteAnswer } from "../src/host/appModeReferenceRoute";
import { GENERATION_STEPS_DEFAULT } from "../src/host/generationSteps";
import { AUTOMATIC_MODEL_FILES } from "../src/host/modelFileSettings";
import {
  createNleReferenceRoute,
  type NleReferenceRouteDeps,
} from "../src/lifecycle/nleReferenceRoute";

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const assets = {
  unet: "u.safetensors",
  textEncoder: "t.safetensors",
  videoVae: "v.safetensors",
  lora: "l.safetensors",
};
const request = {
  origin: "text_only" as const,
  asset_binding_fingerprint: digest("a"),
  steps: 6,
  fast_generation: true,
};
const taken: ReferenceRouteAnswer = { route: "reference", request, assets };

function projection(extra: Record<string, unknown> = {}): PlanningProjection {
  return {
    schema: "h3.context.production_planning.projection.v1",
    workspace_handle: `pw_${"a".repeat(43)}`,
    workspace_revision: 1,
    workspace_fingerprint: digest("1"),
    planning_context_id: "planning_one",
    planning_revision: 3,
    proposal: { proposal_id: "proposal.one", ...extra },
  } as unknown as PlanningProjection;
}

function route(overrides: Partial<NleReferenceRouteDeps> = {}) {
  const probe = vi.fn(async () => taken);
  const deps: NleReferenceRouteDeps = {
    probe,
    readSettings: () => ({
      setting: GENERATION_STEPS_DEFAULT,
      modelFiles: AUTOMATIC_MODEL_FILES,
    }),
    send: vi.fn(async () => projection()),
    queue: vi.fn(async () => ({
      status: "accepted" as const,
      promptId: "prompt-1",
    })),
    readOutput: vi.fn(async () => ({
      promptId: "prompt-1",
      disposition: "succeeded" as const,
      image: { filename: "still_00001_.png", subfolder: "x" },
    })),
    wait: async () => undefined,
    nextRequestId: (prefix) => `${prefix}.1`,
    ...overrides,
  };
  return { module: createNleReferenceRoute(deps), deps, probe };
}

describe("asking for the route at a proposal", () => {
  it("sends the request the probe built, and tells the probe what the session holds", async () => {
    const { module, probe } = route();
    const asked = await module.requestFor({
      segmentJoins: "continuous",
      continuationUnavailable: null,
      taskMode: "t2va",
    });
    expect(asked).toEqual({ request, notice: null });
    expect(probe).toHaveBeenCalledWith({
      modelFiles: AUTOMATIC_MODEL_FILES,
      setting: GENERATION_STEPS_DEFAULT,
      continuationAvailable: true,
    });
  });

  it("asks nothing, and tells nothing, for a plan of cuts", async () => {
    const { module, probe } = route();
    expect(
      await module.requestFor({
        segmentJoins: "cuts",
        continuationUnavailable: null,
        taskMode: "t2va",
      }),
    ).toEqual({ request: undefined, notice: null });
    expect(probe).not.toHaveBeenCalled();
  });

  it("asks the user-reference route of a Ref2VA plan without reading the host", async () => {
    const { module, probe } = route();
    expect(
      await module.requestFor({
        segmentJoins: "continuous",
        continuationUnavailable: null,
        taskMode: "ref2va",
      }),
    ).toEqual({ request: { origin: "user_references" }, notice: null });
    expect(probe).not.toHaveBeenCalled();
  });

  it("asks nothing, and tells nothing, when the user turned the picture off, whatever the host would say", async () => {
    const { module, probe } = route({
      probe: vi.fn(async () => ({
        route: "other" as const,
        reason: "still_node_missing" as const,
      })),
    });
    expect(
      await module.requestFor({
        segmentJoins: "continuous",
        continuationUnavailable: null,
        taskMode: "t2va",
        referencePicture: false,
      }),
    ).toEqual({ request: undefined, notice: null });
    // The host is not read at all, so no reason can reach a user who declined the picture.
    expect(probe).not.toHaveBeenCalled();
  });

  it("asks as before when the picture is on, or the choice is not given", async () => {
    for (const referencePicture of [true, undefined]) {
      const { module, probe } = route();
      expect(
        await module.requestFor({
          segmentJoins: "continuous",
          continuationUnavailable: null,
          taskMode: "t2va",
          ...(referencePicture === undefined ? {} : { referencePicture }),
        }),
      ).toEqual({ request, notice: null });
      expect(probe).toHaveBeenCalledTimes(1);
    }
  });

  it.each([true, false])(
    "gives a plan of the user's own references its request when the picture is %s",
    async (referencePicture) => {
      const { module, probe } = route();
      expect(
        await module.requestFor({
          segmentJoins: "continuous",
          continuationUnavailable: null,
          taskMode: "ref2va",
          referencePicture,
        }),
      ).toEqual({ request: { origin: "user_references" }, notice: null });
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["cuts", "t2va", true],
    ["cuts", "t2va", false],
    ["continuous", "i2va", false],
    ["continuous", "fl2va", false],
    ["continuous", "l2va", false],
  ] as const)(
    "asks nothing, and tells nothing, for joins %s in mode %s with the picture %s",
    async (segmentJoins, taskMode, referencePicture) => {
      const { module, probe } = route();
      expect(
        await module.requestFor({
          segmentJoins,
          continuationUnavailable: null,
          taskMode,
          referencePicture,
        }),
      ).toEqual({ request: undefined, notice: null });
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it.each(["i2va", "fl2va", "l2va", ""])(
    "asks nothing, and tells nothing, for a plan of mode %j",
    async (taskMode) => {
      const { module, probe } = route({
        probe: vi.fn(async () => ({
          route: "other" as const,
          reason: "still_node_missing" as const,
        })),
      });
      expect(
        await module.requestFor({
          segmentJoins: "continuous",
          continuationUnavailable: null,
          taskMode,
        }),
      ).toEqual({ request: undefined, notice: null });
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it("tells the first reason when the route cannot be taken", async () => {
    const { module } = route({
      probe: async () => ({ route: "other", reason: "still_node_missing" }),
    });
    expect(
      await module.requestFor({
        segmentJoins: "continuous",
        continuationUnavailable: "continuation_unavailable" as never,
        taskMode: "t2va",
      }),
    ).toEqual({ request: undefined, notice: "still_node_missing" });
  });

  it("treats a probe that throws as no route and no notice", async () => {
    const { module } = route({
      probe: async () => {
        throw new Error("host");
      },
    });
    expect(
      await module.requestFor({
        segmentJoins: "continuous",
        continuationUnavailable: null,
        taskMode: "t2va",
      }),
    ).toEqual({ request: undefined, notice: null });
  });
});

describe("making the still before the import", () => {
  const pending = () =>
    projection({
      execution: {
        schema: "h3.context.sequence_execution_descriptor.v1",
        execution_mode: "ref2va",
        origin: "text_only",
        card: {
          state: "pending",
          recipe_key: digest("c"),
          receipt_fingerprint: null,
        },
      },
    });

  async function planned(overrides: Partial<NleReferenceRouteDeps> = {}) {
    const made = route(overrides);
    await made.module.requestFor({
      segmentJoins: "continuous",
      continuationUnavailable: null,
      taskMode: "t2va",
    });
    return made;
  }

  it("runs the still with the files of the proposal and returns the adopted projection", async () => {
    const send = vi.fn(async (_id: string, action: string) =>
      action === "begin_reference_still"
        ? projection({ still_run: members.still_run })
        : projection({ card_file: members.card_file }),
    );
    const { module, deps } = await planned({ send });
    const outcome = await module.makeStill(
      pending(),
      new AbortController().signal,
    );
    expect(outcome.status).toBe("ready");
    expect(deps.queue).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map(([, action]) => action)).toEqual([
      "begin_reference_still",
      "complete_reference_still",
    ]);
  });

  it("is refused when the files changed since the proposal asked for the route", async () => {
    const { module, deps, probe } = await planned();
    probe.mockResolvedValueOnce({
      route: "reference",
      request: { ...request, asset_binding_fingerprint: digest("b") },
      assets,
    });
    const outcome = await module.makeStill(
      pending(),
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: "failed", reason: "assets_changed" });
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.queue).not.toHaveBeenCalled();
  });

  it("is refused when the route can no longer be taken", async () => {
    const { module, deps, probe } = await planned();
    probe.mockResolvedValueOnce({
      route: "other",
      reason: "still_node_missing",
    });
    expect(
      await module.makeStill(pending(), new AbortController().signal),
    ).toEqual({ status: "failed", reason: "assets_changed" });
    expect(deps.send).not.toHaveBeenCalled();
  });

  it("abandons the run with a signal that is not the aborted one", async () => {
    const controller = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const send = vi.fn(
      async (
        _id: string,
        action: string,
        _payload: unknown,
        signal?: AbortSignal,
      ) => {
        signals.push(signal);
        return action === "begin_reference_still"
          ? projection({ still_run: members.still_run })
          : projection();
      },
    );
    const { module } = await planned({
      send,
      queue: async () => {
        controller.abort();
        return { status: "accepted", promptId: "prompt-1" };
      },
      readOutput: async () => ({
        promptId: "prompt-1",
        disposition: "not_yet_observed",
        image: null,
      }),
    });
    expect(await module.makeStill(pending(), controller.signal)).toEqual({
      status: "cancelled",
    });
    // The cancel must reach the backend even though the run's own signal is aborted.
    const cancel = signals.at(-1);
    expect(cancel === undefined || cancel.aborted === false).toBe(true);
  });
});

describe("the user's subject text in the request", () => {
  const ask = (
    module: ReturnType<typeof route>["module"],
    subjectText: string | undefined,
    plan: { taskMode?: string; segmentJoins?: "continuous" | "cuts" } = {},
  ) =>
    module.requestFor({
      segmentJoins: plan.segmentJoins ?? "continuous",
      continuationUnavailable: null,
      taskMode: plan.taskMode ?? "t2va",
      subjectText,
    });

  it("adds the trimmed text to the text-only request", async () => {
    const { module } = route();
    expect(await ask(module, "  A tall woman with grey hair  ")).toEqual({
      request: { ...request, subject_text: "A tall woman with grey hair" },
      notice: null,
    });
  });

  it.each([undefined, "", "   ", "\u00a0", "\n"])(
    "sends exactly the probe's request for an empty field %j",
    async (subjectText) => {
      const { module } = route();
      const asked = await ask(module, subjectText);
      expect(asked).toEqual({ request, notice: null });
      expect(asked.request).not.toHaveProperty("subject_text");
    },
  );

  it("never adds it to the user-reference route, a plan of cuts or another mode", async () => {
    const { module, probe } = route();
    expect(await ask(module, "x", { taskMode: "ref2va" })).toEqual({
      request: { origin: "user_references" },
      notice: null,
    });
    expect(await ask(module, "x", { segmentJoins: "cuts" })).toEqual({
      request: undefined,
      notice: null,
    });
    expect(await ask(module, "x", { taskMode: "i2va" })).toEqual({
      request: undefined,
      notice: null,
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not tell the probe about the text: it is not a file of the host", async () => {
    const { module, probe } = route();
    await ask(module, "A tall woman");
    expect(probe).toHaveBeenCalledWith({
      modelFiles: AUTOMATIC_MODEL_FILES,
      setting: GENERATION_STEPS_DEFAULT,
      continuationAvailable: true,
    });
  });

  it("never sends a text the codec would refuse", async () => {
    const { module } = route();
    const asked = await ask(module, "x".repeat(900));
    expect(asked.request).toHaveProperty("subject_text");
    expect(
      Array.from((asked.request as { subject_text: string }).subject_text)
        .length,
    ).toBe(400);
  });

  it("makes the still for a request that carried the text, against the host's own files", async () => {
    const send = vi.fn(async (_id: string, action: string) =>
      action === "begin_reference_still"
        ? projection({ still_run: members.still_run })
        : projection({ card_file: members.card_file }),
    );
    const { module, deps } = route({ send });
    await ask(module, "A tall woman");
    // IMPORTANT: the picture is made after the proposal, and the files are compared with the ones
    // the proposal asked with. The text is not one of them; if it were compared, every film with a
    // subject line would end its picture as "files changed".
    const outcome = await module.makeStill(
      projection({
        execution: {
          schema: "h3.context.sequence_execution_descriptor.v1",
          execution_mode: "ref2va",
          origin: "text_only",
          card: {
            state: "pending",
            recipe_key: digest("c"),
            receipt_fingerprint: null,
          },
        },
      }),
      new AbortController().signal,
    );
    expect(outcome.status).toBe("ready");
    expect(deps.queue).toHaveBeenCalledTimes(1);
  });
});
