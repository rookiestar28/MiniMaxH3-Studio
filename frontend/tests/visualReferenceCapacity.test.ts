import { describe, expect, it } from "vitest";
import {
  decodeProductionPlanningResponse,
  PRODUCTION_PLANNING_PROJECTION_SCHEMA,
} from "../src/contracts/productionPlanningCodec";
import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";

const code = "sequence_reference_capacity_exceeded";
const fp = `sha256:${"a".repeat(64)}`;

function projection(blocker: string) {
  return {
    schema: PRODUCTION_PLANNING_PROJECTION_SCHEMA,
    request_id: "capacity",
    workspace_handle: `pw_${"a".repeat(43)}`,
    workspace_id: "workspace_visual",
    workspace_revision: 1,
    workspace_fingerprint: fp,
    planning_context_id: "planning_visual",
    planning_revision: 1,
    source_duration_seconds: 10,
    target_seconds: 20,
    policy: "fixed_10",
    segment_joins: "continuous",
    admission_id: "admission_visual",
    proposal: {
      proposal_id: "proposal_visual",
      revision: 1,
      fingerprint: fp,
      importable: false,
      blocker_codes: [blocker],
      start_hold_codes: ["managed_execution_qualification_pending"],
      segments: [1, 2].map((ordinal) => ({
        segment_id: `segment_${ordinal}`,
        ordinal,
        task_mode: "ref2va",
        duration_seconds: 10,
        join_policy: "cut",
        local_prompt: "A sphere crosses a quiet room.",
      })),
    },
  };
}

describe("visual sequence capacity", () => {
  it("decodes the closed proposal blocker while retaining every proposed child", () => {
    const wire = projection(code);
    const decoded = decodeProductionPlanningResponse(wire);
    expect(decoded).toEqual(wire);
    expect(Object.isFrozen(decoded)).toBe(true);
  });

  it("still rejects an unknown blocker and an importable blocked proposal", () => {
    expect(() =>
      decodeProductionPlanningResponse(projection(`${code}_extra`)),
    ).toThrow();
    const wire = projection(code);
    wire.proposal.importable = true;
    expect(() => decodeProductionPlanningResponse(wire)).toThrow();
  });

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "explains the per-segment image/video limit and recovery in %s",
    (locale) => {
      expect(
        Object.hasOwn(PLAIN_REASON_TABLES[locale].proposal.codes, code),
      ).toBe(true);
      const text = plainReason(locale, "proposal", code);
      expect(text).not.toContain(code);
      expect(text).not.toMatch(
        /receipt|fingerprint|qualification|收據|指紋|收据|指纹/iu,
      );
      expect(text).toMatch(
        locale === "en"
          ? /1 image.*1 video/iu
          : /1.*圖片.*1.*影片|1.*图片.*1.*视频/u,
      );
      expect(text).toMatch(
        locale === "en"
          ? /remove|reduce|change/iu
          : /移除|減少|减少|更換|更换/u,
      );
    },
  );
});
