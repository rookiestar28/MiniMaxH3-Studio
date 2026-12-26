import { describe, expect, it } from "vitest";

import { clipTransitionDescription } from "../src/contracts/clipTransitionText";

describe("a description of a clip", () => {
  it.each([
    ["three characters", "abc", "abc"],
    ["outer space cut", "  a fox \u3000", "a fox"],
    ["non-Latin text", "紅燈籠夜市", "紅燈籠夜市"],
    ["120 code points", "a".repeat(120), "a".repeat(120)],
    ["120 emoji", "\u{1F98A}".repeat(120), "\u{1F98A}".repeat(120)],
  ])("takes %s", (_name, value, sent) => {
    expect(clipTransitionDescription(value)).toBe(sent);
  });

  it.each([
    ["two characters", "ab"],
    ["two after trimming", "  ab  "],
    ["121 code points", "a".repeat(121)],
    ["a line break", "a fox\nruns"],
    ["a tab", "a\tfox"],
    ["a line separator", "a fox\u2028runs"],
    ["a paragraph separator", "a fox\u2029runs"],
    ["an unpaired surrogate", "a fox\ud800"],
    ["markup", "<d>hello</d>"],
    ["a single angle bracket", "a > b"],
  ])("refuses %s", (_name, value) => {
    expect(clipTransitionDescription(value)).toBeNull();
  });
});
