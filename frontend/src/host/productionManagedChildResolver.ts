import {
  canonicalStringFingerprint,
  sha256Text,
} from "../contracts/canonicalFingerprint";
import {
  type AppModeApp,
  type AppModeInputs,
  PRODUCTION_CANONICAL_LOWERING_SCHEMA,
  type ProductionCanonicalLowering,
  graphFingerprint,
} from "./appMode";
import { readActiveWorkflow } from "./canvasOwnedWrite";
import {
  PRODUCTION_FRAME_CANONICAL_LOWERING_SCHEMA,
  type ProductionCanonicalLoweringAsset,
} from "./appModeContract";
import { serializeGraph } from "./hostSeams";
import {
  MAX_SEQUENCE_MEDIA_BINDINGS,
  MAX_SEQUENCE_MEDIA_BINDING_BYTES,
  decodeSequenceMediaBindingSet,
  decodeVisualSequenceMediaBindingSet,
  type VisualSequenceMediaBindingSet,
} from "./sequenceMediaBindings";
import { isVisualRecipe } from "./visualReferenceRecipe";
import { parseManagedGenerationAcceleration } from "./templateAcceleration";
import {
  privateVisualMediaFromPrepared,
  resolvePreparedSequenceSpliceMedia,
  type PreparedSequenceMedia,
} from "./preparedSequenceMedia";
import { isBoundedPrivateCanonicalPrompt } from "./privateCanonicalPrompt";
import { continuationShapeAdmitted } from "./sequenceContinuationMaterialization";
import {
  LATTICE_OFFSET,
  LATTICE_STEP,
  MAX_GENERATED_FRAMES,
  PIN_FRAMES,
} from "../contracts/continuationLattice";
export {
  MAX_SEQUENCE_MEDIA_BINDINGS,
  MAX_SEQUENCE_MEDIA_BINDING_BYTES,
} from "./sequenceMediaBindings";
import {
  MANAGED_SEQUENCE_ROUTE,
  ManagedSequenceClientError,
  type EligibleSegmentExecution,
} from "./managedSequenceClient";
import type {
  ManagedSerialChildPlan,
  ManagedSerialResolveChild,
} from "./managedSequenceRunnerContract";
import {
  observeOwnedGraph,
  type OwnedGraphReference,
} from "./ownedGraphIdentity";
import {
  MANAGED_PREPARED_CONTEXT_SCHEMA,
  MANAGED_PREPARED_CONTEXT_V2_SCHEMA,
  MANAGED_PREPARED_CONTEXT_V3_SCHEMA,
  PIN_GUIDE_ROLE,
  type PreparedContextFields,
  type PreparedContinuationFields,
  type PreparedReferenceKind,
  type PreparedReferenceRole,
  type PreparedTaskMode,
  type ProductionManagedPreparedContext,
  type ProductionPreparedReference,
  type SequenceMembers,
} from "./managedPreparedContextContract";
import { type SegmentSeedRoute, segmentSeedOption } from "./segmentSeed";
export {
  MANAGED_PREPARED_CONTEXT_SCHEMA,
  MANAGED_PREPARED_CONTEXT_V2_SCHEMA,
  MANAGED_PREPARED_CONTEXT_V3_SCHEMA,
} from "./managedPreparedContextContract";
export type {
  ProductionManagedPreparedContext,
  ProductionPreparedReference,
} from "./managedPreparedContextContract";

export const MANAGED_PREPARED_CONTEXT_ACTION_SCHEMA =
  "h3.context.managed_prepared_context_action.v1" as const;
// IMPORTANT: 3*4096 binding bytes + 4096*4 Unicode prompt bytes + 4096 fixed-envelope
// bytes. Keep this derivation aligned with the backend; control messages remain at 8 KiB.
export const MAX_PREPARED_CONTEXT_RESPONSE_BYTES =
  MAX_SEQUENCE_MEDIA_BINDINGS * MAX_SEQUENCE_MEDIA_BINDING_BYTES +
  4_096 * 4 +
  4_096;

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const fingerprint = /^sha256:[0-9a-f]{64}$/;
const contextHandle = /^ws_[A-Za-z0-9_-]{32,96}$/;
// An opaque continuation handle: `sch_` and 22 URL-safe characters (128 random bits).
const continuationHandle = /^sch_[A-Za-z0-9_-]{22}$/;
// The pin is 39 frames and the model generates on the 5 + 17k lattice up to its trained 362.
// These are shape checks on a value the backend computed, never a recomputation from seconds.
// The constants are shared with the workbench codec (`contracts/continuationLattice.ts`).
const decimal = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const modes = new Set(["t2va", "i2va", "fl2va", "l2va", "ref2va"]);
const kinds = new Set(["image", "video", "audio"]);
const roles = new Set([
  "primary",
  "first_frame",
  "last_frame",
  "reference",
  "subject_reference",
  "style_reference",
  "motion_reference",
  "camera_reference",
  "editing_source",
  "continuation_source",
  "audio_source",
]);

