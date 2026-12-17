import type { AppModeInputs } from "./appMode";
import type { ProductionCanonicalLoweringRecipe } from "./appModeContract";
import type {
  SequenceMediaBindingSet,
  VisualSequenceMediaBindingSet,
} from "./sequenceMediaBindings";
import type { ManagedGenerationAcceleration } from "./templateAcceleration";

export const MANAGED_PREPARED_CONTEXT_SCHEMA =
  "h3.context.managed_prepared_context.v1" as const;
export const MANAGED_PREPARED_CONTEXT_V2_SCHEMA =
  "h3.context.managed_prepared_context.v2" as const;
// A slot that takes part in a continuous join (route R-G/L). A cut slot never receives it, so a
// cut-v1 child keeps reading v1 and v2 exactly as before.
export const MANAGED_PREPARED_CONTEXT_V3_SCHEMA =
  "h3.context.managed_prepared_context.v3" as const;

export const PIN_GUIDE_ROLE = "continuation_pin";

export type PreparedTaskMode = AppModeInputs["task_mode"];
export type PreparedReferenceKind = "image" | "video" | "audio";
export type PreparedReferenceRole =
  | "primary"
  | "first_frame"
  | "last_frame"
  | "reference"
  | "subject_reference"
  | "style_reference"
  | "motion_reference"
  | "camera_reference"
  | "editing_source"
  | "continuation_source"
  | "audio_source";

export type ProductionPreparedReference = Readonly<{
  asset_id: string;
  kind: PreparedReferenceKind;
  role: PreparedReferenceRole;
  connection_order: number;
  metadata: Readonly<{
    duration_seconds: string | null;
    width: number | null;
    height: number | null;
    frame_count: number | null;
    sample_rate: number | null;
    channels: number | null;
  }> | null;
  paired_video_id: string | null;
}>;

export type PreparedContextFields = Readonly<{
  parent_sequence_id: string;
  parent_revision: number;
  authorization_fingerprint: string;
  segment_id: string;
  eligible_execution_fingerprint: string;
  materialization_receipt_fingerprint: string;
  context_workspace_handle: string;
  context_report_id: string;
  context_report_revision: number;
  context_report_fingerprint: string;
  canonical_prompt: string;
  canonical_prompt_fingerprint: string;
  task_mode: PreparedTaskMode;
  duration_milliseconds: number;
  frame_count: number;
  profile: Readonly<{ name: "h3_base" | "h3_full_reference"; version: "1.0" }>;
  profile_fingerprint: string;
  ordered_references: readonly ProductionPreparedReference[];
  reference_registry_fingerprint: string;
  native_binding_fingerprint: string;
  canonical_lowering: ProductionCanonicalLoweringRecipe | null;
  // the value the parent was authorized with, echoed by the backend for every child.
  generation_acceleration: ManagedGenerationAcceleration;
  // The digest of the parent's chosen model files; absent for an automatic parent.
  asset_choice_fingerprint?: string;
  // What the user had set on the canvas when the parent was authorized; absent when nothing was.
  canvas_parameters?: import("./canvasParameters").CanvasParameters;
}>;

export type ProductionManagedPreparedContext = PreparedContextFields &
  (
    | Readonly<{ schema: typeof MANAGED_PREPARED_CONTEXT_SCHEMA }>
    | Readonly<{
        schema: typeof MANAGED_PREPARED_CONTEXT_V2_SCHEMA;
        sequence_task_mode: "i2va" | "l2va" | "fl2va";
        media_bindings: SequenceMediaBindingSet | null;
        geometry_donor_asset_id: string | null;
      }>
    // One visual Ref2VA child: its complete ordered public set, the retained V2 binding set
    // that names the same rows, and never a geometry donor (Ref2VA owns no canvas geometry).
    | Readonly<{
        schema: typeof MANAGED_PREPARED_CONTEXT_V2_SCHEMA;
        sequence_task_mode: "ref2va";
        media_bindings: VisualSequenceMediaBindingSet;
        geometry_donor_asset_id: null;
      }>
    // A slot of a continuous join. It carries the V2 members (a text-only slot adds no media at
    // all) and the join: the policy, the pin and trim, the frames generated and kept, the name of
    // the pin guide and the two opaque handles. The handles are capabilities: never log, store or
    // echo them; the resolver does not run a V3 child until the splice that uses them exists.
    | (Readonly<{ schema: typeof MANAGED_PREPARED_CONTEXT_V3_SCHEMA }> &
        SequenceMembers &
        PreparedContinuationFields)
  );

// The members a V2-shaped context adds to V1, as one closed union. A frame child carries its
// retained set (or none, for text-only) and may name a geometry donor; a visual Ref2VA child
// carries its visual set and never a donor, because Ref2VA owns no canvas geometry.
export type SequenceMembers =
  | Readonly<{
      sequence_task_mode: "i2va" | "l2va" | "fl2va";
      media_bindings: SequenceMediaBindingSet | null;
      geometry_donor_asset_id: string | null;
    }>
  // Text-only is its own single-literal variant so that V2, which never carries it, can refuse it
  // by a plain discriminant test. Its members keep the frame shape: the backend does not forbid a
  // retained set here, and the checks below hold the same rows the backend holds.
  | Readonly<{
      sequence_task_mode: "t2va";
      media_bindings: SequenceMediaBindingSet | null;
      geometry_donor_asset_id: string | null;
    }>
  | Readonly<{
      sequence_task_mode: "ref2va";
      media_bindings: VisualSequenceMediaBindingSet;
      geometry_donor_asset_id: null;
    }>;

export type PreparedContinuationFields = Readonly<{
  join_policy: "cut" | "continuation_v1";
  route: "r_g_l";
  pin_frames: number;
  head_trim_frames: number;
  generated_frames: number;
  expected_frames: number;
  pin_guide: typeof PIN_GUIDE_ROLE | null;
  capture_handle: string;
  consume_handle: string | null;
}>;
