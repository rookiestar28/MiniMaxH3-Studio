/** The closed visual Ref2VA recipe: the one place the admitted reference sets are written down. */

// IMPORTANT: the visual Ref2VA recipe is closed to the sequence capacity of one image and one
// video per child, in the public slot ids and the order the Registry node emits them (images
// before videos). Widening these sets would admit a reference set the capacity refuses, and
// admitting an audio kind here would route around the audio hold. Keep this a leaf
// module: the start validator, the child resolver and the private splice all import it, and an
// import cycle between them would let one of them keep a private copy of the sets.
const VISUAL_RECIPE_SETS: readonly string[] = [
  JSON.stringify([["image_1", "image"]]),
  JSON.stringify([["video_1", "video"]]),
  JSON.stringify([
    ["image_1", "image"],
    ["video_1", "video"],
  ]),
];

export type VisualRecipeAsset = Readonly<{
  asset_id: string;
  role: "reference";
  kind: "image" | "video";
}>;

/**
 * The recipe a Context's references form, in the order the Registry emits them (images before
 * videos, every role `reference`), or undefined when they are not one of the closed sets.
 * Audio candidates are left out on purpose: a visual child never carries them, and the audio
 * hold refuses a plan that would. The backend still verifies the exact set before any child.
 */
export function visualRecipeAssets(
  candidates: readonly { asset_id: string; kind: string }[],
): readonly VisualRecipeAsset[] | undefined {
  const visual = candidates.filter(
    (row) => row.kind === "image" || row.kind === "video",
  );
  const ordered = [
    ...visual.filter((row) => row.kind === "image"),
    ...visual.filter((row) => row.kind === "video"),
  ];
  const rows = ordered.map((row) => ({
    assetId: row.asset_id,
    kind: row.kind,
    role: "reference",
  }));
  if (
    !isVisualRecipe(
      rows.map(() => "reference"),
      rows,
    )
  )
    return undefined;
  return Object.freeze(
    ordered.map((row) =>
      Object.freeze({
        asset_id: row.asset_id,
        role: "reference" as const,
        kind: row.kind as "image" | "video",
      }),
    ),
  );
}

export function isVisualRecipe(roles: unknown, rows: unknown): boolean {
  if (!Array.isArray(rows) || !Array.isArray(roles)) return false;
  const plain = rows.every(
    (row) =>
      row !== null &&
      typeof row === "object" &&
      Object.getPrototypeOf(row) === Object.prototype &&
      Object.keys(row).sort().join() === "assetId,kind,role" &&
      row.role === "reference",
  );
  return (
    plain &&
    VISUAL_RECIPE_SETS.includes(
      JSON.stringify(rows.map((row) => [row.assetId, row.kind])),
    ) &&
    JSON.stringify(roles) === JSON.stringify(rows.map(() => "reference"))
  );
}
