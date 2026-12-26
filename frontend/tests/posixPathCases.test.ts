import { describe, expect, it } from "vitest";

import cases from "../../tests/fixtures/posix_path_cases.json";
import { POSIX_ABSOLUTE_PATH } from "../src/contracts/posixPathPattern";

// The Python tests read the same table (tests/test_posix_paths.py), so a case added there runs here.
const recognizer = new RegExp(POSIX_ABSOLUTE_PATH, "i");

describe("the shared POSIX absolute-path recognizer", () => {
  it.each(cases.positive)("finds a path in %j", (text) => {
    expect(recognizer.test(text)).toBe(true);
  });

  it.each(cases.negative)("leaves %j alone", (text) => {
    expect(recognizer.test(text)).toBe(false);
  });
});
