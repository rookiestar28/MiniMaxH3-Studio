/** The V6 prepared observation of a visual Ref2VA child and the seam that produces it. */
import { describe, expect, it, vi } from "vitest";
import {
  buildManagedAppModePreparation,
  type AppModeInputs,
} from "../src/host/appMode";
import {
  AppModeError,
  type AppModeStartOptions,
} from "../src/host/appModeContract";
import { observeManagedAppModeSources } from "../src/host/appModeSourceObservation";
import {
  INPUT_GEOMETRY_RECEIPT_SCHEMA,
  INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA,
} from "../src/host/inputGeometry";
import { visualSequenceMediaBindingFingerprint } from "../src/host/sequenceMediaBindings";
import { createQualifiedBasePrompt } from "./support/qualifiedBasePrompt";
import { completeVisualChild } from "./support/visualReferenceChildFixture";
import { fp } from "./support/visualReferenceFixtures";

// A valid visual child request: the helper refuses a Ref2VA request with no reference selection,
// and a refusal test is only meaningful against a control that builds.
const inputs: AppModeInputs = completeVisualChild(["image", "video"]).inputs;
const ownedGraph = Object.freeze({
  nodeIds: Object.freeze(["1", "8", "45"]),
  linkIds: Object.freeze(["15", "17", "18"]),
  anchorNodeId: "6",
  fingerprint: `sha256:${"b".repeat(64)}`,
});
const IMAGE_ROW = {
  asset_id: "image_1",
  role: "reference",
  kind: "image" as const,
  receipt_handle: "ig_" + "n".repeat(40),
  source_fingerprint: fp("d"),
};
const VIDEO_ROW = {
  asset_id: "video_1",
  role: "reference",
  kind: "video" as const,
  receipt_handle: "ig_" + "m".repeat(40),
  source_fingerprint: fp("e"),
};
const visualSources = {
  media_binding_fingerprint: fp("c"),
  source_identities: [IMAGE_ROW, VIDEO_ROW],
};

function prepare(
  sources: unknown,
  taskInputs: AppModeInputs = inputs,
  route: "new" | "replace" | "existing" = "replace",
) {
  return buildManagedAppModePreparation(
    {
      output: createQualifiedBasePrompt(taskInputs),
      workflow: {},
    },
    taskInputs,
    route,
    "sha256:" + "a".repeat(64),
    ownedGraph,
    undefined,
    undefined,
    undefined,
    sources as never,
  );
}
const codeOf = (action: () => unknown) => {
  try {
    action();
  } catch (error) {
    return (error as AppModeError).code;
  }
  return undefined;
};

describe("V6 prepared observation of a visual child", () => {
  it("emits the kind-bearing rows under the V6 schema without a source identity", () => {
    const prepared = prepare(visualSources);
    expect(prepared.observation.schema).toBe(
      "h3.context.prepared_graph_observation.v6",
    );
    expect(Object.hasOwn(prepared.observation, "source_identity")).toBe(false);
    expect(prepared.observation.source_identities).toEqual(
      visualSources.source_identities,
    );
    expect(prepared.observation.media_binding_fingerprint).toBe(
      visualSources.media_binding_fingerprint,
    );
    expect(JSON.stringify(prepared.observation)).not.toMatch(
      /synthetic\/|crop_region|locator/,
    );
  });

  it.each([
    ["an image only", [IMAGE_ROW]],
    ["a video only", [VIDEO_ROW]],
    [
      "two references with the same role",
      [IMAGE_ROW, VIDEO_ROW], // both carry the role `reference`; V5 forbids a repeated role
    ],
  ])("admits %s", (_name, rows) => {
    const prepared = prepare({ ...visualSources, source_identities: rows });
    expect(prepared.observation.source_identities).toEqual(rows);
  });

  const mutate = (change: (rows: Record<string, unknown>[]) => unknown) => {
    const rows = structuredClone([IMAGE_ROW, VIDEO_ROW]) as Record<
      string,
      unknown
    >[];
    const replaced = change(rows);
    return {
      ...visualSources,
      source_identities: replaced === undefined ? rows : replaced,
    };
  };
  // A receipt defect is a seam failure, exactly as in the frame reader; every other defect is
  // a malformed request.
  const REFUSALS: readonly (readonly [string, () => unknown, string?])[] = [
    [
      "a row without its kind",
      () => mutate((rows) => void delete rows[0]!.kind),
    ],
    ["an unknown kind", () => mutate((rows) => void (rows[0]!.kind = "audio"))],
    ["a foreign row key", () => mutate((rows) => void (rows[0]!.foreign = 1))],
    [
      "a numeric asset id",
      () => mutate((rows) => void (rows[0]!.asset_id = 7)),
    ],
    ["a null row", () => mutate((rows) => void (rows[0] = null as never))],
    [
      "a duplicate asset id",
      () => mutate((rows) => void (rows[1]!.asset_id = rows[0]!.asset_id)),
    ],
    [
      "four rows",
      () =>
        mutate((rows) => [
          ...rows,
          { ...rows[0]!, asset_id: "image_2" },
          { ...rows[0]!, asset_id: "image_3" },
        ]),
    ],
    ["no rows", () => mutate(() => [])],
    [
      "a frame role",
      () => mutate((rows) => void (rows[0]!.role = "first_frame")),
    ],
    [
      "a role other than reference",
      () => mutate((rows) => void (rows[0]!.role = "primary")),
    ],
    [
      "a malformed receipt handle",
      () => mutate((rows) => void (rows[1]!.receipt_handle = "ig_short")),
      "incompatible_seam",
    ],
    [
      "a malformed source fingerprint",
      () => mutate((rows) => void (rows[1]!.source_fingerprint = "sha256:z")),
      "incompatible_seam",
    ],
    [
      "a missing binding fingerprint",
      () => ({ ...visualSources, media_binding_fingerprint: null }),
    ],
    ["a foreign top-level key", () => ({ ...visualSources, foreign: 1 })],
  ];
  it.each(REFUSALS.map((row) => [...row] as const))(
    "refuses %s",
    (_name, build, code = "invalid_request") => {
      expect(codeOf(() => prepare(build()))).toBe(code);
    },
  );

  it("refuses visual rows on a frame-mode child and frame rows on a visual child", () => {
    const frameInputs: AppModeInputs = {
      task_mode: "t2va",
      user_intent: "Synthetic managed lifecycle intent.",
      duration_milliseconds: 8_000,
      frame_count: 192,
    };
    expect(codeOf(() => prepare(visualSources, frameInputs))).toBe(
      "invalid_request",
    );
    expect(
      codeOf(() =>
        prepare({
          media_binding_fingerprint: fp("c"),
          source_identities: [
            {
              asset_id: "first_frame_1",
              role: "first_frame",
              receipt_handle: IMAGE_ROW.receipt_handle,
              source_fingerprint: IMAGE_ROW.source_fingerprint,
            },
          ],
        }),
      ),
    ).toBe("invalid_request");
  });

  it("keeps the existing route out of private sequence sources", () => {
    expect(codeOf(() => prepare(visualSources, inputs, "existing"))).toBe(
      "invalid_request",
    );
  });
});

