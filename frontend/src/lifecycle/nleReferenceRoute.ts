// The planning side of the reference route of a text-only long film: whether a proposal asks for
// the route, and the still that is made before the plan is imported. It decides nothing the
// backend decides: the backend refuses a plan that cannot take the route, and this only reports
// what the browser observed and runs the one still the backend opened.
import {
  referenceSubjectToSend,
  type PlanningAction,
  type PlanningProjection,
  type PlanningResponse,
  type ReferenceRouteRequest,
  type SegmentJoins,
} from "../contracts/productionPlanningCodec";
import type { ContinuationUnavailableReason } from "../contracts/managedQualificationCodec";
import type {
  ReferenceRouteAnswer,
  ReferenceRouteProbeInput,
} from "../host/appModeReferenceRoute";
import type { ComfyPromptHistorySavedImage } from "../host/comfyPromptHistory";
import type { ReferenceRouteReason } from "../host/referenceRouteReason";
import {
  runReferenceStill,
  type ReferenceStillFailure,
  type ReferenceStillPorts,
  type ReferenceStillQueueResult,
} from "../host/referenceStillRunner";
import type { ReferenceStillPrompt } from "../host/referenceStillGraph";

export type NleReferenceRouteDeps = Readonly<{
  probe: (input: ReferenceRouteProbeInput) => Promise<ReferenceRouteAnswer>;
  readSettings: () => Pick<ReferenceRouteProbeInput, "setting" | "modelFiles">;
  send: (
    requestId: string,
    action: PlanningAction,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<PlanningResponse>;
  queue: (prompt: ReferenceStillPrompt) => Promise<ReferenceStillQueueResult>;
  readOutput: (
    promptId: string,
    signal: AbortSignal,
  ) => Promise<ComfyPromptHistorySavedImage>;
  wait: (signal: AbortSignal) => Promise<void>;
  nextRequestId: (prefix: string) => string;
}>;

export type NleReferenceRouteAsk = Readonly<{
  request: ReferenceRouteRequest | undefined;
  // What the user is told when the route is not taken; null for a plain plan.
  notice: ReferenceRouteReason | null;
}>;

// A run that fails still moved the plan: begin and cancel are each one revision. `projection` is the
// plan as the abandoned run left it, present only when its run is closed, so that a retry begins
// on the revision the backend holds. A cancelled run is the user leaving, and adopts nothing.
export type NleStillOutcome =
  | Readonly<{ status: "ready"; projection: PlanningProjection }>
  | Readonly<{
      status: "failed";
      reason: ReferenceStillFailure | "assets_changed";
      projection?: PlanningProjection;
    }>
  | Readonly<{ status: "cancelled" }>;

const CANCEL_TIMEOUT_MILLISECONDS = 10_000;
const PROJECTION_SCHEMA = "h3.context.production_planning.projection.v1";

export function createNleReferenceRoute(deps: NleReferenceRouteDeps) {
  // The one request the last proposal sent. The still must be made with the same files.
  let asked: ReferenceRouteRequest | undefined;

  /** The request to send with `propose`, and the reason when there is none to send. */
  async function requestFor(planning: {
    segmentJoins: SegmentJoins;
    continuationUnavailable: ContinuationUnavailableReason | null;
    // The task mode of the Context the plan is made from, which is the mode of its segments.
    taskMode: string;
    // What the user wrote in "Subject for the reference picture"; sent only with a text-only route.
    subjectText?: string;
    // The user's choice to make a reference picture; only `false` declines it.
    referencePicture?: boolean;
  }): Promise<NleReferenceRouteAsk> {
    asked = undefined;
    // "Cuts only" keeps today's children, and has nothing to tell.
    if (planning.segmentJoins === "cuts")
      return { request: undefined, notice: null };
    // IMPORTANT: the route is decided from the plan's own mode, before anything is asked of the
    // host. A film of the user's references runs on them and needs no still, so nothing of the
    // host is read for it; a plan of frames, which the route never fits, is not asked at all.
    // Asking it and reading the refusal would put a text-only reason, "too long" or "still node
    // missing", in front of a plan that has none of those problems.
    if (planning.taskMode === "ref2va")
      return { request: { origin: "user_references" }, notice: null };
    if (planning.taskMode !== "t2va")
      return { request: undefined, notice: null };
    // IMPORTANT: the user's "no picture" is read after the mode checks and before the probe. A
    // declined picture reads nothing of the host and is told no reason: a still node that is
    // missing, or a prompt that is too long, is no news to a user who asked for neither. Moving this
    // below the probe would show that user a route reason for a route that was never asked.
    if (planning.referencePicture === false)
      return { request: undefined, notice: null };
    try {
      const answer = await deps.probe({
        ...deps.readSettings(),
        continuationAvailable: planning.continuationUnavailable === null,
      });
      if (answer.route === "other")
        return { request: undefined, notice: answer.reason };
      // IMPORTANT: `asked` stays the probe's own request, without the subject text. `makeStill`
      // compares it with a fresh probe, which knows nothing of the user's text; the text is not a
      // file of the host, and comparing it there would end every picture as "files changed".
      asked = answer.request;
      const subjectText = referenceSubjectToSend(planning.subjectText);
      return {
        request:
          subjectText === undefined || answer.request.origin !== "text_only"
            ? answer.request
            : { ...answer.request, subject_text: subjectText },
        notice: null,
      };
    } catch {
      // A host that cannot be asked is a plan that runs as it did before.
      return { request: undefined, notice: null };
    }
  }

  /** The still of a pending card, made and adopted; the plan is not imported here. */
  async function makeStill(
    planned: PlanningProjection,
    signal: AbortSignal,
  ): Promise<NleStillOutcome> {
    // The newest plan the backend answered with. Every action of the run moves its revision.
    let latest = planned;
    // IMPORTANT: the files are read again, because the proposal was made for the files it was
    // asked with. Another file makes another picture, and the card's recipe would not match it.
    let assets;
    try {
      const answer = await deps.probe({
        ...deps.readSettings(),
        continuationAvailable: true,
      });
      assets =
        answer.route === "reference" &&
        asked !== undefined &&
        JSON.stringify(answer.request) === JSON.stringify(asked)
          ? answer.assets
          : undefined;
    } catch {
      assets = undefined;
    }
    if (assets === undefined)
      return { status: "failed", reason: "assets_changed" };
    const ports: ReferenceStillPorts = {
      async act(action, payload) {
        // The run's own signal is aborted when the user leaves; the cancel must still arrive.
        const abandon = action === "cancel_reference_still";
        const cancel = abandon ? new AbortController() : undefined;
        const timer = abandon
          ? setTimeout(() => cancel!.abort(), CANCEL_TIMEOUT_MILLISECONDS)
          : undefined;
        try {
          const response = await deps.send(
            deps.nextRequestId("plan.still"),
            action,
            payload,
            cancel === undefined ? signal : cancel.signal,
          );
          if (response.schema !== PROJECTION_SCHEMA)
            throw new Error("unexpected planning response");
          latest = response;
          return response;
        } finally {
          clearTimeout(timer);
        }
      },
      queue: (prompt) => deps.queue(prompt),
      readOutput: (promptId, readSignal) =>
        deps.readOutput(promptId, readSignal),
      wait: (waitSignal) => deps.wait(waitSignal),
    };
    const outcome = await runReferenceStill(planned, assets, ports, signal);
    // IMPORTANT: hold the plan an abandoned run left, so that the next attempt is made on the
    // revision the backend holds. Without it the user's retry is refused as stale and the plan has
    // to be made again, with the same words, for a picture that was never wrong. A run whose cancel
    // did not arrive is left open, and its plan is not held: a retry on it would refuse as well.
    if (
      outcome.status !== "failed" ||
      latest === planned ||
      latest.proposal?.still_run !== undefined
    )
      return outcome;
    return { ...outcome, projection: latest };
  }

  return Object.freeze({ requestFor, makeStill });
}
