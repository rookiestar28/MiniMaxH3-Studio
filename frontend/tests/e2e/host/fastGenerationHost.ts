import {
  LIGHTNING_MAX_STEPS,
  type VisualAccelerationFields,
} from "./visualReferenceSequence";

/**
 * The supplied-host row of a single clip with fast generation on (, gate A7 row H1).
 *
 * The row drives the real Sidebar to a real `t2va` Execute at the setting's default and reads what the
 * host was actually asked to run: the compiled prompt of the queue request. Nothing here reads the host
 * process, a model file name or a path; every value that crosses into the evidence is a closed enum, a
 * boolean or an integer.
 */
export const FAST_GENERATION_ROW = "fg-t2va-single";
export const FAST_GENERATION_SCHEMA =
  "h3.context.fast_generation_host_observation.v1";
/** The setting's default; the row never changes the setting, so the product must run this many steps. */
export const FAST_GENERATION_STEPS = 8;
export const FAST_GENERATION_PHASES = ["prepare", "generate"] as const;
export type FastGenerationPhase = (typeof FAST_GENERATION_PHASES)[number];

/** What the Sidebar's status line says before the click: the closed `data-h3-fast-generation` value. */
export type FastGenerationLineMode = "on" | "off" | "unavailable" | "absent";

const SAMPLER_CLASSES: ReadonlySet<string> = new Set([
  "BasicScheduler",
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "SamplerCustomAdvanced",
]);

/**
 * True when a queue request carries a sampling graph. A prompt of another kind (a model-free closure, a
 * product shell) has nothing to cap and passes the guard untouched.
 */
export function isGenerationPrompt(promptValue: unknown): boolean {
  if (
    promptValue === null ||
    typeof promptValue !== "object" ||
    Array.isArray(promptValue)
  )
    return false;
  return Object.values(promptValue as Record<string, unknown>).some((node) => {
    const classType =
      node !== null && typeof node === "object"
        ? (node as { class_type?: unknown }).class_type
        : undefined;
    return typeof classType === "string" && SAMPLER_CLASSES.has(classType);
  });
}

/**
 * The ceiling as a queue guard: a generation prompt is let through only when exactly one
 * scheduler resolves to a whole number of steps from 1 to the ceiling.
 *
 * CRITICAL: this decides on the steps alone, on purpose. The guard exists so that a prompt the reader
 * cannot understand, or one that would run the template's own 20 steps, never reaches the host. It must
 * not also demand the LoRA: a reader that cannot follow a switch would then abort a run the owner allows,
 * and the acceptance of the LoRA belongs to the evidence read after the run, where it can be explained.
 */
export function stepsWithinOwnerCap(fields: VisualAccelerationFields): boolean {
  return (
    fields.schedulers === 1 &&
    fields.steps !== null &&
    Number.isSafeInteger(fields.steps) &&
    fields.steps >= 1 &&
    fields.steps <= LIGHTNING_MAX_STEPS
  );
}

export type FastGenerationCategory =
  | "prepared_only"
  | "generated"
  | "capture_gap"
  | "host_precondition"
  | "acceleration_refused"
  | "execution_failed"
  | "not_projected"
  | "failed";
export type FastGenerationDisposition =
  "PASS" | "FAIL" | "INCONCLUSIVE" | "CAPTURE_GAP";
export type FastGenerationOutcome = Readonly<{
  category: FastGenerationCategory;
  disposition: FastGenerationDisposition;
}>;

export type FastGenerationInput = Readonly<{
  phase: FastGenerationPhase;
  /** The status line read before the click. */
  line: FastGenerationLineMode;
  /** A page request or response could not be read, so some part of the evidence is missing. */
  captureGap: boolean;
  /** The guard turned a generation prompt away. */
  accelerationRefused: boolean;
  /** Generation prompts the host accepted. */
  generationPrompts: number;
  /** The one accepted prompt shows the official LoRA on the guider path at exactly the default steps. */
  accelerationHolds: boolean;
  /** `execution_error` events of this run. */
  executionErrors: number;
  /** Output files the host reported for this run. */
  artifacts: number;
  /** The Sidebar shell's own state after the run. */
  shellStatus: string | null;
  /** The host queue read 0 running and 0 pending afterwards. */
  queueIdle: boolean;
  /** An assertion or step of the row failed before it reached its end. */
  primaryFailed: boolean;
}>;

/**
 * One closed outcome for the row. A host that cannot accelerate (the line reads `unavailable`) is
 * INCONCLUSIVE: the product fell back as designed, so neither the product nor the packet failed, and the
 * row proves nothing about the acceleration.
 */
export function classifyFastGenerationOutcome(
  input: FastGenerationInput,
): FastGenerationOutcome {
  const outcome = (
    category: FastGenerationCategory,
    disposition: FastGenerationDisposition,
  ): FastGenerationOutcome => ({ category, disposition });
  if (input.captureGap) return outcome("capture_gap", "CAPTURE_GAP");
  if (input.line === "unavailable")
    return outcome("host_precondition", "INCONCLUSIVE");
  if (input.line !== "on") return outcome("failed", "FAIL");
  if (input.phase === "prepare")
    return input.primaryFailed
      ? outcome("failed", "FAIL")
      : outcome("prepared_only", "PASS");
  if (input.accelerationRefused) return outcome("acceleration_refused", "FAIL");
  if (input.primaryFailed || input.executionErrors > 0 || !input.queueIdle)
    return outcome("execution_failed", "FAIL");
  if (input.generationPrompts !== 1 || !input.accelerationHolds)
    return outcome("acceleration_refused", "FAIL");
  if (input.artifacts < 1 || input.shellStatus !== "projected")
    return outcome("not_projected", "FAIL");
  return outcome("generated", "PASS");
}