describe("source observation of a visual child through its two observers", () => {
  function setup(kinds: readonly ("image" | "video")[]) {
    const child = completeVisualChild(kinds);
    const image = vi.fn(async (_request: unknown, _signal?: AbortSignal) => ({
      schema: INPUT_GEOMETRY_RECEIPT_SCHEMA,
      receipt_handle: "ig_" + "f".repeat(40),
      source_fingerprint: fp("1"),
    }));
    const video = vi.fn(async (_request: unknown, _signal?: AbortSignal) => ({
      schema: INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA,
      kind: "video" as const,
      receipt_handle: "ig_" + "g".repeat(40),
      source_fingerprint: fp("2"),
    }));
    const options = (extra: Record<string, unknown> = {}) =>
      ({
        preparedSequenceMedia: child.prepared,
        observeSourceIdentity: image,
        observeVideoSourceIdentity: video,
        ...extra,
      }) as unknown as AppModeStartOptions;
    const run = (opts: AppModeStartOptions) =>
      observeManagedAppModeSources(
        child.inputs,
        opts,
        "replace",
        {},
        child.compiled,
        child.result.mediaNodeIds,
        child.result.anchorNodeId,
        () => child.result.workflow,
      );
    return { child, image, video, options, run };
  }

  it("returns the V6 rows for an image and a video child", async () => {
    const { child, options, run, image, video } = setup(["image", "video"]);
    const controller = new AbortController();
    const result = await run(options({ signal: controller.signal }));
    expect(result.sourceIdentity).toBeUndefined();
    expect(result.sequenceSources?.source_identities).toEqual([
      {
        asset_id: "image_1",
        role: "reference",
        kind: "image",
        receipt_handle: "ig_" + "f".repeat(40),
        source_fingerprint: fp("1"),
      },
      {
        asset_id: "video_1",
        role: "reference",
        kind: "video",
        receipt_handle: "ig_" + "g".repeat(40),
        source_fingerprint: fp("2"),
      },
    ]);
    expect(result.sequenceSources?.media_binding_fingerprint).toBe(
      visualSequenceMediaBindingFingerprint(child.prepared.bindings),
    );
    // Both observers carry the run's abort signal as their second argument.
    expect(image.mock.calls[0]![1]).toBe(controller.signal);
    expect(video.mock.calls[0]![1]).toBe(controller.signal);
  });

  it("produces rows that the V6 reader admits unchanged", async () => {
    // The producer and the reader are written apart; this pins that their key sets agree.
    const { options, run } = setup(["image", "video"]);
    const result = await run(options());
    const prepared = prepare(result.sequenceSources);
    expect(prepared.observation.source_identities).toEqual(
      result.sequenceSources!.source_identities,
    );
    expect(prepared.observation.media_binding_fingerprint).toBe(
      result.sequenceSources!.media_binding_fingerprint,
    );
  });

  it("needs no video observer for an image-only child", async () => {
    const { options, run, video } = setup(["image"]);
    const result = await run(
      options({ observeVideoSourceIdentity: undefined }),
    );
    expect(result.sequenceSources?.source_identities).toHaveLength(1);
    expect(video).not.toHaveBeenCalled();
  });

  it("refuses a video child without its video observer before any receipt", async () => {
    const { options, run, image, video } = setup(["image", "video"]);
    await expect(
      run(options({ observeVideoSourceIdentity: undefined })),
    ).rejects.toMatchObject({ code: "sequence_media_changed" });
    expect(image).not.toHaveBeenCalled();
    expect(video).not.toHaveBeenCalled();
  });

  it("refuses an image child without its image observer", async () => {
    const { options, run } = setup(["image"]);
    await expect(
      run(options({ observeSourceIdentity: undefined })),
    ).rejects.toMatchObject({ code: "sequence_media_changed" });
  });

  it("stops at a run cancelled while the receipts were observed", async () => {
    const { options, run } = setup(["image", "video"]);
    const controller = new AbortController();
    const opts = options({
      signal: controller.signal,
      observeVideoSourceIdentity: async () => {
        controller.abort();
        return {
          schema: INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA,
          kind: "video" as const,
          receipt_handle: "ig_" + "g".repeat(40),
          source_fingerprint: fp("2"),
        };
      },
    });
    await expect(run(opts)).rejects.toMatchObject({ code: "cancelled" });
  });
});
