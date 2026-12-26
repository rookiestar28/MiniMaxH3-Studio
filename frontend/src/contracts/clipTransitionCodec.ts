// The wire of a generated clip transition: four requests, their answers and the refusals. Both ends
// are held to `tests/fixtures/clip_transition_wire_v1.json`.
export const CLIP_TRANSITION_ROUTE = "/h3-context/v1/authoring/clip-transition";
const REQUEST_SCHEMA = "h3.context.clip_transition.request.v1";
const ANSWER_SCHEMA = "h3.context.clip_transition.answer.v1";

export type ClipTransitionWireMovement = "whip_pan" | "keep_going";

export type ClipTransitionRequest =
  | Readonly<{ action: "check"; leftClipId: string; rightClipId: string }>
  | Readonly<{
      action: "begin";
      leftClipId: string;
      rightClipId: string;
      movement: ClipTransitionWireMovement;
      // Both `null` for `keep_going`.
      firstDescription: string | null;
      secondDescription: string | null;
      fastGeneration: boolean;
      steps: number;
    }>
  | Readonly<{
      action: "complete";
      operationId: string;
      attempt: 1 | 2;
      // `null` when the try ended without a video, whatever the reason.
      output: Readonly<{ filename: string; subfolder: string }> | null;
    }>
  | Readonly<{ action: "cancel"; operationId: string }>;

export function clipTransitionRequestBody(
  editorHandle: string,
  request: ClipTransitionRequest,
): string {
  const head = {
    schema: REQUEST_SCHEMA,
    action: request.action,
    authoring_workspace_handle: editorHandle,
  };
  switch (request.action) {
    case "check":
      return JSON.stringify({
        ...head,
        left_clip_id: request.leftClipId,
        right_clip_id: request.rightClipId,
      });
    case "begin":
      return JSON.stringify({
        ...head,
        left_clip_id: request.leftClipId,
        right_clip_id: request.rightClipId,
        movement: request.movement,
        first_description: request.firstDescription,
        second_description: request.secondDescription,
        fast_generation: request.fastGeneration,
        steps: request.steps,
      });
    case "complete":
      return JSON.stringify({
        ...head,
        operation_id: request.operationId,
        try: request.attempt,
        output: request.output,
      });
    case "cancel":
      return JSON.stringify({ ...head, operation_id: request.operationId });
  }
}

/** One try to queue, as `begin` answers it and `complete` answers a second one. */
export type ClipTransitionRun = Readonly<{
  operationId: string;
  attempt: 1 | 2;
  outputPrefix: string;
  text: string;
  noiseSeed: number;
  width: number;
  height: number;
  frames: number;
  frameRate: number;
  samplerName: string;
  scheduler: string;
  denoise: number;
  fastGeneration: boolean;
  steps: number;
  left: Readonly<{ handle: string; hasSound: boolean }>;
  right: Readonly<{ handle: string; hasSound: boolean }>;
  captureHandle: string;
}>;

export type ClipTransitionRetained = "kept" | "off" | "full" | "unavailable";
export type ClipTransitionOther = "none" | "running" | "waiting";

export type ClipTransitionWireAnswer =
  | Readonly<{
      outcome: "eligible";
      width: number;
      height: number;
      smaller: boolean;
      removesTransition: boolean;
      removesFadeOut: boolean;
      removesFadeIn: boolean;
      lockedTracksAfter: readonly string[];
      other: ClipTransitionOther;
    }>
  | Readonly<{ outcome: "run"; run: ClipTransitionRun }>
  | Readonly<{
      outcome: "placed";
      operationId: string;
      connects: boolean;
      assetId: string;
      clipId: string;
      retained: ClipTransitionRetained;
    }>
  | Readonly<{
      outcome: "not_placed";
      operationId: string;
      connects: boolean;
      assetId: string;
      reason: "cut_changed" | "timeline_full" | "placement_unavailable";
      retained: ClipTransitionRetained;
    }>
  | Readonly<{ outcome: "ended" | "cancelled"; operationId: string }>
  | Readonly<{ outcome: "refused"; code: string }>;

const operationPattern = /^transition-[0-9a-f]{32}$/;
const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
// The form Tail and Finish accept: `sch_` and 22 URL-safe characters.
const handlePattern = /^sch_[A-Za-z0-9_-]{22}$/;
const codePattern = /^[a-z][a-z0-9_]{2,63}$/;

function require(condition: unknown): asserts condition {
  if (!condition) throw new Error("clip_transition_answer_invalid");
}

function closed(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  require(typeof value === "object" && value !== null && !Array.isArray(value));
  const record = value as Record<string, unknown>;
  const found = Object.keys(record);
  require(found.length === keys.length);
  require(keys.every((key) => Object.hasOwn(record, key)));
  return record;
}

function named(value: unknown, pattern: RegExp): string {
  require(typeof value === "string" && pattern.test(value));
  return value as string;
}

function flag(value: unknown): boolean {
  require(typeof value === "boolean");
  return value as boolean;
}