type FetchResponse = Readonly<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

type ResolverDependencies = Readonly<{
  app: AppModeApp;
  fetchApi(path: string, init: RequestInit): Promise<FetchResponse>;
  currentOwnedGraphReference(): OwnedGraphReference | undefined;
  /** What the session knows of the plan's route; required, so a missing hand-over fails the type check. */
  referenceRoute: SegmentSeedRoute;
}>;

function reject(code = "invalid_response", status = 500): never {
  throw new ManagedSequenceClientError(code, status);
}

function object(value: unknown): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return reject();
  return value as Record<string, unknown>;
}

function closed(value: Record<string, unknown>, keys: readonly string[]): void {
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  )
    reject();
}

function requiredText(value: unknown, pattern: RegExp = identifier): string {
  if (typeof value !== "string" || !pattern.test(value)) return reject();
  return value;
}

function integer(value: unknown, minimum: number, maximum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  )
    return reject();
  return value;
}

function optionalInteger(value: unknown, maximum: number): number | null {
  return value === null ? null : integer(value, 1, maximum);
}

function validDurationDecimal(value: string): boolean {
  if (!decimal.test(value) || !/[1-9]/.test(value)) return false;
  const [whole, fraction = ""] = value.split(".");
  if (whole.length < 5) return true;
  if (whole.length > 5 || whole > "86400") return false;
  return whole < "86400" || !/[1-9]/.test(fraction);
}

function metadata(value: unknown): ProductionPreparedReference["metadata"] {
  if (value === null) return null;
  const wire = object(value);
  closed(wire, [
    "duration_seconds",
    "width",
    "height",
    "frame_count",
    "sample_rate",
    "channels",
  ]);
  const duration = wire.duration_seconds;
  if (
    duration !== null &&
    (typeof duration !== "string" || !validDurationDecimal(duration))
  )
    reject();
  return Object.freeze({
    duration_seconds: duration as string | null,
    width: optionalInteger(wire.width, 1_048_576),
    height: optionalInteger(wire.height, 1_048_576),
    frame_count: optionalInteger(wire.frame_count, 10_000_000),
    sample_rate: optionalInteger(wire.sample_rate, 768_000),
    channels: optionalInteger(wire.channels, 256),
  });
}

function reference(value: unknown): ProductionPreparedReference {
  const wire = object(value);
  closed(wire, [
    "asset_id",
    "kind",
    "role",
    "connection_order",
    "metadata",
    "paired_video_id",
  ]);
  if (!kinds.has(String(wire.kind)) || !roles.has(String(wire.role))) reject();
  if (
    wire.paired_video_id !== null &&
    (wire.kind !== "audio" ||
      typeof wire.paired_video_id !== "string" ||
      !identifier.test(wire.paired_video_id))
  )
    reject();
  if (
    (wire.role === "first_frame" || wire.role === "last_frame") &&
    wire.kind !== "image"
  )
    reject();
  return Object.freeze({
    asset_id: requiredText(wire.asset_id),
    kind: wire.kind as PreparedReferenceKind,
    role: wire.role as PreparedReferenceRole,
    connection_order: integer(wire.connection_order, 1, 1_000),
    metadata: metadata(wire.metadata),
    paired_video_id: wire.paired_video_id as string | null,
  });
}

function orderedReferences(
  value: unknown,
): readonly ProductionPreparedReference[] {
  if (!Array.isArray(value) || value.length > 12) return reject();
  const rows = value.map(reference);
  const byId = new Map(rows.map((row) => [row.asset_id, row] as const));
  if (
    byId.size !== rows.length ||
    rows.some((row, index) => row.connection_order !== index + 1)
  )
    reject();
  const pairedVideos = new Set<string>();
  let phase: "images" | "videos" | "audio" = "images";
  let imageCount = 0;
  let videoCount = 0;
  let pairedCount = 0;
  let standaloneAudioCount = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.kind === "image") {
      imageCount += 1;
      if (phase !== "images") reject();
      continue;
    }
    if (row.kind === "video") {
      videoCount += 1;
      if (phase === "audio") reject();
      phase = "videos";
      continue;
    }
    if (row.paired_video_id === null) {
      standaloneAudioCount += 1;
      phase = "audio";
      continue;
    }
    pairedCount += 1;
    if (phase === "audio" || pairedVideos.has(row.paired_video_id)) reject();
    const target = byId.get(row.paired_video_id);
    if (
      target?.kind !== "video" ||
      rows[index + 1] !== target ||
      target.connection_order !== row.connection_order + 1
    )
      reject();
    pairedVideos.add(row.paired_video_id);
    phase = "videos";
  }
  if (
    imageCount > 9 ||
    videoCount > 3 ||
    pairedCount > 3 ||
    standaloneAudioCount > 3
  )
    reject();
  return Object.freeze(rows);
}

