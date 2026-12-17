// Pure serial authority encoding and validation; the runner owns all effects.
import { decodeCanvasParameters } from "./canvasParametersWire";
import { sha256Text } from "../contracts/canonicalFingerprint";
import {
  decodeSequenceMediaBindingSet,
  decodeVisualSequenceMediaBindingSet,
  SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
  SequenceMediaBindingError,
} from "./sequenceMediaBindings";
import { AppModeError } from "./appModeContract";
import {
  assetChoiceFingerprint,
  chosenModelFiles,
  type ModelFileChoices,
} from "./modelFileSettings";
import {
  authorizedRequestOf,
  parseManagedGenerationAcceleration,
  type FastGenerationRequest,
  type ManagedGenerationAcceleration,
} from "./templateAcceleration";
import { TASK_MODE_FAMILY } from "./templateGraphTopology";
import type {
  SequenceMediaFailureCode,
  ManagedSequenceMutationResult,
} from "./managedSequenceClient";
import {
  ManagedSerialSequenceRunnerError,
  type ManagedSerialChildPlan,
  type ManagedSerialSequenceStartIntent,
  type ManagedSerialReuseAuthority,
  type ParentAuthority,
} from "./managedSequenceRunnerContract";

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const fingerprint = /^sha256:[0-9a-f]{64}$/;

export function runnerRequestId(
  phase: string,
  ...authority: unknown[]
): string {
  return `m26.${phase}.${sha256Text(
    JSON.stringify({
      schema: "h3.context.managed_serial_runner_request.v1",
      authority,
    }),
  ).slice(7, 47)}`;
}

export function safeFailureFingerprint(
  phase: string,
  disposition: string,
): string {
  return sha256Text(
    JSON.stringify({
      schema: "h3.context.managed_serial_runner_failure.v1",
      phase,
      disposition,
    }),
  );
}

export function mediaFailureCode(
  error: unknown,
): SequenceMediaFailureCode | undefined {
  const code =
    error instanceof SequenceMediaBindingError
      ? error.category
      : error instanceof AppModeError
        ? error.code
        : undefined;
  return code === "sequence_media_changed" ||
    code === "sequence_media_unavailable"
    ? code
    : undefined;
}

/** Refuse an intent that is not exactly one authorized Start; returns the decoded acceleration. */
export function validateStartIntent(
  intent: ManagedSerialSequenceStartIntent,
): ManagedGenerationAcceleration {
  const segments = intent.segmentIds;
  if (
    segments.length < 1 ||
    segments.length > 15 ||
    new Set(segments).size !== segments.length ||
    segments.some((segmentId) => !identifier.test(segmentId)) ||
    !fingerprint.test(intent.qualificationFingerprint)
  )
    throw new ManagedSerialSequenceRunnerError("invalid_start_intent");
  const mode = intent.sequenceTaskMode ?? "t2va";
  if (
    !["t2va", "i2va", "l2va", "fl2va", "ref2va"].includes(mode) ||
    (mode === "t2va" && intent.mediaBindings !== undefined)
  )
    throw new ManagedSerialSequenceRunnerError("invalid_start_intent");
  if (intent.mediaBindings !== undefined) {
    // IMPORTANT: a Ref2VA parent carries the visual V2 set and a frame parent the V1 set.
    // Decoding a set with the other family's decoder would coerce it instead of refusing it.
    if (mode === "ref2va") {
      if (
        (intent.mediaBindings as { schema?: unknown }).schema !==
        SEQUENCE_VISUAL_BINDING_SET_SCHEMA
      )
        throw new ManagedSerialSequenceRunnerError("invalid_start_intent");
      decodeVisualSequenceMediaBindingSet(intent.mediaBindings);
    } else decodeSequenceMediaBindingSet(intent.mediaBindings);
  }
  const authorization = intent.authorization;
  // the closed acceleration. Nothing is coerced, so a malformed value stops here and
  // never reaches the backend or a child.
  const acceleration = parseManagedGenerationAcceleration(
    authorization.generation_acceleration,
  );
  if (
    acceleration === undefined ||
    !/^pw_[A-Za-z0-9_-]{32,96}$/.test(authorization.workspace_handle) ||
    !Number.isSafeInteger(authorization.expected_workspace_revision) ||
    authorization.expected_workspace_revision < 1 ||
    authorization.expected_workspace_revision > 1_000_000 ||
    !fingerprint.test(authorization.expected_workspace_fingerprint) ||
    !fingerprint.test(authorization.expected_plan_fingerprint) ||
    !fingerprint.test(authorization.generation_plan_fingerprint) ||
    !fingerprint.test(authorization.compiler_fingerprint) ||
    !fingerprint.test(authorization.host_capability_fingerprint) ||
    // The digest must be of exactly the files this Start will load, and absent when there are none.
    authorization.asset_choice_fingerprint !==
      assetChoiceFingerprint(intent.modelFiles) ||
    (authorization.canvas_parameters !== undefined &&
      decodeCanvasParameters(authorization.canvas_parameters) === undefined) ||
    authorization.explicit_intent !== "generate_approved_sequence"
  )
    throw new ManagedSerialSequenceRunnerError("invalid_start_intent");
  return acceleration;
}

