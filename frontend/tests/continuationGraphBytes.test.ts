/**
 * The graphs a continuous join leaves alone keep their bytes: a text-only child's join, and the
 * closing guide of a cut frame slot (its index offset is 0). Each digest was frozen from the tree
 * before frame and reference joins, with the same template bytes, inputs and identifier draws.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { sha256Text } from "../src/contracts/canonicalFingerprint";
import type { PreparedContinuationFields } from "../src/host/managedPreparedContextContract";
import { applySequenceContinuation } from "../src/host/sequenceContinuationMaterialization";
import { applySequenceClosingGuide } from "../src/host/sequenceFrameMaterialization";
import type { Json, SpliceResult } from "../src/host/templateGraphTopology";
import { spliceContextPipeline } from "../src/host/templateMaterialization";
import { CAPTURE_HANDLE, CONSUME_HANDLE } from "./support/continuationFixtures";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATES = join(
  resolve(HERE, "..", ".."),
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
);
const corpusPresent = ["t2v", "i2v"].every((name) =>
  existsSync(join(TEMPLATES, `video_minimax_h3_${name}.json`)),
);

const template = (name: string): Json =>
  JSON.parse(
    readFileSync(join(TEMPLATES, `video_minimax_h3_${name}.json`), "utf8"),
  ) as Json;

function fields(pinned: boolean): PreparedContinuationFields {
  return {
    join_policy: pinned ? "continuation_v1" : "cut",
    route: "r_g_l",
    pin_frames: pinned ? 39 : 0,
    head_trim_frames: pinned ? 39 : 0,
    generated_frames: pinned ? 175 : 158,
    expected_frames: pinned ? 136 : 158,
    pin_guide: pinned ? "continuation_pin" : null,
    capture_handle: CAPTURE_HANDLE,
    consume_handle: pinned ? CONSUME_HANDLE : null,
  };
}

const UUIDS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
] as const;

const digest = (result: SpliceResult): string =>
  sha256Text(JSON.stringify(result));

/** Frozen from the base tree; see the module comment. */
const BASE: Readonly<Record<string, string>> = {
  t2va_pinned:
    "sha256:8b9bed1c6e7b46d6eff59ea558ad9ad7a1496fa2c46fffe3480e2ef03408a9bc",
  t2va_capture_only:
    "sha256:672bd96eb28a3416862670336078f6eabb21ad84a78b31f94edb9e7a5089f437",
  l2va_cut_closing_8:
    "sha256:f68e1b6cb73e0137f2face50cd404b9afe91cdd47f011919c592da89c8acd485",
  l2va_cut_closing_15:
    "sha256:1293544ce7c7ee02bb76b7eae7e8b86a5be01043f938bbc8b9d384e11beb150a",
  fl2va_cut_closing_6:
    "sha256:fdc68b4e4a8708d6129d4532d75ef377cbdff79271d136663fd449aa4a5234b3",
};

function closing(mode: "l2va" | "fl2va", seconds: number): SpliceResult {
  const media =
    mode === "l2va"
      ? {
          lastFrame: {
            type: "LoadImage",
            widgetValues: ["tail.png", "image"],
          },
        }
      : {
          firstFrame: {
            type: "LoadImage",
            widgetValues: ["head.png", "image"],
          },
          lastFrame: {
            type: "LoadImage",
            widgetValues: ["tail.png", "image"],
          },
        };
  const spliced = spliceContextPipeline(template("i2v"), {
    taskMode: mode,
    userIntent: "A red kite crosses the sky.",
    durationSeconds: seconds,
    media,
    // The canvas carries the size, so the splice keeps the template's selector: these bytes pin the
    // closing guide, not the size rule.
    canvasParameters: { width: 1216, height: 672 },
  });
  return applySequenceClosingGuide(spliced, seconds);
}

describe.runIf(corpusPresent)("graphs a continuous join leaves alone", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const draws = () => {
    const uuid = vi.spyOn(crypto, "randomUUID");
    for (const value of UUIDS) uuid.mockReturnValueOnce(value);
    return uuid;
  };

  it.each([
    ["t2va_pinned", true],
    ["t2va_capture_only", false],
  ] as const)("keeps the text-only join's bytes (%s)", (name, pinned) => {
    draws();
    const base = spliceContextPipeline(template("t2v"), {
      taskMode: "t2va",
      userIntent: "A red kite crosses the sky.",
      durationSeconds: 5,
    });
    expect(digest(applySequenceContinuation(base, fields(pinned)).result)).toBe(
      BASE[name],
    );
  });

  it.each([
    ["l2va_cut_closing_8", "l2va", 8],
    ["l2va_cut_closing_15", "l2va", 15],
    ["fl2va_cut_closing_6", "fl2va", 6],
  ] as const)(
    "keeps a cut slot's closing guide bytes (%s)",
    (name, mode, seconds) => {
      draws();
      expect(digest(closing(mode, seconds))).toBe(BASE[name]);
    },
  );
});