function visualRecipeRows(value: unknown): ProductionCanonicalLoweringAsset[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2)
    return reject();
  return value.map((row) => {
    const wire = object(row);
    closed(wire, ["asset_id", "role", "kind"]);
    if (wire.role !== "reference") return reject();
    if (wire.kind !== "image" && wire.kind !== "video") return reject();
    return Object.freeze({
      assetId: requiredText(wire.asset_id),
      role: "reference" as const,
      kind: wire.kind as "image" | "video",
    });
  });
}

function canonicalLowering(
  value: unknown,
  mode: string,
  frameParent: boolean,
): ProductionManagedPreparedContext["canonical_lowering"] {
  if (value === null) return null;
  const wire = object(value);
  const frame = wire.schema === PRODUCTION_FRAME_CANONICAL_LOWERING_SCHEMA;
  const visual = frame && wire.task_mode === "ref2va";
  closed(wire, [
    "schema",
    "base_report_fingerprint",
    "base_report_revision",
    "override_revision",
    "reason",
    ...(frame ? ["task_mode", "binding_roles"] : []),
    ...(visual ? ["binding_assets"] : []),
  ]);
  if (
    (!frame && wire.schema !== PRODUCTION_CANONICAL_LOWERING_SCHEMA) ||
    wire.reason !== "Materialize approved Production segment prompt"
  )
    reject();
  if (visual) {
    // IMPORTANT: the admitted sets live in one place, the App Mode start validator. The wire
    // rows are only renamed to its spelling, so this decoder cannot widen the recipe.
    if (!frameParent || mode !== "ref2va") reject();
    const roles = wire.binding_roles;
    const rows = visualRecipeRows(wire.binding_assets);
    if (!isVisualRecipe(roles, rows)) reject();
    return Object.freeze({
      schema: PRODUCTION_FRAME_CANONICAL_LOWERING_SCHEMA,
      taskMode: "ref2va",
      bindingRoles: Object.freeze([...(roles as "reference"[])]),
      bindingAssets: Object.freeze(rows),
      baseReportFingerprint: requiredText(
        wire.base_report_fingerprint,
        fingerprint,
      ),
      baseReportRevision: integer(wire.base_report_revision, 0, 1_000_000),
      overrideRevision: integer(wire.override_revision, 1, 1_000_000),
      reason: "Materialize approved Production segment prompt",
    });
  }
  if (
    frame &&
    (!frameParent ||
      wire.task_mode !== mode ||
      !["i2va", "l2va", "fl2va"].includes(mode) ||
      JSON.stringify(wire.binding_roles) !==
        JSON.stringify(
          mode === "fl2va"
            ? ["first_frame", "last_frame"]
            : [mode === "i2va" ? "first_frame" : "last_frame"],
        ))
  )
    reject();
  return Object.freeze({
    ...(frame
      ? {
          schema: PRODUCTION_FRAME_CANONICAL_LOWERING_SCHEMA,
          taskMode: mode as "i2va" | "l2va" | "fl2va",
          bindingRoles: Object.freeze([
            ...(wire.binding_roles as ("first_frame" | "last_frame")[]),
          ]),
        }
      : { schema: PRODUCTION_CANONICAL_LOWERING_SCHEMA }),
    baseReportFingerprint: requiredText(
      wire.base_report_fingerprint,
      fingerprint,
    ),
    baseReportRevision: integer(wire.base_report_revision, 0, 1_000_000),
    overrideRevision: integer(wire.override_revision, 1, 1_000_000),
    reason: "Materialize approved Production segment prompt",
  });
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

export function decodeProductionManagedPreparedContext(
  value: unknown,
): ProductionManagedPreparedContext {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return reject();
  }
  // IMPORTANT: match the backend's dedicated UTF-8 byte budget, not JS UTF-16 length;
  // character counting admits oversized CJK payloads and drifts from prepared-child reads.
  if (
    serialized === undefined ||
    new TextEncoder().encode(serialized).byteLength >
      MAX_PREPARED_CONTEXT_RESPONSE_BYTES
  )
    return reject();
  const wire = object(value);
  const isV3 = wire.schema === MANAGED_PREPARED_CONTEXT_V3_SCHEMA;
  // V3 is the V2 members plus the join, so everything V2-shaped below also reads a V3 document.
  const isV2 = wire.schema === MANAGED_PREPARED_CONTEXT_V2_SCHEMA || isV3;
  closed(wire, [
    "schema",
    "parent_sequence_id",
    "parent_revision",
    "authorization_fingerprint",
    "segment_id",
    "eligible_execution_fingerprint",
    "materialization_receipt_fingerprint",
    "context_workspace_handle",
    "context_report_id",
    "context_report_revision",
    "context_report_fingerprint",
    "canonical_prompt",
    "canonical_prompt_fingerprint",
    "task_mode",
    "duration_milliseconds",
    "frame_count",
    "profile",
    "profile_fingerprint",
    "ordered_references",
    "reference_registry_fingerprint",
    "native_binding_fingerprint",
    "canonical_lowering",
    "generation_acceleration",
    ...(Object.hasOwn(wire, "asset_choice_fingerprint")
      ? ["asset_choice_fingerprint"]
      : []),
    ...(isV2
      ? ["sequence_task_mode", "media_bindings", "geometry_donor_asset_id"]
      : []),
    ...(isV3
      ? [
          "join_policy",
          "route",
          "pin_frames",
          "head_trim_frames",
          "generated_frames",
          "expected_frames",
          "pin_guide",
          "capture_handle",
          "consume_handle",
        ]
      : []),
  ]);
  // A version this reader does not know is refused here, never read as an older one.
  if (!isV2 && wire.schema !== MANAGED_PREPARED_CONTEXT_SCHEMA) reject();
  // closed and uncoerced. This echo decides the steps and the model path of the child, so a
  // missing, extra-keyed, out-of-range or textual value stops the child before anything is queued.
  const acceleration = parseManagedGenerationAcceleration(
    wire.generation_acceleration,
  );
  if (acceleration === undefined) return reject();
  // Optional, but never empty or textual when present: a null is not another way to leave it out.
  const assetChoice = Object.hasOwn(wire, "asset_choice_fingerprint")
    ? requiredText(wire.asset_choice_fingerprint, fingerprint)
    : undefined;
  const prompt = wire.canonical_prompt;
  if (
    typeof prompt !== "string" ||
    prompt.length === 0 ||
    prompt.length > 65_536 ||
    prompt.includes("\0")
  )
    reject();
  const promptFingerprint = requiredText(
    wire.canonical_prompt_fingerprint,
    fingerprint,
  );
  try {
    if (canonicalStringFingerprint(prompt) !== promptFingerprint) reject();
  } catch (error) {
    if (error instanceof ManagedSequenceClientError) throw error;
    return reject();
  }
  const mode = requiredText(wire.task_mode);
  if (!modes.has(mode)) reject();
  const profileWire = object(wire.profile);
  closed(profileWire, ["name", "version"]);
  if (
    (profileWire.name !== "h3_base" &&
      profileWire.name !== "h3_full_reference") ||
    profileWire.version !== "1.0"
  )
    reject();
  const profile = Object.freeze({
    name: profileWire.name,
    version: profileWire.version,
  }) as ProductionManagedPreparedContext["profile"];
  const profileFingerprint = requiredText(
    wire.profile_fingerprint,
    fingerprint,
  );
  if (sha256Text(JSON.stringify(profile)) !== profileFingerprint) reject();
  const references = orderedReferences(wire.ordered_references);
  const base = {
    parent_sequence_id: requiredText(wire.parent_sequence_id),
    parent_revision: integer(wire.parent_revision, 0, 1_000_000),
    authorization_fingerprint: requiredText(
      wire.authorization_fingerprint,
      fingerprint,
    ),
    segment_id: requiredText(wire.segment_id),
    eligible_execution_fingerprint: requiredText(
      wire.eligible_execution_fingerprint,
      fingerprint,
    ),
    materialization_receipt_fingerprint: requiredText(
      wire.materialization_receipt_fingerprint,
      fingerprint,
    ),
    context_workspace_handle: requiredText(
      wire.context_workspace_handle,
      contextHandle,
    ),
    context_report_id: requiredText(wire.context_report_id),
    context_report_revision: integer(
      wire.context_report_revision,
      0,
      1_000_000,
    ),
    context_report_fingerprint: requiredText(
      wire.context_report_fingerprint,
      fingerprint,
    ),
    canonical_prompt: prompt,
    canonical_prompt_fingerprint: promptFingerprint,
    task_mode: mode as PreparedTaskMode,
    duration_milliseconds: integer(wire.duration_milliseconds, 4_000, 15_000),
    frame_count: integer(wire.frame_count, 1, 512),
    profile,
    profile_fingerprint: profileFingerprint,
    ordered_references: references,
    reference_registry_fingerprint: requiredText(
      wire.reference_registry_fingerprint,
      fingerprint,
    ),
    native_binding_fingerprint: requiredText(
      wire.native_binding_fingerprint,
      fingerprint,
    ),
    canonical_lowering: canonicalLowering(wire.canonical_lowering, mode, isV2),
    generation_acceleration: acceleration,
    ...(assetChoice === undefined
      ? {}
      : { asset_choice_fingerprint: assetChoice }),
  };
  if (!isV2)
    return Object.freeze({ ...base, schema: MANAGED_PREPARED_CONTEXT_SCHEMA });
  const members = sequenceMembers(base, wire, mode, profile, references, isV3);
  if (!isV3) {
    // Only V3 admits a text-only sequence; V2 reaches here with a frame or visual mode.
    if (members.sequence_task_mode === "t2va") return reject();
    return Object.freeze({
      ...base,
      schema: MANAGED_PREPARED_CONTEXT_V2_SCHEMA,
      ...members,
    });
  }
  return Object.freeze({
    ...base,
    schema: MANAGED_PREPARED_CONTEXT_V3_SCHEMA,
    ...members,
    ...continuationFields(wire, base.frame_count),
  });
}