const RESERVED_CHILD_OPTIONS = [
  "prepareManaged",
  "expectedIdentity",
  "onQueueSubmitted",
  "preparedCanonicalPrompt",
  "preparedSequenceMedia",
  "fastGeneration",
  "modelFiles",
] as const;

/**
 * What a child plan may start with: the first reason it must be refused, or the request it runs on.
 *
 * CRITICAL: every child of one parent runs on the value the parent was authorized with,
 * never on the live setting and never on a value a resolver supplies. The plan's value is the
 * backend's closed echo of the authorization; when the runner still holds the Start intent
 * (`authorized`), the echo must equal it, so a prepared context that drifted from the
 * authorization stops the child before any template is written or any prompt is queued. A reattach
 * holds no intent (`authorized` is null) and trusts the closed echo. Letting a child fall back to
 * the live setting would put the segments of one sequence on different step counts. The reserved
 * options are the ones only the runner may set, so a resolver can never carry a request of its own.
 *
 * `modelFiles` are the files this child would load: the runner's Start snapshot, or after a reattach
 * the stored choice. Their digest must equal the parent's, reattach or not, because one sequence
 * whose segments were made by different models cannot be joined into one video.
 */
export function inspectChildPlan(
  plan: Pick<
    ManagedSerialChildPlan,
    "options" | "inputs" | "generationAcceleration" | "assetChoiceFingerprint"
  >,
  authorized: ManagedGenerationAcceleration | null,
  modelFiles?: ModelFileChoices,
):
  | Readonly<{ refused: string }>
  | Readonly<{
      fastGeneration: FastGenerationRequest;
      modelFiles?: ModelFileChoices;
    }> {
  const options = plan.options as Record<string, unknown> | undefined;
  if (RESERVED_CHILD_OPTIONS.some((key) => options?.[key] !== undefined))
    return { refused: "reserved_callback_override" };
  const echoed = parseManagedGenerationAcceleration(
    plan.generationAcceleration,
  );
  if (
    echoed === undefined ||
    (authorized !== null &&
      JSON.stringify(echoed) !== JSON.stringify(authorized))
  )
    return { refused: "generation_acceleration_drift" };
  // A child runs its own group's entry. A record without that group authorizes nothing for it.
  const group = TASK_MODE_FAMILY[plan.inputs.task_mode];
  const entry = group === undefined ? undefined : echoed[group];
  if (entry === undefined) return { refused: "generation_acceleration_drift" };
  if (assetChoiceFingerprint(modelFiles) !== plan.assetChoiceFingerprint)
    return { refused: "model_choice_drift" };
  const chosen = chosenModelFiles(modelFiles);
  return {
    fastGeneration: authorizedRequestOf(entry),
    ...(chosen === undefined ? {} : { modelFiles: chosen }),
  };
}

/**
 * What this sequence's Start authorized, and the check of each child against it. `hold` is called
 * only after Start's identity check. Until then, which is the state after a reattach, a child is
 * checked against its parent's echo and the stored model files.
 */
