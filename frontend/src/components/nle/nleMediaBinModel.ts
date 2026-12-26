import type {
  AuthoringMediaKind,
  AuthoringSourceRow,
} from "../../contracts/authoringWorkbenchCodec";
import type { PublicCompositionAsset } from "../../contracts/compositionCodec";
import { formatTimelineTimecode } from "../../runtime/timelineNavigation";

export type NleMediaBinProjection = Readonly<{
  asset: PublicCompositionAsset;
  ordinal: number;
  label: string;
}>;

export type MediaFilter = "all" | "video" | "image" | "added";
export type MediaSort = "ordinal_asc" | "ordinal_desc";

/** Search only the public ordinal card label, never an asset identifier or private source path. */
export function selectMediaBinProjection(
  rows: readonly NleMediaBinProjection[],
  input: Readonly<{
    query: string;
    filter: MediaFilter;
    sort: MediaSort;
    addedAssetIds: ReadonlySet<string>;
    cardTemplate: string;
  }>,
): readonly NleMediaBinProjection[] {
  const query = input.query.trim().toLocaleLowerCase();
  const filtered = rows.filter(({ asset, ordinal }) => {
    if (input.filter === "added" && !input.addedAssetIds.has(asset.assetId))
      return false;
    if (
      (input.filter === "video" || input.filter === "image") &&
      asset.kind !== input.filter
    )
      return false;
    const displayedLabel = input.cardTemplate.replace(
      "{ordinal}",
      String(ordinal).padStart(2, "0"),
    );
    return displayedLabel.toLocaleLowerCase().includes(query);
  });
  return input.sort === "ordinal_desc" ? filtered.reverse() : filtered;
}

/**
 * A source the editor lists under "cannot be used" (, D17a). It carries the closed reason
 * code and the kind and position that name it, never a label, file name, path or hash: the wire
 * has none for a source that is not admitted, and the bin names cards by ordinal.
 */
export type NleUnusableSourceEntry = Readonly<{
  /** Only a React key; it is never rendered. */
  sourceId: string;
  kind: AuthoringMediaKind;
  /** 1-based position among every source of this kind in the projection, admitted ones included. */
  ordinal: number;
  reason: string | null;
}>;

/**
 * The seed marks every original source of a reopened project `source_not_bound`. Those files are
 * already on the timeline as assets, so listing them as "cannot be selected" would be false.
 * IMPORTANT: this is the one reason left out of the list; any other not-admissible reason is shown.
 */
const SOURCE_NOT_BOUND = "source_not_bound";

/**
 * The projection's source rows that are not admissible, as entries. The ordinal counts every row
 * of the kind (admitted or not) in projection order, so "Video 03" is the third video the
 * reference registry lists. A row that is admissible but not yet admitted is a candidate, not a
 * refusal, and is not listed.
 */
export function unusableSourceEntries(
  sources: readonly AuthoringSourceRow[],
): readonly NleUnusableSourceEntry[] {
  const seen: Record<AuthoringMediaKind, number> = {
    image: 0,
    video: 0,
    audio: 0,
  };
  const entries: NleUnusableSourceEntry[] = [];
  for (const row of sources) {
    seen[row.kind] += 1;
    if (row.admissible || row.reason === SOURCE_NOT_BOUND) continue;
    entries.push(
      Object.freeze({
        sourceId: row.sourceId,
        kind: row.kind,
        ordinal: seen[row.kind],
        reason: row.reason,
      }),
    );
  }
  return Object.freeze(entries);
}

type FrameRate = Readonly<{ num: number; den: number }>;

function validRate(value: FrameRate | null): value is FrameRate {
  return (
    value !== null &&
    Number.isSafeInteger(value.num) &&
    Number.isSafeInteger(value.den) &&
    value.num > 0 &&
    value.den > 0
  );
}

export function mediaBinProjection(
  assets: readonly PublicCompositionAsset[],
): readonly NleMediaBinProjection[] {
  return assets
    .filter(
      (asset): asset is PublicCompositionAsset & { kind: "video" | "image" } =>
        asset.kind === "video" || asset.kind === "image",
    )
    .map((asset, index) =>
      Object.freeze({
        asset,
        ordinal: index + 1,
        label: `Clip ${String(index + 1).padStart(2, "0")}`,
      }),
    );
}

export function mediaDurationTimecode(
  asset: PublicCompositionAsset,
  frameRate: FrameRate | null,
): string | null {
  if (!validRate(frameRate)) return null;
  const durationFrames = mediaInsertionDurationFrames(asset, frameRate);
  if (durationFrames === null) return null;
  return formatTimelineTimecode(durationFrames, frameRate.num / frameRate.den);
}

