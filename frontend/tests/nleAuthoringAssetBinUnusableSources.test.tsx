import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NleAuthoringAssetBin } from "../src/components/nle/NleAuthoringAssetBin";
import { nleCopy } from "../src/components/nle/nleCopy";
import {
  unusableSourceEntries,
  type NleUnusableSourceEntry,
} from "../src/components/nle/nleMediaBinModel";
import { NleWorkspace } from "../src/components/nle/NleWorkspace";
import {
  PLAIN_REASON_TABLES,
  plainReason,
} from "../src/components/plainReasons";
import {
  decodeAuthoringProjection,
  NLE_AUTHORING_PROFILE_ID,
  NLE_AUTHORING_SCHEMA,
  NLE_OPERATION_PROFILE_ID_V2,
  type AuthoringSourceRow,
  type NleAuthoringStateV2,
} from "../src/contracts/authoringWorkbenchCodec";
import type { PublicCompositionAsset } from "../src/contracts/compositionCodec";
import { decodeProductionAuthoringImportResponse } from "../src/contracts/productionAuthoringImportCodec";
import type { AuthoringMediaSourceLeaseClient } from "../src/host/authoringMediaSourceLease";
import type { Locale } from "../src/i18n/catalog";
import type {
  AuthoringIntent,
  AuthoringViewState,
} from "../src/state/authoringViewState";
import { projectionWire, sourceWire } from "./support/authoringFixture";
import { SMOKE_SHAPE, authoringReady } from "./support/nleWorkspaceFixture";
import { bindingFixture, expandedState } from "./support/nleWorkspaceBinding";
import { importV2ResponseWire } from "./support/productionAuthoringImportFixture";

// A source the editor cannot use is listed in the media bin with the plain sentence for its reason
// (plan section 12, D17a). `sourceNotSelectable` had no reader after 497be08a1, so every sentence
// of that group was written and none was shown; these tests render the bin and the workspace.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const LOCALES: readonly Locale[] = ["en", "zh-TW", "zh-CN"];

const video: PublicCompositionAsset = Object.freeze({
  assetId: "asset.video",
  kind: "video",
  sourceTimeBase: Object.freeze({ num: 1, den: 24 }),
  sourceFrameCount: 48,
  sourceSampleCount: null,
  embeddedAudio: "absent",
  timestampPolicy: "nonnegative_monotonic_v1",
  landmarks: Object.freeze([
    Object.freeze({ frameIndex: 0, pts: 0, dts: 0, durationTicks: 1 }),
    Object.freeze({ frameIndex: 47, pts: 47, dts: 47, durationTicks: 1 }),
  ]),
});

function authoringState(): NleAuthoringStateV2 {
  return {
    schema: NLE_AUTHORING_SCHEMA,
    profileId: NLE_AUTHORING_PROFILE_ID,
    operationProfileId: NLE_OPERATION_PROFILE_ID_V2,
    projectId: "project.1",
    workspaceHandle: "workspace.1",
    workspaceRevision: 3,
    workspaceFingerprint: `sha256:${"1".repeat(64)}`,
    timelineRevision: 4,
    timelineFingerprint: `sha256:${"2".repeat(64)}`,
    authoringFingerprint: `sha256:${"3".repeat(64)}`,
    editCapacityFrames: 3_600,
    contentEndExclusive: 0,
    assets: [video],
    tracks: [
      {
        trackId: "track.primary",
        kind: "primary_video",
        order: 0,
        enabled: true,
        locked: false,
      },
    ],
    clips: [],
    audioExtension: Object.freeze({}),
    blockers: [],
  };
}

function entry(
  kind: NleUnusableSourceEntry["kind"],
  ordinal: number,
  reason: string | null,
): NleUnusableSourceEntry {
  return { sourceId: `source.${kind}.${ordinal}`, kind, ordinal, reason };
}

