import { describe, expect, it } from "vitest";
import { classifyLeaseRequestPhase } from "./e2e/helpers/leaseRequestPhase";

describe("lease request phase", () => {
  it("does not relabel a pre-close release when its response arrives after close", () => {
    const closeRequestBoundary = 3;
    const releaseRequestOrdinal = 3;
    const delayedResponseArrivalOrdinal = 7;

    expect(delayedResponseArrivalOrdinal).toBeGreaterThan(closeRequestBoundary);
    expect(
      classifyLeaseRequestPhase(releaseRequestOrdinal, closeRequestBoundary),
    ).toBe("before_close");
  });

  it("admits only a request issued after the close boundary as after-close", () => {
    expect(classifyLeaseRequestPhase(4, 3)).toBe("after_close");
    expect(classifyLeaseRequestPhase(0, 3)).toBeNull();
    expect(classifyLeaseRequestPhase(4, -1)).toBeNull();
  });
});
