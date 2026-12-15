// The still's graph is admitted before it is queued, whatever the builder made of the run.
import { describe, expect, it, vi } from "vitest";
import members from "../../tests/fixtures/reference_still_members_v1.json";
import type { PlanningProjection } from "../src/contracts/productionPlanningCodec";
import {
  runReferenceStill,
  type ReferenceStillPorts,
} from "../src/host/referenceStillRunner";

// IMPORTANT: the admission is replaced by a refusal, so that this proves the runner asks it and
// obeys it, not that the builder happens to make a graph the admission would take.
vi.mock("../src/host/referenceStillGraph", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/host/referenceStillGraph")>()),
  referenceStillPromptAdmitted: vi.fn(() => false),
}));

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const projection = (revision: number, extra: object = {}) =>
  ({
    workspace_handle: `pw_${"a".repeat(43)}`,
    workspace_revision: 1,
    workspace_fingerprint: digest("1"),
    planning_context_id: "planning_one",
    planning_revision: revision,
    proposal: { proposal_id: "proposal.one", ...extra },
  }) as unknown as PlanningProjection;

describe("the admission of the still's graph", () => {
  it("is asked before the queue, and a refused graph is never queued", async () => {
    const actions: string[] = [];
    const queue = vi.fn();
    const ports: ReferenceStillPorts = {
      async act(action) {
        actions.push(action);
        return action === "begin_reference_still"
          ? projection(4, { still_run: members.still_run })
          : projection(5);
      },
      queue,
      readOutput: vi.fn(),
      wait: async () => undefined,
    };
    const outcome = await runReferenceStill(
      projection(3),
      {
        unet: "unet.safetensors",
        textEncoder: "clip.safetensors",
        videoVae: "vae.safetensors",
        lora: "lora.safetensors",
      },
      ports,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: "failed", reason: "prompt_refused" });
    expect(queue).not.toHaveBeenCalled();
    expect(actions).toEqual([
      "begin_reference_still",
      "cancel_reference_still",
    ]);
  });
});