/**
 * The V2-shaped members of a prepared context, shared by V2 and V3. A text-only sequence (no
 * media at all) exists only in V3: the earlier versions never carried one.
 */
function sequenceMembers(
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
  if (
    (sequenceMode === "i2va") !== (donor !== null) ||
    profile.name !== "h3_base"
  )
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
        (row) => row.asset_id === donor && row.role === "first_frame",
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

/**
 * The join of a V3 context. Every check mirrors the backend's own: a document that disagrees with
 * itself about the pin, the trim or the frame counts is refused before any handle is read.
 */
function continuationFields(
  wire: Record<string, unknown>,
  frameCount: number,
): PreparedContinuationFields {
  const join = wire.join_policy;
  if (join !== "cut" && join !== "continuation_v1") return reject();
  if (wire.route !== "r_g_l") return reject();
  const pinned = join === "continuation_v1";
  const trim = pinned ? PIN_FRAMES : 0;
  const pin = integer(wire.pin_frames, 0, PIN_FRAMES);
  const head = integer(wire.head_trim_frames, 0, PIN_FRAMES);
  const generated = integer(
    wire.generated_frames,
    LATTICE_OFFSET,
    MAX_GENERATED_FRAMES,
  );
  const expected = integer(wire.expected_frames, 1, MAX_GENERATED_FRAMES);
  if (
    pin !== trim ||
    head !== trim ||
    (generated - LATTICE_OFFSET) % LATTICE_STEP !== 0 ||
    expected !== generated - trim ||
    // A segment with no predecessor generates exactly what a cut of it does.
    (!pinned && frameCount !== generated)
  )
    return reject();
  const guide = wire.pin_guide;
  if (guide !== (pinned ? PIN_GUIDE_ROLE : null)) return reject();
  const consume =
    wire.consume_handle === null
      ? null
      : requiredText(wire.consume_handle, continuationHandle);
  if ((consume !== null) !== pinned) return reject();
  return Object.freeze({
    join_policy: join,
    route: "r_g_l" as const,
    pin_frames: pin,
    head_trim_frames: head,
    generated_frames: generated,
    expected_frames: expected,
    pin_guide: guide as PreparedContinuationFields["pin_guide"],
    // The capture handle is always present: the slot may record its tail for a successor.
    capture_handle: requiredText(wire.capture_handle, continuationHandle),
    consume_handle: consume,
  });
}

/** Only the join members of a decoded V3 context, as the start option carries them. */
function continuationOf(
  prepared: PreparedContinuationFields,
): PreparedContinuationFields {
  return Object.freeze({
    join_policy: prepared.join_policy,
    route: prepared.route,
    pin_frames: prepared.pin_frames,
    head_trim_frames: prepared.head_trim_frames,
    generated_frames: prepared.generated_frames,
    expected_frames: prepared.expected_frames,
    pin_guide: prepared.pin_guide,
    capture_handle: prepared.capture_handle,
    consume_handle: prepared.consume_handle,
  });
}

function inputsFromPreparedContext(
  prepared: ProductionManagedPreparedContext,
): AppModeInputs {
  if (prepared.canonical_prompt.trim().length === 0 || prepared.frame_count < 5)
    return reject("unsupported_prepared_context", 422);
  // CRITICAL: a continuation child runs only in a plan mode of the one table and in a local shape
  // that mode allows (`continuationShapeAdmitted`). Dropping this check would let a child of a
  // mode with no measured seam, or of a shape the planner never builds, generate a segment that
  // ignores its predecessor and then be published as a join.
  if (
    prepared.schema === MANAGED_PREPARED_CONTEXT_V3_SCHEMA &&
    !continuationShapeAdmitted(
      prepared.sequence_task_mode,
      prepared.task_mode,
      prepared.join_policy === "continuation_v1",
    )
  )
    return reject("unsupported_prepared_context", 422);
  const base = {
    task_mode: prepared.task_mode,
    user_intent: prepared.canonical_prompt,
    duration_milliseconds: prepared.duration_milliseconds,
    frame_count: prepared.frame_count,
  };
  // A V3 Ref2VA child is its V2 cut twin plus the join; a V3 text-only child has no media.
  if (
    (prepared.schema === MANAGED_PREPARED_CONTEXT_V2_SCHEMA ||
      prepared.schema === MANAGED_PREPARED_CONTEXT_V3_SCHEMA) &&
    prepared.sequence_task_mode === "ref2va"
  )
    return visualInputsFromPreparedContext(prepared, base);
  if (
    prepared.profile.name !== "h3_base" ||
    prepared.canonical_lowering === null ||
    prepared.canonical_lowering.baseReportRevision !== 0 ||
    prepared.canonical_lowering.overrideRevision !== 1
  )
    return reject("unsupported_prepared_context", 422);
  if (prepared.schema === MANAGED_PREPARED_CONTEXT_V2_SCHEMA) {
    const media = privateMediaFromPrepared(prepared);
    const entries = prepared.media_bindings?.entries ?? [];
    const source = (role: string) =>
      entries.find((row) => row.role === role)?.loader_node_id;
    const inputs = Object.freeze({
      ...base,
      ...(prepared.task_mode === "i2va" || prepared.task_mode === "fl2va"
        ? { first_frame_source: source("first_frame") }
        : {}),
      ...(prepared.task_mode === "l2va" || prepared.task_mode === "fl2va"
        ? { last_frame_source: source("last_frame") }
        : {}),
    });
    // CRITICAL: asset IDs are semantic. Only the joined private held context supplies
    // original loader selectors; neither a schema flag nor the previous child canvas does.
    try {
      resolvePreparedSequenceSpliceMedia(inputs, media);
    } catch {
      return reject("unsupported_prepared_context", 422);
    }
    if (!isBoundedPrivateCanonicalPrompt(prepared.canonical_prompt))
      return reject("unsupported_prepared_context", 422);
    return inputs;
  }
  if (
    prepared.task_mode !== "t2va" ||
    prepared.ordered_references.length !== 0 ||
    prepared.canonical_prompt.length > 4_096
  )
    return reject("unsupported_prepared_context", 422);
  return Object.freeze(base);
}

type VisualPreparedContext = Extract<
  ProductionManagedPreparedContext,
  { sequence_task_mode: "ref2va" }
>;

/**
 * The start request of one visual Ref2VA child. The retained V2 set is the whole authorization:
 * the canvas ids written here are the retained loader ids and only select which rows the child
 * binds, never where its sources come from.
 */
function visualInputsFromPreparedContext(
  prepared: VisualPreparedContext,
  base: AppModeInputs,
): AppModeInputs {
  const lowering = prepared.canonical_lowering;
  if (
    lowering === null ||
    lowering.baseReportRevision !== 0 ||
    lowering.overrideRevision !== 1 ||
    !isBoundedPrivateCanonicalPrompt(prepared.canonical_prompt)
  )
    return reject("unsupported_prepared_context", 422);
  const rows = prepared.media_bindings.entries;
  const images = rows.filter((row) => row.kind === "image");
  const videos = rows.filter((row) => row.kind === "video");
  const inputs = Object.freeze({
    ...base,
    ...(images.length
      ? { reference_image_sources: images.map((row) => row.loader_node_id) }
      : {}),
    ...(videos.length
      ? {
          reference_video_sources: videos.map((row) => row.loader_node_id),
          // CRITICAL: a visual child never carries the reference soundtrack. The paired-audio
          // sockets stay absent, and the splice, fence and admission all assume this decision.
          reference_video_soundtrack: "excluded" as const,
        }
      : {}),
  });
  // CRITICAL: the selectors must name exactly the retained rows, in order, with the soundtrack
  // decision the recipe requires. Resolve the splice request once here so a child that the
  // owned graph path would refuse never reaches a canvas write.
  try {
    resolvePreparedSequenceSpliceMedia(
      inputs,
      privateVisualMediaFromPrepared(prepared),
    );
  } catch {
    return reject("unsupported_prepared_context", 422);
  }
  return inputs;
}

function privateMediaFromPrepared(
  prepared: Extract<
    ProductionManagedPreparedContext,
    { sequence_task_mode: "i2va" | "l2va" | "fl2va" }
  >,
): PreparedSequenceMedia {
  return Object.freeze({
    sequenceTaskMode: prepared.sequence_task_mode,
    bindings: prepared.media_bindings,
    geometryDonorAssetId: prepared.geometry_donor_asset_id,
  });
}

type CapturedWorkflowIdentity = Readonly<{
  workflowAuthority: object;
  workflowStore: object;
  openWorkflowCount: number;
  reference: OwnedGraphReference;
  previousOwnedProjectionFingerprint: string;
}>;

function captureWorkflowIdentity(
  app: AppModeApp,
  currentOwnedGraphReference: () => OwnedGraphReference | undefined,
): CapturedWorkflowIdentity {
  try {
    const workflowStore = app.extensionManager?.workflow;
    const workflowAuthority = readActiveWorkflow(app);
    const openWorkflows = workflowStore?.openWorkflows;
    const serialized = serializeGraph(app);
    const reference = currentOwnedGraphReference();
    if (
      workflowStore === undefined ||
      workflowAuthority === undefined ||
      !Array.isArray(openWorkflows) ||
      !openWorkflows.includes(workflowAuthority) ||
      serialized.status !== "ready" ||
      reference === undefined
    )
      return reject("workflow_identity_unavailable", 409);
    return Object.freeze({
      workflowAuthority,
      workflowStore,
      openWorkflowCount: openWorkflows.length,
      reference,
      previousOwnedProjectionFingerprint: observeOwnedGraph(
        serialized.value,
        reference,
      ).fingerprint,
    });
  } catch (error) {
    if (error instanceof ManagedSequenceClientError) throw error;
    return reject("workflow_identity_unavailable", 409);
  }
}

function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function sameOwnedReference(
  left: OwnedGraphReference,
  right: OwnedGraphReference,
): boolean {
  return (
    left.anchorNodeId === right.anchorNodeId &&
    sameStrings(left.nodeIds, right.nodeIds) &&
    sameStrings(left.linkIds, right.linkIds) &&
    sameStrings(left.authoredWidgetNodeIds, right.authoredWidgetNodeIds)
  );
}

function assertWorkflowIdentityUnchanged(
  app: AppModeApp,
  currentOwnedGraphReference: () => OwnedGraphReference | undefined,
  captured: CapturedWorkflowIdentity,
): string {
  try {
    const workflowStore = app.extensionManager?.workflow;
    const currentWorkflow = readActiveWorkflow(app);
    const openWorkflows = workflowStore?.openWorkflows;
    const currentSerialized = serializeGraph(app);
    const currentReference = currentOwnedGraphReference();
    if (
      workflowStore !== captured.workflowStore ||
      currentWorkflow !== captured.workflowAuthority ||
      !Array.isArray(openWorkflows) ||
      openWorkflows.length !== captured.openWorkflowCount ||
      !openWorkflows.includes(currentWorkflow) ||
      currentSerialized.status !== "ready" ||
      currentReference === undefined ||
      !sameOwnedReference(currentReference, captured.reference) ||
      observeOwnedGraph(currentSerialized.value, captured.reference)
        .fingerprint !== captured.previousOwnedProjectionFingerprint
    )
      reject("workflow_identity_changed", 409);
    // The complete graph is surroundings evidence and the App Mode compile
    // baseline. Foreign host changes are legal, so capture its latest identity
    // only after the owned currentness checks have passed.
    return graphFingerprint(currentSerialized.value);
  } catch (error) {
    if (error instanceof ManagedSequenceClientError) throw error;
    reject("workflow_identity_changed", 409);
  }
}

function assertExecution(
  execution: EligibleSegmentExecution,
  context: string,
  index: number,
): void {
  if (
    !identifier.test(execution.parentSequenceId) ||
    !fingerprint.test(execution.parentAuthorizationFingerprint) ||
    !identifier.test(execution.segmentId) ||
    !Number.isSafeInteger(execution.slotRevision) ||
    execution.slotRevision < 0 ||
    !fingerprint.test(execution.materializationReceiptFingerprint) ||
    !fingerprint.test(execution.fingerprint) ||
    !contextHandle.test(context) ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index > 14
  )
    reject("invalid_prepared_context_request", 400);
}

function assertResponseJoin(
  response: ProductionManagedPreparedContext,
  execution: EligibleSegmentExecution,
  context: string,
): void {
  if (
    response.parent_sequence_id !== execution.parentSequenceId ||
    response.parent_revision !== execution.slotRevision ||
    response.authorization_fingerprint !==
      execution.parentAuthorizationFingerprint ||
    response.segment_id !== execution.segmentId ||
    response.eligible_execution_fingerprint !== execution.fingerprint ||
    response.materialization_receipt_fingerprint !==
      execution.materializationReceiptFingerprint ||
    response.context_workspace_handle !== context
  )
    reject("cross_prepared_context_authority", 500);
}

export function createProductionManagedChildResolver({
  app,
  fetchApi,
  currentOwnedGraphReference,
  referenceRoute,
}: ResolverDependencies): ManagedSerialResolveChild {
  if (
    app === null ||
    typeof app !== "object" ||
    typeof fetchApi !== "function" ||
    typeof currentOwnedGraphReference !== "function"
  )
    throw new Error(
      "production managed child resolver dependencies are unavailable",
    );

  let parentBinding:
    | Readonly<{
        parentSequenceId: string;
        authorizationFingerprint: string;
        workflowAuthority: object;
        workflowStore: object;
        fingerprint: string;
      }>
    | undefined;

  return async (
    execution,
    contextWorkspaceHandle,
    index,
  ): Promise<ManagedSerialChildPlan> => {
    assertExecution(execution, contextWorkspaceHandle, index);
    const captured = captureWorkflowIdentity(app, currentOwnedGraphReference);
    const retained =
      parentBinding?.parentSequenceId === execution.parentSequenceId
        ? parentBinding
        : undefined;
    if (
      retained !== undefined &&
      (retained.authorizationFingerprint !==
        execution.parentAuthorizationFingerprint ||
        retained.workflowAuthority !== captured.workflowAuthority ||
        retained.workflowStore !== captured.workflowStore)
    )
      return reject("workflow_identity_changed", 409);
    const payload = {
      parent_sequence_id: execution.parentSequenceId,
      expected_revision: execution.slotRevision,
      authorization_fingerprint: execution.parentAuthorizationFingerprint,
      segment_id: execution.segmentId,
      eligible_execution_fingerprint: execution.fingerprint,
      materialization_receipt_fingerprint:
        execution.materializationReceiptFingerprint,
      context_workspace_handle: contextWorkspaceHandle,
    };
    const request = {
      schema: MANAGED_PREPARED_CONTEXT_ACTION_SCHEMA,
      request_id: `read.prepared.${execution.fingerprint.slice(-40)}`,
      action: "read_prepared_child_context",
      payload,
    };
    const response = await fetchApi(MANAGED_SEQUENCE_ROUTE, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) reject("prepared_context_rejected", response.status);
    if (response.status !== 200) reject("unexpected_status", response.status);
    let responseValue: unknown;
    try {
      responseValue = await response.json();
    } catch {
      return reject("invalid_response", 500);
    }
    const prepared = decodeProductionManagedPreparedContext(responseValue);
    assertResponseJoin(prepared, execution, contextWorkspaceHandle);

    // IMPORTANT: recheck the workflow/tab identity, declared ownership and owned
    // projection after the HTTP await; otherwise a prepared child could overwrite
    // repository-owned canvas state edited during the read.
    const observedGraphFingerprint = assertWorkflowIdentityUnchanged(
      app,
      currentOwnedGraphReference,
      captured,
    );
    const inputs = inputsFromPreparedContext(prepared);
    const seed = segmentSeedOption(prepared, index, referenceRoute);
    const lowering = prepared.canonical_lowering;
    if (lowering === null) return reject("unsupported_prepared_context", 422);

    // IMPORTANT: keep one workflow label for the parent; hashing each child canvas
    // rejects the next legitimate owned write as backend canvas_drift. Actual
    // workflow objects fence replacement; fresh owned projections still fence edits.
    // Reused predecessors do not bind a canvas, so the first dirty index may be nonzero.
    const activeWorkflowFingerprint =
      retained?.fingerprint ?? observedGraphFingerprint;
    parentBinding = Object.freeze({
      parentSequenceId: execution.parentSequenceId,
      authorizationFingerprint: execution.parentAuthorizationFingerprint,
      workflowAuthority: captured.workflowAuthority,
      workflowStore: captured.workflowStore,
      fingerprint: activeWorkflowFingerprint,
    });

    return Object.freeze({
      inputs,
      ...((prepared.schema === MANAGED_PREPARED_CONTEXT_V2_SCHEMA ||
        prepared.schema === MANAGED_PREPARED_CONTEXT_V3_SCHEMA) &&
      prepared.sequence_task_mode !== "t2va"
        ? {
            preparedSequenceMedia:
              prepared.sequence_task_mode === "ref2va"
                ? privateVisualMediaFromPrepared(prepared)
                : privateMediaFromPrepared(prepared),
          }
        : {}),
      canonicalLowering: Object.freeze({
        ...lowering,
        canonicalPrompt: prepared.canonical_prompt,
      }),
      // options never carry a fast-generation request; the runner builds it from this
      // authorized value, which the backend echoed from the parent's authorization.
      options: Object.freeze({
        replaceExisting: true,
        artifactScope: `managed.${execution.fingerprint.slice(-32)}`,
        // The join reaches App Mode with the start options the runner forwards unchanged; this
        // resolver is the one producer of both. Its handles never leave the run (plan F15).
        ...seed,
        ...(prepared.schema === MANAGED_PREPARED_CONTEXT_V3_SCHEMA
          ? { preparedContinuation: continuationOf(prepared) }
          : {}),
      }),
      generationAcceleration: prepared.generation_acceleration,
      ...(prepared.asset_choice_fingerprint === undefined
        ? {}
        : { assetChoiceFingerprint: prepared.asset_choice_fingerprint }),
      workflowAuthority: captured.workflowAuthority,
      activeWorkflowFingerprint,
      previousOwnedProjectionFingerprint:
        captured.previousOwnedProjectionFingerprint,
    });
  };
}
