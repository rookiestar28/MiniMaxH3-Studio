/**
 * The sequence members of a prepared context: which frames or references one child binds, and the
 * image every segment of a frame sequence takes its size from. Read closed, refused whole.
 */
import { ManagedSequenceClientError } from "./managedSequenceClient";
import type {
  PreparedContextFields,
  ProductionManagedPreparedContext,
  ProductionPreparedReference,
  SequenceMembers,
} from "./managedPreparedContextContract";
import {
  decodeSequenceMediaBindingSet,
  decodeVisualSequenceMediaBindingSet,
  type VisualSequenceMediaBindingSet,
} from "./sequenceMediaBindings";
import { frameSizeRole, frameSourceScale } from "./sequenceGeometry";

export const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function reject(code = "invalid_response", status = 500): never {
  throw new ManagedSequenceClientError(code, status);
}

export function requiredText(
  value: unknown,
  pattern: RegExp = identifier,
): string {
  if (typeof value !== "string" || !pattern.test(value)) return reject();
  return value;
}

function visualSequenceMembers(
  base: PreparedContextFields,
  wire: Record<string, unknown>,
  profile: ProductionManagedPreparedContext["profile"],
  references: readonly ProductionPreparedReference[],
): Extract<SequenceMembers, { sequence_task_mode: "ref2va" }> {
  const lowering = base.canonical_lowering;
  // IMPORTANT: a visual child reads its whole ordered set from three agreeing views: the public
  // references, the retained V2 binding set and the canonical recipe. Any disagreement means the
  // child would bind sources other than its authorized set, so every view must name the same rows.
  if (
    base.task_mode !== "ref2va" ||
    profile.name !== "h3_full_reference" ||
    wire.geometry_donor_asset_id !== null ||
    lowering === null ||
    !("taskMode" in lowering) ||
    lowering.taskMode !== "ref2va"
  )
    return reject();
  let bindings: VisualSequenceMediaBindingSet;
  try {
    bindings = decodeVisualSequenceMediaBindingSet(wire.media_bindings);
  } catch {
    return reject();
  }
  const expected = JSON.stringify(
    references.map((row) => [row.asset_id, row.role, row.kind]),
  );
  if (
    JSON.stringify(
      bindings.entries.map((row) => [row.asset_id, row.role, row.kind]),
    ) !== expected ||
    JSON.stringify(
      lowering.bindingAssets.map((row) => [row.assetId, row.role, row.kind]),
    ) !== expected
  )
    return reject();
  return Object.freeze({
    sequence_task_mode: "ref2va" as const,
    media_bindings: bindings,
    geometry_donor_asset_id: null,
  });
}

/**
 * The V2-shaped members of a prepared context, shared by V2 and V3. A text-only sequence (no
 * media at all) exists only in V3: the earlier versions never carried one.
 */
export function sequenceMembers(
  base: PreparedContextFields,
  wire: Record<string, unknown>,
  mode: string,
  profile: ProductionManagedPreparedContext["profile"],
  references: readonly ProductionPreparedReference[],
  admitTextOnly: boolean,
): SequenceMembers {
  if (wire.sequence_task_mode === "ref2va")
    return visualSequenceMembers(base, wire, profile, references);
  const sequenceMode = wire.sequence_task_mode;
  if (
    sequenceMode !== "i2va" &&
    sequenceMode !== "l2va" &&
    sequenceMode !== "fl2va" &&
    !(admitTextOnly && sequenceMode === "t2va")
  )
    reject();
  const donor =
    wire.geometry_donor_asset_id === null
      ? null
      : requiredText(wire.geometry_donor_asset_id);
  // One image sizes a frame sequence, unless the canvas carries the size (the backend's rule).
  const sizesFromImage =
    sequenceMode !== "t2va" &&
    frameSourceScale(base.canvas_parameters) !== null;
  if (sizesFromImage !== (donor !== null) || profile.name !== "h3_base")
    reject();
  const expectedRoles =
    mode === "i2va"
      ? ["first_frame"]
      : mode === "l2va"
        ? ["last_frame"]
        : mode === "fl2va"
          ? ["first_frame", "last_frame"]
          : mode === "t2va"
            ? []
            : reject();
  if (
    references.length !== expectedRoles.length ||
    references.some(
      (ref) => ref.kind !== "image" || !expectedRoles.includes(ref.role),
    )
  )
    reject();
  let bindings:
    import("./sequenceMediaBindings").SequenceMediaBindingSet | null = null;
  try {
    bindings =
      wire.media_bindings === null
        ? null
        : decodeSequenceMediaBindingSet(wire.media_bindings);
  } catch {
    return reject();
  }
  const required = new Set(references.map((row) => row.asset_id));
  if (donor !== null) required.add(donor);
  if (
    (bindings?.entries.length ?? 0) !== required.size ||
    (bindings?.entries ?? []).some((row) => !required.has(row.asset_id)) ||
    references.some(
      (ref) =>
        !bindings?.entries.some(
          (row) => row.asset_id === ref.asset_id && row.role === ref.role,
        ),
    ) ||
    (donor !== null &&
      !bindings?.entries.some(
        (row) =>
          row.asset_id === donor &&
          sequenceMode !== "t2va" &&
          row.role === frameSizeRole(sequenceMode as "i2va" | "l2va" | "fl2va"),
      ))
  )
    reject();
  // The two branches are identical on purpose: TypeScript only proves that a mode belongs to its
  // variant when it sees each literal on its own, and merging them would need an unsound cast.
  return sequenceMode === "t2va"
    ? Object.freeze({
        sequence_task_mode: sequenceMode,
        media_bindings: bindings,
        geometry_donor_asset_id: donor,
      })
    : Object.freeze({
        sequence_task_mode: sequenceMode,
        media_bindings: bindings,
        geometry_donor_asset_id: donor,
      });
}
