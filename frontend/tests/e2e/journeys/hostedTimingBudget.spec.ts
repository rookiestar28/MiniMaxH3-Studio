import { expect, test } from "@playwright/test";

import {
  assertTimingBudgets,
  onHostedRunner,
} from "../helpers/hostedTimingBudget";

//  part C: the Hosted Windows run failed `nleShellBudget` on one millisecond threshold
// (190.2 ms against 150 ms) and nothing else. These cases pin the rule the helper applies, with
// the measured value of that run, so a change that makes a slow Hosted runner fail again, or one
// that silences a budget on a local gate, is caught without the five-minute playback.

const SLOW = [{ name: "presentation-max", valueMs: 190.2, budgetMs: 150 }];
const WITHIN = [{ name: "presentation-max", valueMs: 18.5, budgetMs: 150 }];

test("only the exact GitHub marker makes a runner Hosted", () => {
  expect(onHostedRunner({ GITHUB_ACTIONS: "true" })).toBe(true);
  expect(onHostedRunner({})).toBe(false);
  expect(onHostedRunner({ GITHUB_ACTIONS: "false" })).toBe(false);
  expect(onHostedRunner({ GITHUB_ACTIONS: "1" })).toBe(false);
  // A generic CI marker must not silence the budgets of a gate that accepts the item.
  expect(onHostedRunner({ CI: "true" })).toBe(false);
});

test("off a Hosted runner an over-budget value still fails, by its own name", () => {
  const lines: string[] = [];
  expect(() =>
    assertTimingBudgets(SLOW, {
      hosted: false,
      record: (line) => lines.push(line),
    }),
  ).toThrow(/presentation-max budget 150 ms/);
  expect(lines).toEqual([]);
});

test("off a Hosted runner a value inside its budget passes without a record", () => {
  const lines: string[] = [];
  assertTimingBudgets(WITHIN, {
    hosted: false,
    record: (line) => lines.push(line),
  });
  expect(lines).toEqual([]);
});

test("on a Hosted runner an over-budget value is recorded with its budget and does not fail", () => {
  const lines: string[] = [];
  assertTimingBudgets(SLOW, {
    hosted: true,
    record: (line) => lines.push(line),
  });
  expect(lines).toEqual([
    "hosted-timing-budget name=presentation-max valueMs=190.2 budgetMs=150 within=false",
  ]);
});

test("on a Hosted runner a value inside its budget is recorded too, so every run shows the numbers", () => {
  const lines: string[] = [];
  assertTimingBudgets(WITHIN, {
    hosted: true,
    record: (line) => lines.push(line),
  });
  expect(lines).toEqual([
    "hosted-timing-budget name=presentation-max valueMs=18.5 budgetMs=150 within=true",
  ]);
});

test("the marker read from an environment object decides, and nothing else does", () => {
  const lines: string[] = [];
  const record = (line: string) => lines.push(line);
  expect(() =>
    assertTimingBudgets(SLOW, { hosted: onHostedRunner({}), record }),
  ).toThrow(/presentation-max budget 150 ms/);
  assertTimingBudgets(SLOW, {
    hosted: onHostedRunner({ GITHUB_ACTIONS: "true" }),
    record,
  });
  expect(lines).toHaveLength(1);
});

test("a broken measurement fails on a Hosted runner too", () => {
  // A NaN, an infinity or a negative time is a defect of the measurement, not a slow runner.
  for (const valueMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const lines: string[] = [];
    expect(() =>
      assertTimingBudgets([{ name: "render-p95", valueMs, budgetMs: 16 }], {
        hosted: true,
        record: (line) => lines.push(line),
      }),
    ).toThrow(/render-p95 must be a finite non-negative measurement/);
    expect(lines).toEqual([]);
  }
});

test("the default record path writes the line to the log and to the test's annotations", () => {
  assertTimingBudgets(SLOW, { hosted: true });
  const annotation = test
    .info()
    .annotations.find((item) => item.type === "hosted-timing-budget");
  expect(annotation?.description).toBe(
    "hosted-timing-budget name=presentation-max valueMs=190.2 budgetMs=150 within=false",
  );
});