function renderBin(
  locale: Locale,
  unusableSources: readonly NleUnusableSourceEntry[] | undefined,
  onIntent: (intent: AuthoringIntent) => Promise<void> = vi.fn(
    async () => undefined,
  ),
) {
  return render(
    <NleAuthoringAssetBin
      locale={locale}
      authoring={authoringState()}
      highlightedAssetIds={[]}
      busy={false}
      runtimeEpoch={1}
      leaseClient={{} as AuthoringMediaSourceLeaseClient}
      currentFrame={() => 0}
      onIntent={onIntent}
      {...(unusableSources === undefined ? {} : { unusableSources })}
    />,
  );
}

function entries(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>("[data-h3-nle-source-unusable]"),
  ];
}

function sentenceOf(item: HTMLElement): string {
  return item.querySelector(".h3-nle-thumbnail-status")!.textContent ?? "";
}

// One reason of each class the seed publishes for a source it does not admit: the three capture
// refusals, the set's own reasons, and a capacity reason. `capacity_audio_total` had no sentence.
const REASONS = [
  "reference_copy_too_large",
  "reference_codec_unsupported",
  "reference_container_unsupported",
  "reference_colour_unsupported",
  "reference_too_long",
  "reference_conversion_failed",
  "missing_duration",
  "timed_duration",
  "duplicate_source",
  "kind_mismatch",
  "capacity_image",
  "capacity_audio_total",
] as const;

const UNKNOWN_REASONS = [
  "refusal_unclassified",
  "made_up_reason_code",
  null,
] as const;

