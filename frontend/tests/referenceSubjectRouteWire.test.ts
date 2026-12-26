// The reference route request with and without the user's subject text. The browser's codec and the
// backend decode the same request, so both read the one file the backend's own test writes, and
// every request must get the same verdict on both ends: accepted, or refused.
import { describe, expect, it } from "vitest";
import shared from "../../tests/fixtures/reference_subject_route_v1.json";
import {
  cleanReferenceSubject,
  encodeProductionPlanningAction,
  isReferenceSubjectText,
  MAX_REFERENCE_SUBJECT_CODE_POINTS,
  referenceSubjectToSend,
} from "../src/contracts/productionPlanningCodec";

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const propose = {
  workspace_handle: `pw_${"a".repeat(43)}`,
  expected_workspace_revision: 1,
  expected_workspace_fingerprint: digest("1"),
  planning_context_id: "planning_one",
  expected_planning_revision: 2,
  admission_id: "admission.one",
};
const encode = (reference_route: unknown) =>
  encodeProductionPlanningAction("propose.one", "propose", {
    ...propose,
    reference_route,
  });

type Case = { name: string; request: unknown; verdict: "accepted" | number };
const cases = shared.cases as Case[];

describe("the shared subject-text route cases", () => {
  it("is the file the backend wrote, with the cases the rule needs", () => {
    expect(shared.schema).toBe("h3.context.reference_subject_route_cases.v1");
    const names = new Set(cases.map((row) => row.name));
    for (const needed of [
      "text_only_without_the_member",
      "text_only_400_code_points_outside_the_bmp",
      "401_code_points_outside_the_bmp",
      "expands_under_nfc",
      "user_references",
      "the_member_on_user_references",
      "null",
    ])
      expect(names.has(needed), needed).toBe(true);
    expect(names.size).toBe(cases.length);
    expect(cases.filter((row) => row.verdict === "accepted").length).toBe(8);
  });

  it.each(cases.filter((row) => row.verdict === "accepted"))(
    "accepts $name and sends it unchanged",
    ({ request }) => {
      expect(encode(request).payload).toEqual({
        ...propose,
        reference_route: request,
      });
    },
  );

  // A shape error (400) and a text refusal (422) are different refusals on the backend; the
  // browser has one refusal, and it must hold for both.
  it.each(cases.filter((row) => row.verdict !== "accepted"))(
    "refuses $name (backend verdict $verdict)",
    ({ request }) => {
      expect(() => encode(request)).toThrow();
    },
  );
});

describe("the NFC count", () => {
  // CRITICAL: the browser counts in the NFC form, as the backend does. The raw text below is 300
  // UTF-16 units and passes a count of the raw string; its NFC form is 600 code points.
  const expands = "\u0958".repeat(300);

  it("refuses a text that is short raw and too long once composed", () => {
    expect(expands.length).toBe(300);
    expect(expands.normalize("NFC").length).toBe(600);
    expect(isReferenceSubjectText(expands)).toBe(false);
  });

  it("accepts a text that is long raw and short once composed", () => {
    // Two UTF-16 units each (a decomposed letter and its mark), one code point once composed.
    const decomposed = "e\u0301".repeat(400);
    expect(decomposed.length).toBe(800);
    expect(isReferenceSubjectText(decomposed)).toBe(true);
    expect(isReferenceSubjectText(`${decomposed}x`)).toBe(false);
  });

  it("counts code points, not UTF-16 units", () => {
    expect(
      isReferenceSubjectText(
        "\u{1f600}".repeat(MAX_REFERENCE_SUBJECT_CODE_POINTS),
      ),
    ).toBe(true);
    expect(
      isReferenceSubjectText(
        "\u{1f600}".repeat(MAX_REFERENCE_SUBJECT_CODE_POINTS + 1),
      ),
    ).toBe(false);
  });
});

describe("the field's text", () => {
  it("keeps what is typed, cleaned, and leaves an edge space for the next word", () => {
    expect(cleanReferenceSubject("A tall woman ")).toBe("A tall woman ");
    expect(cleanReferenceSubject(" a")).toBe(" a");
  });

  it("turns line breaks and tabs into one space and drops other control characters", () => {
    expect(cleanReferenceSubject("a\nb")).toBe("a b");
    expect(cleanReferenceSubject("a\r\n\r\nb")).toBe("a b");
    expect(cleanReferenceSubject("a\tb")).toBe("a b");
    expect(cleanReferenceSubject("a\u2028b\u2029c")).toBe("a b c");
    expect(cleanReferenceSubject("a\u0000b\u200bc\u202ed")).toBe("abcd");
  });

  it("composes to NFC and stops at 400 code points", () => {
    expect(cleanReferenceSubject("e\u0301")).toBe("\u00e9");
    const long = cleanReferenceSubject("\u{1f600}".repeat(500));
    expect(Array.from(long).length).toBe(MAX_REFERENCE_SUBJECT_CODE_POINTS);
    // 300 characters that become 600 once composed are cut where the composed text reaches 400.
    const expanded = cleanReferenceSubject("\u0958".repeat(300));
    expect(Array.from(expanded).length).toBe(MAX_REFERENCE_SUBJECT_CODE_POINTS);
    expect(isReferenceSubjectText(expanded)).toBe(true);
  });

  it("sends the trimmed text, and nothing when there is no text", () => {
    expect(referenceSubjectToSend("  A tall woman  ")).toBe("A tall woman");
    expect(referenceSubjectToSend("a  b")).toBe("a  b");
    for (const empty of [undefined, "", "   ", "\n", "\u00a0", "\t \u200b"])
      expect(referenceSubjectToSend(empty), JSON.stringify(empty)).toBe(
        undefined,
      );
  });

  it("never sends a text the codec would refuse", () => {
    for (const raw of [
      "x".repeat(900),
      "\u{1f600}".repeat(450),
      "\u0958".repeat(300),
      "a\nb\u0000c",
      " \u00a0x\u00a0 ",
    ]) {
      const text = referenceSubjectToSend(raw);
      expect(text, JSON.stringify(raw)).not.toBeUndefined();
      expect(isReferenceSubjectText(text), JSON.stringify(raw)).toBe(true);
      expect(() =>
        encode({
          origin: "text_only",
          asset_binding_fingerprint: digest("a"),
          steps: 8,
          fast_generation: true,
          subject_text: text,
        }),
      ).not.toThrow();
    }
  });
});