/**
 * the duration pill's compact form, `MM:SS` (or `H:MM:SS`), or whole frames below one
 * second (`1f` for a still), as the ruler labels sub-second marks. The full timecode stays in the
 * pill's tooltip and in the card's accessible name.
 */
export function mediaDurationPill(
  asset: PublicCompositionAsset,
  frameRate: FrameRate | null,
): string | null {
  if (!validRate(frameRate)) return null;
  const frames = mediaInsertionDurationFrames(asset, frameRate);
  if (frames === null) return null;
  const seconds = Math.floor((frames * frameRate.den) / frameRate.num);
  if (seconds < 1) return `${frames}f`;
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = `${pad(minutes)}:${pad(seconds % 60)}`;
  return hours > 0 ? `${hours}:${rest}` : rest;
}

export function mediaInsertionDurationFrames(
  asset: PublicCompositionAsset,
  frameRate: FrameRate | null,
): number | null {
  if (asset.kind === "image") return validRate(frameRate) ? 1 : null;
  if (
    asset.kind !== "video" ||
    asset.sourceFrameCount === null ||
    asset.sourceFrameCount < 1 ||
    asset.sourceTimeBase === null ||
    !Number.isSafeInteger(asset.sourceTimeBase.num) ||
    !Number.isSafeInteger(asset.sourceTimeBase.den) ||
    asset.sourceTimeBase.num < 1 ||
    asset.sourceTimeBase.den < 1 ||
    !validRate(frameRate)
  )
    return null;
  const first = asset.landmarks[0];
  const last = asset.landmarks.at(-1);
  if (first === undefined || last === undefined || first.frameIndex !== 0)
    return null;
  const sourceTicks =
    BigInt(last.pts) + BigInt(last.durationTicks) - BigInt(first.pts);
  if (sourceTicks < 1n) return null;
  // CRITICAL: sourceFrameCount is a source identity count, not an output duration. Reusing it
  // across frame rates overclaims the source interval and the core rejects the insert with
  // source_range_unavailable.
  const numerator =
    sourceTicks * BigInt(asset.sourceTimeBase.num) * BigInt(frameRate.num);
  const denominator = BigInt(asset.sourceTimeBase.den) * BigInt(frameRate.den);
  let frames = numerator / denominator;
  // CRITICAL: sound often ends a few milliseconds before the picture (AAC). The composition
  // contract needs the source samples of every output frame, so a clip as long as the video alone
  // is refused at its last frame and cannot be rendered. Shorten the clip to what the sound
  // covers; never pad the sound and never relax the contract's check.
  if (
    asset.embeddedAudio === "present_bound" &&
    asset.sourceSampleCount !== null
  ) {
    const covered =
      (BigInt(asset.sourceSampleCount) * BigInt(frameRate.num)) /
      (48_000n * BigInt(frameRate.den));
    if (covered < frames) frames = covered;
  }
  if (frames < 1n || frames > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(frames);
}

export function virtualMediaRange(
  input: Readonly<{
    itemCount: number;
    viewportWidth: number;
    viewportHeight: number;
    scrollTop: number;
    minimumCardWidth: number;
    rowHeight: number;
  }>,
): Readonly<{
  columns: number;
  visibleRows: number;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  mountedLimit: number;
}> {
  const columns = Math.max(
    1,
    Math.floor(
      Math.max(0, input.viewportWidth) / Math.max(1, input.minimumCardWidth),
    ),
  );
  const rowHeight = Math.max(1, input.rowHeight);
  const visibleRows = Math.max(
    1,
    Math.ceil(Math.max(0, input.viewportHeight) / rowHeight),
  );
  const totalRows = Math.ceil(Math.max(0, input.itemCount) / columns);
  const firstVisibleRow = Math.min(
    Math.max(0, totalRows - 1),
    Math.floor(Math.max(0, input.scrollTop) / rowHeight),
  );
  const startRow = Math.max(0, firstVisibleRow - 1);
  const endRow = Math.min(totalRows, firstVisibleRow + visibleRows + 1);
  return Object.freeze({
    columns,
    visibleRows,
    startIndex: Math.min(input.itemCount, startRow * columns),
    endIndex: Math.min(input.itemCount, endRow * columns),
    topSpacerPx: startRow * rowHeight,
    bottomSpacerPx: Math.max(0, totalRows - endRow) * rowHeight,
    mountedLimit: columns * (visibleRows + 2),
  });
}