function count(value: unknown, lowest: number, highest: number): number {
  require(typeof value === "number" && Number.isInteger(value));
  require((value as number) >= lowest && (value as number) <= highest);
  return value as number;
}

function text(value: unknown, highest: number): string {
  require(typeof value === "string" && value.length > 0);
  require((value as string).length <= highest);
  return value as string;
}

function among<const T extends string>(
  value: unknown,
  choices: readonly T[],
): T {
  require(choices.includes(value as T));
  return value as T;
}

const attemptOf = (value: unknown): 1 | 2 => count(value, 1, 2) as 1 | 2;

function windowOf(value: unknown) {
  const window = closed(value, ["handle", "has_sound"]);
  return Object.freeze({
    handle: named(window.handle, handlePattern),
    hasSound: flag(window.has_sound),
  });
}

function runOf(value: unknown): ClipTransitionRun {
  const run = closed(value, [
    "operation_id",
    "try",
    "output_prefix",
    "text",
    "noise_seed",
    "width",
    "height",
    "frames",
    "frame_rate",
    "sampler_name",
    "scheduler",
    "denoise",
    "fast_generation",
    "steps",
    "left",
    "right",
    "capture_handle",
  ]);
  require(typeof run.denoise === "number" && run.denoise > 0);
  require((run.denoise as number) <= 1);
  return Object.freeze({
    operationId: named(run.operation_id, operationPattern),
    attempt: attemptOf(run.try),
    outputPrefix: text(run.output_prefix, 255),
    text: text(run.text, 4_096),
    noiseSeed: count(run.noise_seed, 0, Number.MAX_SAFE_INTEGER),
    width: count(run.width, 16, 8_192),
    height: count(run.height, 16, 8_192),
    frames: count(run.frames, 1, 4_096),
    frameRate: count(run.frame_rate, 1, 240),
    samplerName: named(run.sampler_name, identifierPattern),
    scheduler: named(run.scheduler, identifierPattern),
    denoise: run.denoise as number,
    fastGeneration: flag(run.fast_generation),
    steps: count(run.steps, 1, 100),
    left: windowOf(run.left),
    right: windowOf(run.right),
    captureHandle: named(run.capture_handle, handlePattern),
  });
}

const retainedChoices = ["kept", "off", "full", "unavailable"] as const;

export function decodeClipTransitionAnswer(
  value: unknown,
): ClipTransitionWireAnswer {
  require(typeof value === "object" && value !== null && !Array.isArray(value));
  const outcome = (value as Record<string, unknown>).outcome;
  const members = (keys: readonly string[]) => {
    const record = closed(value, ["schema", "outcome", ...keys]);
    require(record.schema === ANSWER_SCHEMA);
    return record;
  };
  switch (outcome) {
    case "eligible": {
      const answer = members([
        "width",
        "height",
        "smaller",
        "removes_transition",
        "removes_fade_out",
        "removes_fade_in",
        "locked_tracks_after",
        "other",
      ]);
      const tracks = answer.locked_tracks_after;
      require(Array.isArray(tracks) && tracks.length <= 256);
      return Object.freeze({
        outcome,
        width: count(answer.width, 16, 8_192),
        height: count(answer.height, 16, 8_192),
        smaller: flag(answer.smaller),
        removesTransition: flag(answer.removes_transition),
        removesFadeOut: flag(answer.removes_fade_out),
        removesFadeIn: flag(answer.removes_fade_in),
        lockedTracksAfter: Object.freeze(
          (tracks as unknown[]).map((track) => named(track, identifierPattern)),
        ),
        other: among(answer.other, ["none", "running", "waiting"]),
      });
    }
    case "run":
      return Object.freeze({ outcome, run: runOf(members(["run"]).run) });
    case "placed": {
      const answer = members([
        "operation_id",
        "connects",
        "asset_id",
        "clip_id",
        "retained",
      ]);
      return Object.freeze({
        outcome,
        operationId: named(answer.operation_id, operationPattern),
        connects: flag(answer.connects),
        assetId: named(answer.asset_id, identifierPattern),
        clipId: named(answer.clip_id, identifierPattern),
        retained: among(answer.retained, retainedChoices),
      });
    }
    case "not_placed": {
      const answer = members([
        "operation_id",
        "connects",
        "asset_id",
        "reason",
        "retained",
      ]);
      return Object.freeze({
        outcome,
        operationId: named(answer.operation_id, operationPattern),
        connects: flag(answer.connects),
        assetId: named(answer.asset_id, identifierPattern),
        reason: among(answer.reason, [
          "cut_changed",
          "timeline_full",
          "placement_unavailable",
        ]),
        retained: among(answer.retained, retainedChoices),
      });
    }
    case "ended":
    case "cancelled":
      return Object.freeze({
        outcome,
        operationId: named(
          members(["operation_id"]).operation_id,
          operationPattern,
        ),
      });
    case "refused":
      return Object.freeze({
        outcome,
        code: named(members(["code"]).code, codePattern),
      });
    default:
      throw new Error("clip_transition_answer_invalid");
  }
}
