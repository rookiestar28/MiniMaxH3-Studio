import { expect, test } from "@playwright/test";

/**
 * Millisecond budgets measured on a shared Hosted runner are recorded there and asserted
 * everywhere else (of 2026-10-12, restated for the Hosted Windows browser job by
 *  part C). The local Windows Full Gate keeps every one of them hard.
 *
 * IMPORTANT: this relaxes MILLISECOND thresholds only. A count, a structure bound, a heap bound,
 * a floor on elapsed time or a test timeout never goes through this helper, so a Hosted run still
 * fails on all of them. A call that is given a value that is not a finite non-negative number
 * fails on every runner too: that is a broken measurement, not a slow runner, and recording it
 * would hide a defect behind the rule that exists for load.
 *
 * Keep the marker exact. `GITHUB_ACTIONS` is "true" on every GitHub-hosted job and unset on the
 * local gates (`scripts/browser_ci.py` passes its environment to the Playwright worker). Widening
 * the test to another variable, or to "any CI", would silence the budget on the very runs that
 * accept the item.
 */
export function onHostedRunner(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return environment.GITHUB_ACTIONS === "true";
}

export type TimingBudget = Readonly<{
  /** A closed, content-free name that tells the readers of the log which budget this is. */
  name: string;
  valueMs: number;
  budgetMs: number;
}>;

type Options = Readonly<{
  /** Defaults to `onHostedRunner()`; a regression test passes it explicitly. */
  hosted?: boolean;
  /** Defaults to a log line plus a test annotation, so the value reaches the Hosted job log. */
  record?: (line: string) => void;
}>;

function recordToTest(line: string): void {
  console.log(line);
  test
    .info()
    .annotations.push({ type: "hosted-timing-budget", description: line });
}

/**
 * Asserts every budget off a Hosted runner. On a Hosted runner it records one line per budget with
 * the measured value, the budget and whether the value was within it, and fails nothing that is
 * only slow.
 */
export function assertTimingBudgets(
  budgets: readonly TimingBudget[],
  options: Options = {},
): void {
  const hosted = options.hosted ?? onHostedRunner();
  const record = options.record ?? recordToTest;
  for (const { name, valueMs, budgetMs } of budgets) {
    expect(
      Number.isFinite(valueMs) && valueMs >= 0,
      `${name} must be a finite non-negative measurement`,
    ).toBe(true);
    if (hosted) {
      record(
        `hosted-timing-budget name=${name} valueMs=${valueMs} budgetMs=${budgetMs} within=${valueMs <= budgetMs}`,
      );
      continue;
    }
    expect(valueMs, `${name} budget ${budgetMs} ms`).toBeLessThanOrEqual(
      budgetMs,
    );
  }
}
