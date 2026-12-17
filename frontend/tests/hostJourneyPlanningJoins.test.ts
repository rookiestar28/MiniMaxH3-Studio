import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const JOURNEYS = join(
  dirname(fileURLToPath(import.meta.url)),
  "e2e",
  "journeys",
  "host",
);

/**
 * A fixed 15 s segment is past the continued length, so a plan with the default continuous joins
 * is refused at import. A supplied-host journey runs rarely: only this reading of its source sees
 * the missing join choice before the host does.
 */
const FIXED_PLAN = /["']fixed_15["']/u;
const JOINS_SET =
  /segment_joins[^;]{0,40}\.selectOption\(|\bsegment_joins:\s*["']/u;

const journeys = readdirSync(JOURNEYS)
  .filter((name) => name.endsWith(".spec.ts"))
  .map((name) => ({ name, text: readFileSync(join(JOURNEYS, name), "utf8") }));

describe("supplied-host journeys that plan fixed 15 s segments", () => {
  it("choose their segment joins", () => {
    const planned = journeys.filter(({ text }) => FIXED_PLAN.test(text));
    expect(planned.length).toBeGreaterThan(0);
    const unset = planned
      .filter(({ text }) => !JOINS_SET.test(text))
      .map(({ name, text }) => {
        const line =
          text.split("\n").findIndex((row) => FIXED_PLAN.test(row)) + 1;
        return `${name}:${line}`;
      });
    expect(unset).toEqual([]);
  });
});
