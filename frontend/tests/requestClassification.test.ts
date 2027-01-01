import { describe, expect, it } from "vitest";

import { SEQUENCE_COORDINATOR_ROUTE } from "../src/host/sequenceCoordinator";
import {
  classifyCoordinatorAction,
  classifyPostRoute,
  normalizeHostApiPath,
} from "./e2e/host/requestClassification";

describe("supported-host POST classification", () => {
  it.each(["/prompt", "/queue", "/api/prompt", "/api/prompt/submit"])(
    "classifies the native queue path %s",
    (path) => {
      expect(classifyPostRoute(path)).toBe("queue");
    },
  );

  it("separates the exact managed coordinator control plane from generation", () => {
    expect(classifyPostRoute(SEQUENCE_COORDINATOR_ROUTE)).toBe("coordinator");
    expect(classifyPostRoute(`/api${SEQUENCE_COORDINATOR_ROUTE}`)).toBe(
      "coordinator",
    );
  });

  it.each([
    "/h3-context/v1/generation/execute",
    `${SEQUENCE_COORDINATOR_ROUTE}/unexpected`,
    `/api/api${SEQUENCE_COORDINATOR_ROUTE}`,
  ])("fails closed for the non-coordinator generation path %s", (path) => {
    expect(classifyPostRoute(path)).toBe("generation");
  });

  it("keeps provider and unrelated paths distinct", () => {
    expect(classifyPostRoute("/h3-context/v1/provider/settings")).toBe(
      "provider",
    );
    expect(classifyPostRoute("/h3-context/v1/authoring/action")).toBe("other");
    expect(classifyPostRoute("/api/prompter")).toBe("other");
  });

  it("normalizes exactly one ComfyUI API transport prefix", () => {
    expect(normalizeHostApiPath("/prompt")).toBe("/prompt");
    expect(normalizeHostApiPath("/api/prompt")).toBe("/prompt");
    expect(normalizeHostApiPath("/api/api/prompt")).toBe("/api/prompt");
  });

  it("retains only the three expected privacy-safe coordinator action buckets", () => {
    expect(classifyCoordinatorAction({ action: "prepare_managed_run" })).toBe(
      "prepare_managed_run",
    );
    expect(classifyCoordinatorAction({ action: "submit_managed_run" })).toBe(
      "submit_managed_run",
    );
    // A success with no artifact is closed and kept for verification (b4f95f030).
    expect(classifyCoordinatorAction({ action: "close_managed_run" })).toBe(
      "close_managed_run",
    );
    expect(classifyCoordinatorAction({ action: "record_artifact" })).toBe(
      "unexpected",
    );
    expect(classifyCoordinatorAction(null)).toBe("unexpected");
  });
});
