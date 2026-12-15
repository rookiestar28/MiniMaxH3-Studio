/** Synthetic wires for the visual Ref2VA sequence contract: public slots only, no host content. */
import {
  canonicalStringFingerprint,
  sha256Text,
} from "../../src/contracts/canonicalFingerprint";

export type VisualKind = "image" | "video";
/** The three sets the sequence capacity admits, in the order the Registry emits them. */
export const VISUAL_SETS: readonly (readonly VisualKind[])[] = [
  ["image"],
  ["video"],
  ["image", "video"],
];

export const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
export const PROMPT = "A blue sphere turns slowly.";
export const CONTEXT_HANDLE = `ws_${"c".repeat(40)}`;
export const VISUAL_BINDING_SET_SCHEMA =
  "h3.context.sequence_media_binding_set.v2";
export const LOWERING_V2_SCHEMA = "h3.context.production_canonical_lowering.v2";

const slot = (kind: VisualKind) => `${kind}_1`;

export function visualEntry(kind: VisualKind) {
  const registry = {
    node_id: "registry",
    input_name: kind === "image" ? "images.image0" : "videos.video0",
    source_node_id: `${kind}Loader`,
    source_slot: 0,
  };
  if (kind === "image")
    return {
      asset_id: slot(kind),
      role: "reference",
      kind,
      loader_class: "LoadImage",
      loader_node_id: "imageLoader",
      locator: "synthetic/private-image.png",
      source_identity: {
        schema: "h3.context.input_geometry.receipt.v2",
        receipt_handle: "ig_" + "i".repeat(40),
        source_fingerprint: fp("a"),
      },
      registry_endpoint: registry,
      transform: null,
    };
  return {
    asset_id: slot(kind),
    role: "reference",
    kind,
    loader_class: "LoadVideo",
    loader_node_id: "videoLoader",
    locator: "synthetic/private-video.native",
    source_identity: {
      schema: "h3.context.input_geometry.receipt.v3",
      kind: "video",
      receipt_handle: "ig_" + "v".repeat(40),
      source_fingerprint: fp("b"),
    },
    video_components: {
      node_id: "videoComponents",
      class_type: "GetVideoComponents",
      source_node_id: "videoLoader",
      source_slot: 0,
    },
    registry_endpoint: registry,
    transform: null,
  };
}

export function visualReference(
  kind: VisualKind,
  order: number,
  role = "reference",
) {
  return {
    asset_id: slot(kind),
    kind,
    role,
    connection_order: order,
    metadata: null,
    paired_video_id: null,
  };
}

export function visualLowering(
  kinds: readonly VisualKind[],
  overrides: Record<string, unknown> = {},
) {
  return {
    schema: LOWERING_V2_SCHEMA,
    base_report_fingerprint: fp("7"),
    base_report_revision: 0,
    override_revision: 1,
    reason: "Materialize approved Production segment prompt",
    task_mode: "ref2va",
    binding_roles: kinds.map(() => "reference"),
    binding_assets: kinds.map((kind) => ({
      asset_id: slot(kind),
      role: "reference",
      kind,
    })),
    ...overrides,
  };
}

/** One visual child's prepared context V2 as the backend publishes it. */
export function visualPreparedContextWire(
  kinds: readonly VisualKind[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const profile = { name: "h3_full_reference", version: "1.0" };
  return {
    schema: "h3.context.managed_prepared_context.v2",
    parent_sequence_id: "managed.sequence.1",
    parent_revision: 4,
    authorization_fingerprint: fp("1"),
    segment_id: "segment.1",
    eligible_execution_fingerprint: fp("3"),
    materialization_receipt_fingerprint: fp("2"),
    context_workspace_handle: CONTEXT_HANDLE,
    context_report_id: "report.segment.1",
    context_report_revision: 1,
    context_report_fingerprint: fp("4"),
    canonical_prompt: PROMPT,
    canonical_prompt_fingerprint: canonicalStringFingerprint(PROMPT),
    task_mode: "ref2va",
    duration_milliseconds: 8_000,
    frame_count: 192,
    profile,
    profile_fingerprint: sha256Text(JSON.stringify(profile)),
    ordered_references: kinds.map((kind, index) =>
      visualReference(kind, index + 1),
    ),
    reference_registry_fingerprint: fp("5"),
    native_binding_fingerprint: fp("6"),
    generation_acceleration: {
      reference_to_video: { mode: "lightning", steps: 6 },
    },
    canonical_lowering: visualLowering(kinds),
    sequence_task_mode: "ref2va",
    media_bindings: {
      schema: VISUAL_BINDING_SET_SCHEMA,
      entries: kinds.map(visualEntry),
    },
    geometry_donor_asset_id: null,
    ...overrides,
  };
}

/** A managed sequence mutation result V2, before any child exists. */
export function sequenceResultWire(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: "h3.context.managed_sequence_result.v2",
    parent_sequence_id: "managed.sequence.1",
    authorization_fingerprint: fp("1"),
    read_authority_fingerprint: fp("8"),
    state: "authorized",
    revision: 1,
    execution: null,
    execution_fingerprint: null,
    child_authority: null,
    context_workspace_handle: null,
    parent_expires_at_epoch_ms: null,
    replayed: false,
    sequence_task_mode: "ref2va",
    failure_code: null,
    ...overrides,
  };
}
