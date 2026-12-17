import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  MODE_TEMPLATE,
  spliceContextPipeline,
  type Json,
} from "../src/host/templateMaterialization";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TEMPLATES = join(
  ROOT,
  "reference/rm02/official/workflow_templates/templates",
);
const FACTS = JSON.parse(
  readFileSync(
    join(ROOT, "tests/fixtures/official_template_facts_v1.json"),
    "utf8",
  ),
) as { templates: { name: string; file_sha256: string }[] };
const MODES = ["t2va", "i2va", "fl2va", "l2va", "ref2va"] as const;
const IMAGE = { type: "LoadImage", widgetValues: ["chosen.png", "image"] };
const AUDIO = { type: "LoadAudio", widgetValues: ["chosen.wav"] };

function selectedMedia(mode: (typeof MODES)[number]) {
  if (mode === "ref2va")
    return {
      referenceImages: [IMAGE],
      referenceVideos: [],
      referenceAudios: [AUDIO],
    };
  return {
    ...(mode === "i2va" || mode === "fl2va" ? { firstFrame: IMAGE } : {}),
    ...(mode === "l2va" || mode === "fl2va"
      ? {
          lastFrame: {
            type: "LoadImage",
            widgetValues: ["tail.png", "image"],
          },
        }
      : {}),
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// The ignored, read-only official corpus is optional on public checkouts. Local
// acceptance runs these exact bytes, pinned independently of the output snapshot.
describe.runIf(
  FACTS.templates.every((row) =>
    existsSync(join(TEMPLATES, `${row.name}.json`)),
  ),
)("uncropped materialization against the pinned official templates", () => {
  // A placed last-frame or two-frame graph binds its size frame. Where the canvas carries the size
  // it does not, and these are the bytes 1.4.8 placed: the binding is the only difference.
  it.each([
    [
      "fl2va",
      "chosen",
      "1363374d1340b5a48104d2d7fcce7cd92396a7fc8bacc4802495dc28fe86c85b",
    ],
    [
      "fl2va",
      "template_defaults",
      "5d33a2363b343b02d46bc4f941b6575f79c5c8b8998424913aa70468385f5196",
    ],
    [
      "l2va",
      "chosen",
      "5371ffa07e5f77e6d93b50d41cfc2db2a446491b2a5e1eb9918b4d7bdd05c8f7",
    ],
    [
      "l2va",
      "template_defaults",
      "f5910b16ae9c12ee17ff90daa40cde733dab903434ac706f4ca665038918fdcb",
    ],
  ] as const)(
    "keeps the earlier %s bytes (%s) where the canvas carries the size",
    (taskMode, sourcePolicy, expected) => {
      const bytes = readFileSync(
        join(TEMPLATES, `${MODE_TEMPLATE[taskMode]!}.json`),
      );
      const result = spliceContextPipeline(
        JSON.parse(bytes.toString()) as Json,
        {
          taskMode,
          userIntent:
            "A red kite crosses the sky while the camera follows its arc.",
          durationSeconds: 5.167,
          canvasParameters: { aspect_ratio: "1:1 (Square)" },
          ...(sourcePolicy === "chosen"
            ? { media: selectedMedia(taskMode) }
            : {}),
        },
      );
      expect(
        createHash("sha256")
          .update(canonical(JSON.parse(JSON.stringify(result.workflow))))
          .digest("hex"),
      ).toBe(expected);
    },
  );

  it("preserves workflow bytes and ownership for every mode and source policy", () => {
    const rows = MODES.flatMap((taskMode) =>
      ["chosen", "template_defaults"].map((sourcePolicy) => {
        const name = MODE_TEMPLATE[taskMode]!;
        const bytes = readFileSync(join(TEMPLATES, `${name}.json`));
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(
          FACTS.templates.find((row) => row.name === name)!.file_sha256,
        );
        const result = spliceContextPipeline(
          JSON.parse(bytes.toString()) as Json,
          {
            taskMode,
            userIntent:
              "A red kite crosses the sky while the camera follows its arc.",
            durationSeconds: 5.167,
            ...(sourcePolicy === "chosen"
              ? { media: selectedMedia(taskMode) }
              : {}),
          },
        );
        return {
          taskMode,
          sourcePolicy,
          workflowSha256: createHash("sha256")
            .update(canonical(JSON.parse(JSON.stringify(result.workflow))))
            .digest("hex"),
          ownedNodeIds: result.ownedNodeIds,
          ownedLinkIds: result.ownedLinkIds,
          mediaNodeIds: result.mediaNodeIds,
        };
      }),
    );
    expect(rows).toMatchInlineSnapshot(`
      [
        {
          "mediaNodeIds": {
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            228,
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            237,
            238,
          ],
          "ownedNodeIds": [
            119,
            120,
            121,
            122,
            123,
            124,
            125,
            126,
          ],
          "sourcePolicy": "chosen",
          "taskMode": "t2va",
          "workflowSha256": "de59fba914e703ea8ebab52f4f6ab43dedbfacba0b025544d4590bfd729645b1",
        },
        {
          "mediaNodeIds": {
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            228,
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            237,
            238,
          ],
          "ownedNodeIds": [
            119,
            120,
            121,
            122,
            123,
            124,
            125,
            126,
          ],
          "sourcePolicy": "template_defaults",
          "taskMode": "t2va",
          "workflowSha256": "de59fba914e703ea8ebab52f4f6ab43dedbfacba0b025544d4590bfd729645b1",
        },
        {
          "mediaNodeIds": {
            "firstFrame": 114,
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            236,
            237,
            239,
            240,
            242,
          ],
          "ownedNodeIds": [
            121,
            122,
            123,
            124,
            125,
            126,
            127,
            128,
            129,
          ],
          "sourcePolicy": "chosen",
          "taskMode": "i2va",
          "workflowSha256": "966fbb35326a6472dbe03d177260121471c10e540984199b6056d0fa4c57cbf2",
        },
        {
          "mediaNodeIds": {
            "firstFrame": 114,
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            236,
            237,
            239,
            240,
            242,
          ],
          "ownedNodeIds": [
            121,
            122,
            123,
            124,
            125,
            126,
            127,
            128,
            129,
          ],
          "sourcePolicy": "template_defaults",
          "taskMode": "i2va",
          "workflowSha256": "615a57dd45574a50cd45de869f62da37adbb47224d5a6435c80d1a6db5324327",
        },
        {
          "mediaNodeIds": {
            "firstFrame": 114,
            "lastFrame": 130,
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            236,
            237,
            239,
            240,
            242,
            244,
          ],
          "ownedNodeIds": [
            121,
            122,
            123,
            124,
            125,
            126,
            127,
            128,
            129,
          ],
          "sourcePolicy": "chosen",
          "taskMode": "fl2va",
          "workflowSha256": "9ae2f605236363cf6d0b7cdd9f3a2b50daa459ee6f037fdfa5926ea9430e8b1e",
        },
        {
          "mediaNodeIds": {
            "firstFrame": 114,
            "lastFrame": 130,
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            236,
            237,
            239,
            240,
            242,
            244,
          ],
          "ownedNodeIds": [
            121,
            122,
            123,
            124,
            125,
            126,
            127,
            128,
            129,
          ],
          "sourcePolicy": "template_defaults",
          "taskMode": "fl2va",
          "workflowSha256": "1244892419e3db7c725232ab8a7c89c68af93e76b35387106bfed16f1d3668b8",
        },
        {
          "mediaNodeIds": {
            "lastFrame": 114,
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            236,
            237,
            239,
            240,
            242,
          ],
          "ownedNodeIds": [
            121,
            122,
            123,
            124,
            125,
            126,
            127,
            128,
            129,
          ],
          "sourcePolicy": "chosen",
          "taskMode": "l2va",
          "workflowSha256": "248f9b4280290e92e4413dd77f4097134acc15a234db84807f8fc0184dd78e39",
        },
        {
          "mediaNodeIds": {
            "lastFrame": 114,
            "referenceAudios": [],
            "referenceImages": [],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            229,
            230,
            231,
            232,
            233,
            234,
            235,
            236,
            237,
            239,
            240,
            242,
          ],
          "ownedNodeIds": [
            121,
            122,
            123,
            124,
            125,
            126,
            127,
            128,
            129,
          ],
          "sourcePolicy": "template_defaults",
          "taskMode": "l2va",
          "workflowSha256": "ddb9f783b491adb18666d38414c3ef8e78879910acd410e5b80fcabdacf9d017",
        },
        {
          "mediaNodeIds": {
            "referenceAudios": [
              149,
            ],
            "referenceImages": [
              137,
            ],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            283,
            284,
            285,
            286,
            287,
            288,
            289,
            290,
            291,
            292,
            293,
            295,
            297,
          ],
          "ownedNodeIds": [
            132,
            141,
            142,
            143,
            144,
            145,
            146,
            147,
            148,
          ],
          "sourcePolicy": "chosen",
          "taskMode": "ref2va",
          "workflowSha256": "b6b380ff06fcf40b0bbba82c04933419491c3997888f8d1ffae254f574cd8e14",
        },
        {
          "mediaNodeIds": {
            "referenceAudios": [],
            "referenceImages": [
              137,
              139,
            ],
            "referenceVideos": [],
          },
          "ownedLinkIds": [
            283,
            284,
            285,
            286,
            287,
            288,
            289,
            290,
            291,
            292,
            293,
            295,
            297,
          ],
          "ownedNodeIds": [
            132,
            141,
            142,
            143,
            144,
            145,
            146,
            147,
            148,
          ],
          "sourcePolicy": "template_defaults",
          "taskMode": "ref2va",
          "workflowSha256": "b1813e3b87ec53adcedba504374a267796104740a4f87ba6528f0a3aeb10b5ae",
        },
      ]
    `);
  });
});