export function createChildAuthority(
  readModelFiles: (() => ModelFileChoices | undefined) | undefined,
) {
  // `files` undefined means every file was automatic; `held` null means there is no snapshot.
  let held: Readonly<{
    acceleration: ManagedGenerationAcceleration;
    files: ModelFileChoices | undefined;
  }> | null = null;
  return {
    hold(
      acceleration: ManagedGenerationAcceleration,
      files: ModelFileChoices | undefined,
    ): void {
      held = Object.freeze({ acceleration, files: chosenModelFiles(files) });
    },
    inspect(plan: Parameters<typeof inspectChildPlan>[0]) {
      const inspected = inspectChildPlan(
        plan,
        held?.acceleration ?? null,
        held === null ? readModelFiles?.() : held.files,
      );
      if (!("refused" in inspected)) return inspected;
      const code =
        inspected.refused === "model_choice_drift"
          ? ("model_choice_drift" as const)
          : ("child_authority_mismatch" as const);
      return { refused: inspected.refused, code };
    },
  };
}

export function parentAuthority(
  result: ManagedSequenceMutationResult,
): ParentAuthority {
  return Object.freeze({
    parentSequenceId: result.parentSequenceId,
    authorizationFingerprint: result.authorizationFingerprint,
    readAuthorityFingerprint: result.readAuthorityFingerprint,
    state: result.state,
    revision: result.revision,
    parentExpiresAtEpochMs: result.parentExpiresAtEpochMs,
  });
}

export function parentMutationPayload(
  authority: ParentAuthority,
  values: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    parent_sequence_id: authority.parentSequenceId,
    expected_revision: authority.revision,
    authorization_fingerprint: authority.authorizationFingerprint,
    ...values,
  };
}

export function parentProjectionAuthority(
  projection: Pick<
    ParentAuthority,
    "parentSequenceId" | "authorizationFingerprint" | "state" | "revision"
  >,
  pointer: Readonly<{
    readAuthorityFingerprint: string;
    expiresAtEpochMs: number;
  }>,
): ParentAuthority {
  return Object.freeze({
    parentSequenceId: projection.parentSequenceId,
    authorizationFingerprint: projection.authorizationFingerprint,
    readAuthorityFingerprint: pointer.readAuthorityFingerprint,
    state: projection.state,
    revision: projection.revision,
    parentExpiresAtEpochMs: pointer.expiresAtEpochMs,
  });
}

export function serialProjectionProgress(
  projection: Readonly<{
    slots: readonly Readonly<{
      segmentId: string;
      state: string;
      terminalFingerprint: string | null;
    }>[];
  }>,
) {
  const segmentIds = Object.freeze(
    projection.slots.map((slot) => slot.segmentId),
  );
  let nextIndex = projection.slots.findIndex(
    (slot) => slot.state !== "succeeded" && slot.state !== "reused",
  );
  if (nextIndex < 0) nextIndex = projection.slots.length;
  const lastSuccessfulTerminalFingerprint =
    nextIndex === 0
      ? null
      : (projection.slots[nextIndex - 1]?.terminalFingerprint ?? null);
  return Object.freeze({
    segmentIds,
    nextIndex,
    lastSuccessfulTerminalFingerprint,
  });
}

/** Whether a prepared child is not the one the runner asked for. */
export function preparedExecutionDrifted(
  prepared: ManagedSequenceMutationResult,
  current: ParentAuthority,
  segmentId: string,
  predecessorTerminalFingerprint: string | null,
): boolean {
  const execution = prepared.execution;
  return (
    execution === null ||
    execution.segmentId !== segmentId ||
    execution.parentSequenceId !== current.parentSequenceId ||
    execution.parentAuthorizationFingerprint !==
      current.authorizationFingerprint ||
    execution.slotRevision !== prepared.revision ||
    execution.predecessorTerminalFingerprint !== predecessorTerminalFingerprint
  );
}

export function childPlanInvalid(plan: ManagedSerialChildPlan): boolean {
  return (
    typeof plan.workflowAuthority !== "object" ||
    plan.workflowAuthority === null ||
    !fingerprint.test(plan.activeWorkflowFingerprint) ||
    !fingerprint.test(plan.previousOwnedProjectionFingerprint)
  );
}

export function validateReuseAuthority(
  reuse: ManagedSerialReuseAuthority,
): void {
  if (
    !fingerprint.test(reuse.artifactReceiptFingerprint) ||
    !Number.isSafeInteger(reuse.byteLength) ||
    reuse.byteLength < 1 ||
    reuse.byteLength > 134_217_728 ||
    !fingerprint.test(reuse.terminalFingerprint)
  )
    throw new ManagedSerialSequenceRunnerError("child_authority_mismatch");
}