describe("NleAuthoringAssetBin lists the sources it cannot use", () => {
  it.each(LOCALES)(
    "%s: every reason class reads its own sentence and never its code",
    (locale) => {
      const fallback = PLAIN_REASON_TABLES[locale].sourceNotSelectable.fallback;
      const view = renderBin(
        locale,
        REASONS.map((reason, index) => entry("video", index + 1, reason)),
      );
      const shown = entries(view.container);
      expect(shown).toHaveLength(REASONS.length);
      for (const [index, reason] of REASONS.entries()) {
        const sentence = sentenceOf(shown[index]!);
        expect(sentence, reason).toBe(
          plainReason(locale, "sourceNotSelectable", reason),
        );
        expect(sentence, reason).not.toBe(fallback);
        expect(shown[index]!.outerHTML, reason).not.toContain(reason);
      }
    },
  );

  it.each([
    ["en", "cannot be selected: audio limit reached"],
    ["zh-TW", "無法選用：已達音訊上限"],
    ["zh-CN", "无法选用：已达音频上限"],
  ] as const)(
    "%s: the total audio ceiling has a sentence of its own",
    (locale, sentence) => {
      const view = renderBin(locale, [
        entry("audio", 1, "capacity_audio_total"),
      ]);
      expect(sentenceOf(entries(view.container)[0]!)).toBe(sentence);
    },
  );

  it.each(LOCALES)(
    "%s: an unclassified, unknown or missing reason reads as the group's fallback",
    (locale) => {
      const fallback = PLAIN_REASON_TABLES[locale].sourceNotSelectable.fallback;
      const view = renderBin(
        locale,
        UNKNOWN_REASONS.map((reason, index) =>
          entry("image", index + 1, reason),
        ),
      );
      const shown = entries(view.container);
      expect(shown).toHaveLength(UNKNOWN_REASONS.length);
      for (const item of shown) {
        expect(sentenceOf(item)).toBe(fallback);
        expect(item.outerHTML).not.toContain("made_up_reason_code");
        expect(item.outerHTML).not.toContain("refusal_unclassified");
      }
    },
  );

  it.each([
    [
      "en",
      "Cannot be used",
      { video: "Video", image: "Picture", audio: "Audio" },
    ],
    ["zh-TW", "無法使用", { video: "影片", image: "圖片", audio: "音訊" }],
    ["zh-CN", "无法使用", { video: "视频", image: "图片", audio: "音频" }],
  ] as const)(
    "%s: the heading and the name are the kind word and the two-digit ordinal",
    (locale, heading, words) => {
      const view = renderBin(locale, [
        entry("video", 2, "timed_duration"),
        entry("image", 11, "kind_mismatch"),
        entry("audio", 1, "capacity_audio_total"),
      ]);
      const shown = entries(view.container);
      expect(
        view.container.querySelector("[data-h3-nle-unusable-heading]")
          ?.textContent,
      ).toBe(heading);
      expect(
        shown.map((item) => item.querySelector("strong")?.textContent),
      ).toEqual([
        `${words.video} 02`,
        `${words.image} 11`,
        `${words.audio} 01`,
      ]);
      // The art block carries the kind word, as an admitted card's does.
      expect(
        shown.map(
          (item) => item.querySelector(".h3-nle-media-art")?.textContent,
        ),
      ).toEqual([words.video, words.image, words.audio]);
      // `nleCopy` is the one source of these words.
      expect(nleCopy(locale).assets.unusableHeading).toBe(heading);
    },
  );

  it("lists nothing and no heading when there is no unusable source", () => {
    for (const unusable of [undefined, []] as const) {
      const view = renderBin("en", unusable);
      expect(entries(view.container)).toHaveLength(0);
      expect(
        view.container.querySelector("[data-h3-nle-unusable-heading]"),
      ).toBeNull();
      view.unmount();
    }
  });

  it("an entry is not a control: nothing activates, drags, places or opens it", () => {
    const onIntent = vi.fn(async (_intent: AuthoringIntent) => undefined);
    const view = renderBin(
      "en",
      [entry("video", 1, "reference_copy_too_large")],
      onIntent,
    );
    const item = entries(view.container)[0]!;
    expect(item.querySelector("button, a, input, select, textarea")).toBeNull();
    expect(item.querySelector("[data-h3-nle-control]")).toBeNull();
    expect(item.querySelector(".h3-nle-media-more")).toBeNull();
    expect(item.querySelector("[draggable]")).toBeNull();
    const group = within(item).getByRole("group");
    expect(group.hasAttribute("draggable")).toBe(false);
    for (const fire of [
      () => fireEvent.click(group),
      () => fireEvent.doubleClick(group),
      () => fireEvent.keyDown(group, { key: "Enter" }),
      () => fireEvent.keyDown(group, { key: " " }),
      () => fireEvent.keyDown(group, { key: "ContextMenu" }),
      () => fireEvent.contextMenu(group),
      () => fireEvent.dragStart(group),
      () =>
        fireEvent.pointerDown(group, { pointerId: 1, button: 0, buttons: 1 }),
      () => fireEvent.pointerUp(group, { pointerId: 1, button: 0 }),
    ]) {
      fire();
    }
    expect(onIntent).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(view.container.querySelector("[data-h3-nle-drag-ghost]")).toBeNull();
  });

  it("an entry is a focusable, disabled group whose name and sentence are its accessible name and description", () => {
    const view = renderBin("en", [
      entry("video", 2, "reference_copy_too_large"),
    ]);
    const item = entries(view.container)[0]!;
    const group = within(item).getByRole("group", { name: "Video 02" });
    expect(group.getAttribute("aria-disabled")).toBe("true");
    expect(group.getAttribute("tabindex")).toBe("0");
    const labelled = document.getElementById(
      group.getAttribute("aria-labelledby")!,
    );
    const described = document.getElementById(
      group.getAttribute("aria-describedby")!,
    );
    expect(labelled?.textContent).toBe("Video 02");
    expect(described?.textContent).toBe("cannot be selected: file too large");
    group.focus();
    expect(document.activeElement).toBe(group);
  });

  it("two entries keep their own name and description (no shared id)", () => {
    const view = renderBin("en", [
      entry("video", 1, "timed_duration"),
      entry("video", 2, "missing_duration"),
    ]);
    expect(entries(view.container)).toHaveLength(2);
    const ids = [...view.container.querySelectorAll("[id]")].map(
      (node) => node.id,
    );
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of entries(view.container)) {
      const group = within(item).getByRole("group");
      expect(
        document.getElementById(group.getAttribute("aria-describedby")!)
          ?.textContent,
      ).toBe(sentenceOf(item));
    }
  });

  it("the filter and the search box hide or keep the entries by the bin's own rule", () => {
    const onIntent = vi.fn(async () => undefined);
    const view = renderBin(
      "en",
      [
        entry("video", 2, "timed_duration"),
        entry("image", 1, "kind_mismatch"),
        entry("audio", 1, "capacity_audio_total"),
      ],
      onIntent,
    );
    view.container.querySelector<HTMLElement>(
      ".h3-nle-media-scroll",
    )!.scrollTo = vi.fn();
    const pick = (value: string) => {
      fireEvent.click(
        view.container.querySelector(
          '[data-h3-nle-control="media.sort_filter"]',
        )!,
      );
      fireEvent.click(
        document.querySelector(
          `[data-h3-nle-control="media.filter"] [data-h3-nle-value="${value}"]`,
        )!,
      );
    };
    const names = () =>
      entries(view.container).map(
        (item) => item.querySelector("strong")?.textContent,
      );
    expect(names()).toEqual(["Video 02", "Picture 01", "Audio 01"]);
    pick("video");
    expect(names()).toEqual(["Video 02"]);
    pick("image");
    expect(names()).toEqual(["Picture 01"]);
    pick("added");
    expect(names()).toEqual([]);
    expect(
      view.container.querySelector("[data-h3-nle-unusable-heading]"),
    ).toBeNull();
    pick("all");
    expect(names()).toEqual(["Video 02", "Picture 01", "Audio 01"]);
    fireEvent.change(
      view.container.querySelector('[data-h3-nle-control="media.search"]')!,
      { target: { value: "clip" } },
    );
    expect(names()).toEqual([]);
    expect(
      view.container.querySelector("[data-h3-nle-unusable-heading]"),
    ).toBeNull();
    // The count line still counts admitted assets only: the one card matches "clip", the entries are not counted.
    expect(
      view.container
        .querySelector("[data-h3-nle-media-count]")
        ?.getAttribute("data-h3-nle-media-count"),
    ).toBe("1");
  });

  it("an admitted asset renders exactly as before, with entries or without", () => {
    const baseline = renderBin("en", undefined);
    const admittedBefore = baseline.container.querySelector("ul")!.innerHTML;
    const count = baseline.container
      .querySelector("[data-h3-nle-media-count]")!
      .getAttribute("data-h3-nle-media-count");
    baseline.unmount();
    for (const unusable of [
      [],
      [
        entry("video", 2, "reference_copy_too_large"),
        entry("image", 1, "timed_duration"),
      ],
    ]) {
      const view = renderBin("en", unusable);
      expect(view.container.querySelector("ul")!.innerHTML).toBe(
        admittedBefore,
      );
      expect(
        view.container
          .querySelector("[data-h3-nle-media-count]")!
          .getAttribute("data-h3-nle-media-count"),
      ).toBe(count);
      expect(
        view.container.querySelectorAll("[data-h3-nle-asset]"),
      ).toHaveLength(1);
      view.unmount();
    }
  });

  it("an entry sits after the admitted list, in the same scroll area", () => {
    const view = renderBin("en", [entry("video", 2, "timed_duration")]);
    const scroll = view.container.querySelector(".h3-nle-media-scroll")!;
    const admitted = scroll.querySelector("[data-h3-nle-asset]")!;
    const listed = entries(view.container)[0]!;
    expect(scroll.contains(listed)).toBe(true);
    expect(
      admitted.compareDocumentPosition(listed) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

function row(overrides: Partial<AuthoringSourceRow>): AuthoringSourceRow {
  return {
    sourceId: "source.x",
    kind: "video",
    admitted: false,
    admissible: false,
    reason: "timed_duration",
    durationMilliseconds: null,
    label: null,
    pairedWith: null,
    derivedSoundtrack: null,
    preview: { available: false, reason: "not_bound" } as never,
    ...overrides,
  };
}

describe("unusableSourceEntries", () => {
  it("counts the ordinal over every source of the kind, in projection order", () => {
    const entriesOut = unusableSourceEntries([
      row({
        sourceId: "v1",
        admitted: true,
        admissible: true,
        reason: null,
        label: "<Video 1>",
      }),
      row({
        sourceId: "i1",
        kind: "image",
        admitted: true,
        admissible: true,
        reason: null,
        label: "<Picture 1>",
      }),
      row({ sourceId: "v2", reason: "reference_copy_too_large" }),
      row({ sourceId: "i2", kind: "image", reason: "kind_mismatch" }),
      row({ sourceId: "a1", kind: "audio", reason: "capacity_audio_total" }),
      row({ sourceId: "v3", reason: "timed_duration" }),
    ]);
    expect(
      entriesOut.map(({ kind, ordinal, reason }) => [kind, ordinal, reason]),
    ).toEqual([
      ["video", 2, "reference_copy_too_large"],
      ["image", 2, "kind_mismatch"],
      ["audio", 1, "capacity_audio_total"],
      ["video", 3, "timed_duration"],
    ]);
  });

  it("leaves out a usable source and a source that is only not bound", () => {
    expect(
      unusableSourceEntries([
        row({
          sourceId: "ok",
          admitted: false,
          admissible: true,
          reason: null,
        }),
        row({ sourceId: "reopened-1", reason: "source_not_bound" }),
        row({
          sourceId: "reopened-2",
          kind: "image",
          reason: "source_not_bound",
        }),
      ]),
    ).toEqual([]);
  });

  it("carries nothing but the id key, the kind, the ordinal and the reason", () => {
    const [only] = unusableSourceEntries([
      row({
        sourceId: "C:\\Users\\someone\\secret clip.mkv",
        label: "D:\\private\\name.webm",
        reason: "reference_container_unsupported",
        durationMilliseconds: 1234,
        pairedWith: "sha256:feedface",
      }),
    ]);
    expect(Object.keys(only!).sort()).toEqual([
      "kind",
      "ordinal",
      "reason",
      "sourceId",
    ]);
    expect(JSON.stringify({ ...only, sourceId: "" })).not.toMatch(
      /Users|secret|private|webm|mkv|sha256|1234/,
    );
  });

  it("shows no name, path, hash or id from a hostile row, in text or in any attribute", () => {
    const hostile = [
      row({
        sourceId: "C:\\Users\\someone\\secret clip.mkv",
        label: "D:\\private\\name.webm",
        reason: "reference_codec_unsupported",
        pairedWith: "sha256:feedface",
      }),
    ];
    const view = renderBin("en", unusableSourceEntries(hostile));
    const shown = entries(view.container)[0]!;
    expect(shown.querySelector("strong")?.textContent).toBe("Video 01");
    expect(sentenceOf(shown)).toBe(
      "cannot be selected: video format not supported",
    );
    expect(shown.outerHTML).not.toMatch(
      /Users|secret|private|name\.webm|\.mkv|sha256|feedface|codec_unsupported/i,
    );
  });
});

function reopenable() {
  const imported = decodeProductionAuthoringImportResponse(
    importV2ResponseWire(),
  );
  if (!("historyProjection" in imported))
    throw new Error("expected a V2 production import response");
  const legacy = authoringReady(SMOKE_SHAPE);
  if (!("timelineHistory" in legacy) || legacy.timelineHistory === undefined)
    throw new Error("expected the retained V1 fixture snapshot");
  return { imported, legacy };
}

function withRefusedRows(reasons: readonly [kind: string, reason: string][]) {
  const { imported, legacy } = reopenable();
  // The rows go through the real decoder first, which also proves their wire shape.
  const wire = projectionWire();
  const reference = wire.reference as Record<string, unknown>;
  (reference.sources as unknown[]).push(
    ...reasons.map(([kind, reason], index) =>
      sourceWire({
        source_id: `refused-${index + 1}`,
        kind,
        admitted: false,
        admissible: false,
        reason,
        duration_milliseconds: null,
        label: null,
        derived_soundtrack: null,
      }),
    ),
  );
  const refused = decodeAuthoringProjection(wire).reference.sources.filter(
    (source) => !source.admissible,
  );
  const authoring = {
    status: "ready",
    projection: {
      ...imported.authoringProjection,
      reference: {
        ...imported.authoringProjection.reference,
        sources: [
          ...imported.authoringProjection.reference.sources,
          ...refused,
        ],
      },
    },
    timelineHistory: legacy.timelineHistory,
    timelineHistoryV2: imported.historyProjection,
  } satisfies AuthoringViewState;
  return { authoring, imported };
}

describe("NleWorkspace hands the bin the sources its projection marks not usable", () => {
  it("lists a refused video and a refused picture, numbered among the sources of their kind", () => {
    const { authoring } = withRefusedRows([
      ["video", "reference_copy_too_large"],
      ["image", "kind_mismatch"],
    ]);
    const view = render(
      <NleWorkspace
        binding={bindingFixture({ authoring, state: expandedState() })}
        onEdgeGestureActive={() => undefined}
      />,
    );
    const bin = view.container.querySelector<HTMLElement>(
      '[data-h3-nle-region="asset-bin"]',
    )!;
    const shown = entries(bin);
    // The projection holds two admitted videos and one admitted picture before the refused rows.
    expect(
      shown.map((item) => item.querySelector("strong")?.textContent),
    ).toEqual(["Video 03", "Picture 02"]);
    expect(shown.map(sentenceOf)).toEqual([
      "cannot be selected: file too large",
      "cannot be selected: unsupported media type",
    ]);
  });

  it("lists a refused source as one of its own states, not as a clip: no card, no insert control", () => {
    const { authoring } = withRefusedRows([
      ["video", "reference_codec_unsupported"],
    ]);
    const view = render(
      <NleWorkspace
        binding={bindingFixture({ authoring, state: expandedState() })}
        onEdgeGestureActive={() => undefined}
      />,
    );
    const bin = view.container.querySelector<HTMLElement>(
      '[data-h3-nle-region="asset-bin"]',
    )!;
    const item = entries(bin)[0]!;
    expect(item.closest("[data-h3-nle-asset]")).toBeNull();
    expect(
      item.querySelector('[data-h3-nle-control="asset.insert"]'),
    ).toBeNull();
  });

  it("lists no refused source of a reopened project: every row there reads source_not_bound (a stated limit)", () => {
    const { authoring } = withRefusedRows([
      ["video", "source_not_bound"],
      ["image", "source_not_bound"],
    ]);
    const view = render(
      <NleWorkspace
        binding={bindingFixture({ authoring, state: expandedState() })}
        onEdgeGestureActive={() => undefined}
      />,
    );
    expect(entries(view.container)).toHaveLength(0);
    expect(
      view.container.querySelector("[data-h3-nle-unusable-heading]"),
    ).toBeNull();
  });

  it("changes nothing for a projection with no refused source", () => {
    const { authoring } = withRefusedRows([]);
    const view = render(
      <NleWorkspace
        binding={bindingFixture({ authoring, state: expandedState() })}
        onEdgeGestureActive={() => undefined}
      />,
    );
    expect(entries(view.container)).toHaveLength(0);
    expect(
      view.container.querySelector("[data-h3-nle-unusable-heading]"),
    ).toBeNull();
  });
});
