import { describe, expect, it } from "vitest";

import limits from "../../tests/fixtures/authoring_asset_limits.json";
import fixture from "../../tests/fixtures/m25_10_composition_contract_v1.json";
import {
  MAX_LANDMARKS,
  MAX_LANDMARKS_PER_ASSET,
  decodePublicCompositionSnapshot,
  publicCompositionFingerprint,
} from "../src/contracts/compositionCodec";

// One fixture holds the editor's per-asset timing-row bound and its pool; the backend test reads
// the same file, so changing either end alone fails one of the two.

type Wire = Record<string, unknown>;

function grow(asset: Wire, rows: number): void {
  asset.source_frame_count = rows;
  asset.landmarks = Array.from({ length: rows }, (_, index) => ({
    frame_index: index,
    pts: index * 512,
    dts: index * 512,
    duration_ticks: 512,
  }));
}

function pool(first: number, second: number, third: number): Wire {
  const wire = structuredClone(fixture.snapshot) as unknown as Wire;
  const assets = wire.assets as Wire[];
  const extra = structuredClone(assets[1]!);
  extra.asset_id = "vid-third";
  assets.splice(2, 0, extra);
  grow(assets[0]!, first);
  grow(assets[1]!, second);
  grow(assets[2]!, third);
  wire.public_fingerprint = publicCompositionFingerprint(wire);
  return wire;
}

describe("the editor's per-asset timing-row bound", () => {
  it("equals the shared fixture on the client mirror", () => {
    expect(MAX_LANDMARKS_PER_ASSET).toBe(limits.max_landmarks_per_asset);
    expect(MAX_LANDMARKS).toBe(limits.max_landmarks);
    expect(limits.retained_frame_ceiling).toBe(512);
    expect(MAX_LANDMARKS_PER_ASSET).toBe(
      (limits.qualified_max_duration_ms_per_segment / 1000) *
        limits.qualified_max_input_fps,
    );
  });

  it("admits three videos at the bound and refuses a row past either bound", () => {
    const atBound = pool(
      MAX_LANDMARKS_PER_ASSET,
      MAX_LANDMARKS_PER_ASSET,
      MAX_LANDMARKS_PER_ASSET,
    );
    const snapshot = decodePublicCompositionSnapshot(atBound);
    expect(
      snapshot.assets.reduce((sum, asset) => sum + asset.landmarks.length, 0),
    ).toBe(MAX_LANDMARKS);

    expect(() =>
      decodePublicCompositionSnapshot(
        pool(
          MAX_LANDMARKS_PER_ASSET + 1,
          MAX_LANDMARKS_PER_ASSET,
          MAX_LANDMARKS_PER_ASSET,
        ),
      ),
    ).toThrow();
    // Each asset is inside its own bound and only the pool is one row over.
    const overPool = pool(
      MAX_LANDMARKS_PER_ASSET,
      MAX_LANDMARKS_PER_ASSET,
      MAX_LANDMARKS_PER_ASSET,
    );
    const assets = overPool.assets as Wire[];
    const fourth = structuredClone(assets[1]!);
    fourth.asset_id = "vid-fourth";
    grow(fourth, 1);
    assets.splice(3, 0, fourth);
    overPool.public_fingerprint = publicCompositionFingerprint(overPool);
    expect(() => decodePublicCompositionSnapshot(overPool)).toThrow();
  });
});
