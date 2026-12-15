// The reason a text-only film is not run on the reference route. The browser reads the reasons in
// the backend's order; both ends read one pinned table of every combination of facts.
import { describe, expect, it } from "vitest";
import table from "../../tests/fixtures/reference_route_reasons_v1.json";
import {
  referenceRouteReason,
  type ReferenceRouteFacts,
} from "../src/host/referenceRouteReason";

const camel = (name: string) =>
  name.replace(/_([a-z0-9])/g, (_match, letter: string) =>
    letter.toUpperCase(),
  );

describe("referenceRouteReason", () => {
  it("answers as the backend does for every combination of facts", () => {
    expect(table.rows).toHaveLength(2 ** table.order.length);
    for (const [number, reason] of table.rows as [number, string | null][]) {
      const facts = Object.fromEntries(
        table.order.map((name, index) => [
          camel(name),
          ((number >> index) & 1) === 1,
        ]),
      ) as ReferenceRouteFacts;
      expect(referenceRouteReason(facts), `facts ${number}`).toBe(reason);
    }
  });

  it("names every fact the backend table orders", () => {
    const facts: ReferenceRouteFacts = {
      continuationAvailable: true,
      stillNodePresent: true,
      stillModelResolved: true,
      stillLoraResolved: true,
      r2vTemplatePresent: true,
      ref2vaModelResolved: true,
      ref2vaLoraResolved: true,
      referencePromptsFit: true,
      fastGeneration: true,
    };
    expect(Object.keys(facts).sort()).toEqual(table.order.map(camel).sort());
    expect(referenceRouteReason(facts)).toBeNull();
  });
});
