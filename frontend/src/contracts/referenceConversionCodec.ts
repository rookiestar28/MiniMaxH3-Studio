// The reference-video conversion job's wire: a closed status body and two closed request bodies.
// The backend names the same values (its protocol module); a status that breaks one of its
// invariants is refused here rather than shown, so a half-formed body can never read as progress.

export const REFERENCE_CONVERSION_ROUTE =
  "/h3-context/v1/authoring/reference-conversion" as const;
export const REFERENCE_CONVERSION_REQUEST_SCHEMA =
  "h3.authoring.reference_conversion_request.v1" as const;
export const REFERENCE_CONVERSION_CANCEL_SCHEMA =
  "h3.authoring.reference_conversion_cancel.v1" as const;
export const REFERENCE_CONVERSION_STATUS_SCHEMA =
  "h3.authoring.reference_conversion_status.v1" as const;
export const REFERENCE_CONVERSION_ERROR_SCHEMA =
  "h3.authoring.reference_conversion_error.v1" as const;

export const REFERENCE_CONVERSION_STATES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type ReferenceConversionState =
  (typeof REFERENCE_CONVERSION_STATES)[number];

/** The closed failure codes a failed job may carry; each has a sentence in the refusal groups. */
export const REFERENCE_CONVERSION_FAILURE_CODES = [
  "adapter_unavailable",
  "reference_codec_unsupported",
  "reference_colour_unsupported",
  "reference_container_unsupported",
  "reference_conversion_failed",
  "reference_copy_too_large",
  "reference_too_long",
  "source_stale",
  "source_timeout",
] as const;
export type ReferenceConversionFailureCode =
  (typeof REFERENCE_CONVERSION_FAILURE_CODES)[number];

/**
 * The initialization refusals a conversion job can answer: the request for a conversion, and the
 * refusals of one file, which the job lists as unusable so that the editor opens with the rest.
 */
export const REFERENCE_CONVERSION_TRIGGER_REFUSALS: ReadonlySet<string> =
  new Set([
    "reference_conversion_required",
    "reference_codec_unsupported",
    "reference_colour_unsupported",
    "reference_container_unsupported",
    "reference_conversion_failed",
    "reference_copy_too_large",
    "reference_too_long",
    "video_facts_unavailable",
    "video_facts_unsupported",
  ]);

export const REFERENCE_CONVERSION_ERROR_CODES = [
  "expired",
  "forbidden",
  "internal_error",
  "invalid_request",
  "resource_limit",
  "runtime_unavailable",
  "unavailable",
] as const;
export type ReferenceConversionErrorCode =
  (typeof REFERENCE_CONVERSION_ERROR_CODES)[number];

const WORKSPACE = /^authoring-[0-9a-f]{32}$/;
const JOB = /^arc_[A-Za-z0-9_-]{22}$/;

export type ReferenceConversionStatus = Readonly<{
  jobHandle: string;
  workspaceHandle: string;
  state: ReferenceConversionState;
  progressBp: number;
  sourcesDone: number;
  sourcesTotal: number;
  code: ReferenceConversionFailureCode | null;
}>;

function invalid(): never {
  throw new Error("reference_conversion_contract");
}

function record(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    invalid();
  const wire = value as Record<string, unknown>;
  const names = Object.keys(wire);
  if (names.length !== keys.length || keys.some((key) => !(key in wire)))
    invalid();
  return wire;
}

function integer(value: unknown, maximum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maximum
  )
    invalid();
  return value;
}

export function requireReferenceConversionWorkspace(value: unknown): string {
  if (typeof value !== "string" || !WORKSPACE.test(value)) invalid();
  return value;
}

export function requireReferenceConversionJob(value: unknown): string {
  if (typeof value !== "string" || !JOB.test(value)) invalid();
  return value;
}

export function decodeReferenceConversionStatus(
  value: unknown,
): ReferenceConversionStatus {
  const wire = record(value, [
    "schema",
    "job_handle",
    "workspace_handle",
    "state",
    "progress_bp",
    "sources_done",
    "sources_total",
    "code",
  ]);
  if (wire.schema !== REFERENCE_CONVERSION_STATUS_SCHEMA) invalid();
  const state = wire.state;
  if (
    typeof state !== "string" ||
    !(REFERENCE_CONVERSION_STATES as readonly string[]).includes(state)
  )
    invalid();
  const progressBp = integer(wire.progress_bp, 10_000);
  const sourcesDone = integer(wire.sources_done, 16);
  const sourcesTotal = integer(wire.sources_total, 16);
  const code = wire.code;
  if (
    code !== null &&
    (typeof code !== "string" ||
      !(REFERENCE_CONVERSION_FAILURE_CODES as readonly string[]).includes(code))
  )
    invalid();
  if (
    sourcesDone > sourcesTotal ||
    (progressBp === 10_000) !== (state === "succeeded") ||
    (state === "succeeded" && sourcesDone !== sourcesTotal) ||
    (state === "failed") !== (code !== null)
  )
    invalid();
  return Object.freeze({
    jobHandle: requireReferenceConversionJob(wire.job_handle),
    workspaceHandle: requireReferenceConversionWorkspace(wire.workspace_handle),
    state: state as ReferenceConversionState,
    progressBp,
    sourcesDone,
    sourcesTotal,
    code: code as ReferenceConversionFailureCode | null,
  });
}

export function decodeReferenceConversionError(
  value: unknown,
): ReferenceConversionErrorCode {
  const wire = record(value, ["schema", "code"]);
  if (wire.schema !== REFERENCE_CONVERSION_ERROR_SCHEMA) invalid();
  const code = wire.code;
  if (
    typeof code !== "string" ||
    !(REFERENCE_CONVERSION_ERROR_CODES as readonly string[]).includes(code)
  )
    invalid();
  return code as ReferenceConversionErrorCode;
}

export function encodeReferenceConversionRequest(workspace: string): string {
  return JSON.stringify({
    schema: REFERENCE_CONVERSION_REQUEST_SCHEMA,
    workspace_handle: requireReferenceConversionWorkspace(workspace),
  });
}

export function encodeReferenceConversionCancel(workspace: string): string {
  return JSON.stringify({
    schema: REFERENCE_CONVERSION_CANCEL_SCHEMA,
    workspace_handle: requireReferenceConversionWorkspace(workspace),
  });
}
