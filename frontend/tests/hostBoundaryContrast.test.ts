import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DRAWN_FACE_SELECTORS,
  judgeBoundaries,
  LIFTED_CARD_SELECTORS,
  liftedCardRules,
  RAISED_CONTROL_SELECTORS,
  raisedControlRules,
  type ControlSample,
  type SectionSample,
} from "./e2e/host/boundaryContrast";

const css = readFileSync(join(process.cwd(), "src/styles/tokens.css"), "utf8");
const SURFACE = ["rgba(0, 0, 0, 0)", "rgb(31, 32, 36)"];
const chevron = (hex: string) =>
  `url("data:image/svg+xml,%3Csvg%3E%3Cpath stroke='%23${hex}'/%3E%3C/svg%3E"), ` +
  "linear-gradient(rgb(52, 54, 60), rgb(44, 45, 50))";

const section: SectionSample = {
  name: "form",
  lifted: true,
  borderColor: "rgb(236, 236, 240)",
  borderWidth: 0,
  borderStyle: "none",
  backgroundColor: "rgb(31, 32, 36)",
  surface: SURFACE,
};
const select: ControlSample = {
  name: "select",
  raised: true,
  disabled: false,
  borderColor: "rgba(0, 0, 0, 0)",
  borderWidth: 1,
  borderStyle: "solid",
  backgroundColor: "rgb(44, 45, 50)",
  backgroundImage: chevron("9a9ea9"),
  surface: SURFACE,
  textColor: "rgb(236, 236, 240)",
  chevron: true,
  markColor: null,
  outlineColor: "rgb(110, 168, 255)",
  outlineStyle: "solid",
  outlineWidth: 2,
};
const field: ControlSample = {
  ...select,
  name: "field",
  raised: false,
  borderColor: "rgb(160, 160, 166)",
  backgroundImage: "none",
  chevron: false,
};
const judge = (...controls: ControlSample[]) =>
  judgeBoundaries({ section, controls }).failures;

describe("the supplied-host contrast judgement (planner ruling REPLY-2197)", () => {
  it("accepts the raised drop-down, the lifted card and a visible field edge", () => {
    expect(judge(select, field)).toEqual([]);
  });

  it("fails a pinned control whose chevron is under 3:1", () => {
    const failures = judge({ ...select, backgroundImage: chevron("55585f") });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^select mark \d\.\d\d < 3$/);
  });

  it("fails a bordered field outside the set at under 3:1", () => {
    const failures = judge(select, {
      ...field,
      borderColor: "rgb(54, 62, 74)",
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^field boundary \d\.\d\d < 3$/);
  });

  it("reads a transparent border as the face below it, never as black", () => {
    const { ratios } = judgeBoundaries({ section, controls: [select] });
    expect(ratios.find((item) => item.kind === "boundary")?.ratio).toBe(1);
  });

  it("pins the exempt sets to the rules of the sheet", () => {
    expect(raisedControlRules(css)).toEqual([
      ...RAISED_CONTROL_SELECTORS,
      ...DRAWN_FACE_SELECTORS,
    ]);
    expect(liftedCardRules(css)).toEqual([...LIFTED_CARD_SELECTORS]);
  });
});
