import {
  canonicalStringFingerprint,
  sha256Text,
} from "../../src/contracts/canonicalFingerprint";
import { PRODUCTION_CANONICAL_LOWERING_SCHEMA } from "../../src/host/appMode";

export const fp = (digit: string) => `sha256:${digit.repeat(64)}`;
export const CAPTURE_HANDLE = `sch_${"a".repeat(22)}`;
export const CONSUME_HANDLE = `sch_${"b".repeat(22)}`;

const PROMPT = "A blue sphere turns slowly.";
const PROFILE = { name: "h3_base", version: "1.0" };

/**
 * One prepared context of the continuation version (v3) as the backend writes it. The identifiers
 * match the resolver test's `execution()`, so the same wire reaches the resolver's join check.
 *
 * `pinned` is a segment joined to its predecessor (5 s: 175 frames generated, 39 pinned, 136
 * kept). Otherwise it is the first segment of a join (6 s: 158 frames, nothing pinned) that only
 * records its tail for its successor.
 */
export function continuationContextWire(
  pinned = true,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const generated = pinned ? 175 : 158;
  const trim = pinned ? 39 : 0;
  return {
    schema: "h3.context.managed_prepared_context.v3",
    parent_sequence_id: "managed.sequence.1",
    parent_revision: 4,
    authorization_fingerprint: fp("1"),
    segment_id: "segment.1",
    eligible_execution_fingerprint: fp("3"),
    materialization_receipt_fingerprint: fp("2"),
    context_workspace_handle: `ws_${"c".repeat(40)}`,
    context_report_id: "report.segment.1",
    context_report_revision: 1,
    context_report_fingerprint: fp("4"),
    canonical_prompt: PROMPT,
    canonical_prompt_fingerprint: canonicalStringFingerprint(PROMPT),
    task_mode: "t2va",
    duration_milliseconds: pinned ? 5_000 : 6_000,
    // The receipt's own count: what a CUT of the shown duration holds (5 s: 124). Only a segment with
    // no predecessor generates exactly that, so only there does it equal the generated count.
    frame_count: pinned ? 124 : generated,
    profile: PROFILE,
    profile_fingerprint: sha256Text(JSON.stringify(PROFILE)),
    ordered_references: [],
    reference_registry_fingerprint: fp("5"),
    native_binding_fingerprint: fp("6"),
    generation_acceleration: {
      image_to_video: { mode: "lightning", steps: 6 },
    },
    canonical_lowering: {
      schema: PRODUCTION_CANONICAL_LOWERING_SCHEMA,
      base_report_fingerprint: fp("7"),
      base_report_revision: 0,
      override_revision: 1,
      reason: "Materialize approved Production segment prompt",
    },
    sequence_task_mode: "t2va",
    media_bindings: null,
    geometry_donor_asset_id: null,
    join_policy: pinned ? "continuation_v1" : "cut",
    route: "r_g_l",
    pin_frames: trim,
    head_trim_frames: trim,
    generated_frames: generated,
    expected_frames: generated - trim,
    pin_guide: pinned ? "continuation_pin" : null,
    capture_handle: CAPTURE_HANDLE,
    consume_handle: pinned ? CONSUME_HANDLE : null,
    ...overrides,
  };
}

/** The same wire as the previous schema version, with the join members removed. */
export function withoutJoin(
  wire: Record<string, unknown>,
  schema: string,
): Record<string, unknown> {
  const joinKeys = new Set([
    "join_policy",
    "route",
    "pin_frames",
    "head_trim_frames",
    "generated_frames",
    "expected_frames",
    "pin_guide",
    "capture_handle",
    "consume_handle",
  ]);
  return {
    ...Object.fromEntries(
      Object.entries(wire).filter(([key]) => !joinKeys.has(key)),
    ),
    schema,
  };
}

export function cutReceipt(
  predecessor: string,
  successor: string,
  boundaryMilliseconds: number,
) {
  return {
    schema: "h3.context.production_cut_boundary_receipt.v1",
    predecessor_segment_id: predecessor,
    successor_segment_id: successor,
    boundary_milliseconds: boundaryMilliseconds,
    join_policy: "cut",
    predecessor_artifact_required: false,
  };
}

export function joinReceipt(
  predecessor: string,
  successor: string,
  boundaryMilliseconds: number,
) {
  return {
    schema: "h3.context.production_continuation_boundary_receipt.v1",
    predecessor_segment_id: predecessor,
    successor_segment_id: successor,
    boundary_milliseconds: boundaryMilliseconds,
    join_policy: "continuation_v1",
    predecessor_artifact_required: true,
    route: "r_g_l",
    trim_receipt_fingerprint: fp("9"),
  };
}

/** An automatic plan of three segments with the two given boundary receipts. */
export function automaticPlanWire(receipts: readonly unknown[]) {
  const ids = ["segment.1", "segment.2", "segment.3"];
  return {
    schema: "h3.context.production_automatic_plan_projection.v1",
    request_id: "plan.1",
    workspace_id: "workspace.1",
    workspace_revision: 1,
    workspace_fingerprint: fp("1"),
    proposal_id: "proposal.1",
    proposal_revision: 1,
    proposal_fingerprint: fp("2"),
    plan_fingerprint: fp("3"),
    segment_ids: ids,
    materialization_receipt_fingerprints: [fp("4"), fp("5"), fp("6")],
    cut_boundary_receipts: receipts,
    manifest_fingerprints: [fp("a"), fp("b"), fp("c")],
    reconstruction_order: ids,
    start_hold_codes: [],
    startable: true,
  };
}

/** A managed-sequence mutation result whose execution is the given wire. */
export function mutationResultWire(execution: Record<string, unknown> | null) {
  return {
    schema: "h3.context.managed_sequence_result.v1",
    parent_sequence_id: "managed.sequence.1",
    authorization_fingerprint: fp("1"),
    read_authority_fingerprint: fp("2"),
    state: "active",
    revision: 3,
    execution,
    execution_fingerprint: execution === null ? null : fp("3"),
    child_authority: null,
    context_workspace_handle: `ws_${"c".repeat(40)}`,
    parent_expires_at_epoch_ms: null,
    replayed: false,
  };
}

export function executionWire(
  joined: boolean,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: joined
      ? "h3.context.eligible_segment_execution.v2"
      : "h3.context.eligible_segment_execution.v1",
    parent_sequence_id: "managed.sequence.1",
    parent_authorization_fingerprint: fp("1"),
    segment_id: "segment.2",
    slot_revision: 4,
    attempt_epoch: 1,
    materialization_receipt_fingerprint: fp("2"),
    predecessor_terminal_fingerprint: joined ? fp("8") : null,
    request_id: "prepare.segment.2",
    job_count: 1,
    ...(joined
      ? {
          join_policy: "continuation_v1",
          route: "r_g_l",
          pin_frames: 39,
          head_trim_frames: 39,
        }
      : {}),
    ...overrides,
  };
}
