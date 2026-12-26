// M26 NLE workspace planning slice: the whole-video target and policy, Context preparation,
// storyboard review and admission, the proposal and its explicit approval and import to
// Production. Split from `nleWorkspaceSession.ts` to keep every lifecycle module within the
//  line budget; it owns nothing beyond the in-flight planning transport and reads shared
// session state only through the core it is given.
//
// Every step is one existing accepted planning action; nothing here decides segmentation,
// qualifies readiness, starts a sequence or queues.

import type { ManagedReadiness } from "../contracts/managedQualificationCodec";
import {
  cleanReferenceSubject,
  CONTINUOUS_TASK_MODES,
  DEFAULT_SEGMENT_JOINS,
  PLANNING_SOURCE_MISMATCH,
  planningSelectors,
  referenceSubjectToSend,
  type PlanningProjection,
  type SegmentJoins,
  type SegmentationPolicy,
} from "../contracts/productionPlanningCodec";
import { AUTOMATIC_MODEL_FILES } from "../host/modelFileSettings";
import { GENERATION_STEPS_DEFAULT } from "../host/generationSteps";
import {
  readOpeningVideo,
  readOpeningVideoFile,
} from "../host/openingVideoSource";
import {
  pauseUnlessAborted,
  queueReferenceStill,
} from "../host/referenceStillPorts";
import { REFERENCE_STILL_SAVE_NODE } from "../host/referenceStillRunner";
import { contextMadeByRun } from "../state/contextOrigin";
import {
  clampTargetSeconds,
  initialNlePlanningState,
  initialNleReadinessState,
  planningIsStale,
  type NlePlanningState,
  type NleWorkspaceState,
  type StoryboardShotDraft,
} from "../state/nleWorkspaceState";
import { wholeShotTooLong } from "../state/storyboardScript";
import { createNleReferenceRoute } from "./nleReferenceRoute";
import type { ShellRuntime } from "./shellSession";

type ProductionProjection = Extract<
  ShellRuntime["session"]["productionState"],
  { projection: unknown }
>["projection"];

type ContextProjection = Exclude<
  ShellRuntime["session"]["workspaceState"],
  { status: "awaiting" }
>["projection"];

export type NlePlanningSessionCore = Readonly<{
  ctx: ShellRuntime;
  state: () => NleWorkspaceState;
  patch: (next: Partial<NleWorkspaceState>) => void;
  nextRequestId: (prefix: string) => string;
  productionProjection: () => ProductionProjection | undefined;
  contextProjection: () => ContextProjection | undefined;
}>;

export function createNleWorkspacePlanning(core: NlePlanningSessionCore) {
  const { deps, actions } = core.ctx;
  const {
    state,
    patch,
    nextRequestId,
    productionProjection,
    contextProjection,
  } = core;
  let planningAbort: AbortController | undefined;
  // The replay after Create planned project; it spans several steps, so a destroy between two of
  // them has no step to abort.
  let replaying: AbortController | undefined;
  const referenceRoute = createNleReferenceRoute({
    probe: (input) => deps.appModeController.referenceRoute(input),
    readSettings: () => ({
      setting:
        core.ctx.session.fastGenerationSettingsAdapter?.readSteps() ??
        GENERATION_STEPS_DEFAULT,
      modelFiles:
        core.ctx.session.modelFileSettingsAdapter?.read() ??
        AUTOMATIC_MODEL_FILES,
    }),
    send: (id, action, payload, signal) =>
      deps.productionPlanningClient.send(id, action, payload, signal),
    queue: (prompt) => queueReferenceStill(deps.api, prompt),
    readOutput: (promptId, signal) =>
      deps.comfyPromptHistoryClient.readSavedImage(
        promptId,
        REFERENCE_STILL_SAVE_NODE,
        signal,
      ),
    wait: (signal) => pauseUnlessAborted(signal),
    nextRequestId,
  });

  // The reviewed rows the server last admitted, or null when its last admission was the generated
  // storyboard. A refused proposal is read against these, never against rows edited since.
  let admittedTypedRows: readonly StoryboardShotDraft[] | null = null;

  /** The HTTP status of a planning refusal; refusals on this route carry no body. */
  function refusalStatus(error: unknown): unknown {
    return error !== null && typeof error === "object" && "status" in error
      ? error.status
      : undefined;
  }

  function refusalCode(error: unknown): unknown {
    return error !== null && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  }

  function planningIdentity() {
    const production = productionProjection();
    const context = contextProjection();
    if (production === undefined || context === undefined) return undefined;
    return { production, context };
  }

  /**
   * A material edit invalidates storyboard admission and proposal approval. The user's own inputs
   * and the last continuation fact survive it; the per-boundary switches do not, because a new
   * partition has other boundaries.
   */
  function resetPlanning(
    planning: NlePlanningState,
    edit: Partial<NlePlanningState>,
  ): void {
    patch({
      planning: Object.freeze({
        ...initialNlePlanningState,
        targetSeconds: planning.targetSeconds,
        policy: planning.policy,
        script: planning.script,
        storyboardRows: planning.storyboardRows,
        segmentJoins: planning.segmentJoins ?? DEFAULT_SEGMENT_JOINS,
        referenceSubject: planning.referenceSubject ?? "",
        // CRITICAL: the picture choice is one of the user's own inputs, like the joins, and must
        // survive every reset. Left to the initial state it would turn back on at the next target,
        // policy or joins edit, and the film would make a still the user had declined.
        referencePicture: planning.referencePicture ?? true,
        openingVideo: planning.openingVideo ?? "",
        // With the id go the file it was chosen with and an unanswered "choose again": dropping
        // either would let an edit of another input clear the refusal.
        openingVideoFile: planning.openingVideoFile ?? "",
        openingVideoChooseAgain: planning.openingVideoChooseAgain ?? false,
        continuationUnavailable: planning.continuationUnavailable ?? null,
        ...edit,
      }),
      readiness: initialNleReadinessState,
    });
  }

  /**
   * What a plan returns to when an input of its proposal changes after the proposal was made: the
   * proposal and its approval are spent, the admitted storyboard stays, and the user proposes again.
   * A reviewed row edit and the reference subject use this one invalidation. An imported plan keeps
   * the Production segments it imported, as a join change does; only the planning view returns.
   */
  function proposalInvalidated(
    planning: NlePlanningState,
  ): Partial<NlePlanningState> {
    return {
      status:
        planning.status === "prepared" || planning.status === "idle"
          ? planning.status
          : "prepared",
      plan: null,
      cutBoundaries: Object.freeze([]),
    };
  }

  function nleSetTargetSeconds(value: number): void {
    const planning = state().planning;
    const targetSeconds = clampTargetSeconds(value);
    if (targetSeconds === planning.targetSeconds) return;
    resetPlanning(planning, { targetSeconds });
  }

  function nleSetSegmentationPolicy(policy: SegmentationPolicy): void {
    const planning = state().planning;
    if (policy === planning.policy) return;
    resetPlanning(planning, { policy });
  }

  /** The plan-level join setting; prepare binds it, so a change asks for a new prepare. */
  function nleSetSegmentJoins(segmentJoins: SegmentJoins): void {
    const planning = state().planning;
    if (segmentJoins === (planning.segmentJoins ?? DEFAULT_SEGMENT_JOINS))
      return;
    // A host whose readiness found continuation missing is not offered the continuous setting.
    if (
      segmentJoins === "continuous" &&
      (planning.continuationUnavailable ?? null) !== null
    )
      return;
    resetPlanning(planning, { segmentJoins });
  }

  /**
   * Whether a text-only film makes a reference picture first. The proposal is the only place the
   * choice is read, so a change asks for a new prepare and no plan made under the other value can
   * be imported.
   */
  function nleSetReferencePicture(referencePicture: boolean): void {
    const planning = state().planning;
    if (referencePicture === (planning.referencePicture ?? true)) return;
    resetPlanning(planning, { referencePicture });
  }

  /** The video the film continues. The plan binds its content, so a change asks for a new prepare. */
  function nleSetOpeningVideo(openingVideo: string): void {
    const planning = state().planning;
    // After a refusal the same entry is a new choice: it names the file the node holds now.
    if (
      openingVideo === (planning.openingVideo ?? "") &&
      !planning.openingVideoChooseAgain
    )
      return;
    resetPlanning(planning, {
      openingVideo,
      openingVideoFile:
        openingVideo === "" ? "" : readOpeningVideoFile(deps.app, openingVideo),
      openingVideoChooseAgain: false,
    });
  }

  /**
   * The continuation fact of a readiness report. Unavailable disables the continuous setting and
   * sets the next prepare to cuts; available enables it again but never changes the selection, so
   * a user who chose cuts keeps cuts.
   */
  function nleAdoptContinuationReadiness(result: ManagedReadiness): void {
    const continuation = result.qualification?.continuation;
    if (continuation === undefined) return;
    const planning = state().planning;
    patch({
      planning: Object.freeze({
        ...planning,
        continuationUnavailable: continuation.reason,
        segmentJoins: continuation.available
          ? (planning.segmentJoins ?? DEFAULT_SEGMENT_JOINS)
          : "cuts",
      }),
    });
  }

  /**
   * The user's line about the subject of the reference picture. The field keeps what was typed,
   * cleaned; a change of what would be SENT (the trimmed text, or its absence) spends the proposal
   * made with the old text, because its picture was made for that text. A trailing space typed on
   * the way to the next word changes nothing that is sent, so it does not.
   */
  function nleSetReferenceSubject(value: string): void {
    const planning = state().planning;
    const subject = cleanReferenceSubject(value);
    if (subject === (planning.referenceSubject ?? "")) return;
    const changed =
      referenceSubjectToSend(subject) !==
      referenceSubjectToSend(planning.referenceSubject);
    patch({
      planning: Object.freeze({
        ...planning,
        referenceSubject: subject,
        ...(changed ? proposalInvalidated(planning) : {}),
      }),
      ...(changed ? { readiness: initialNleReadinessState } : {}),
    });
  }

  function nleSetPlanningScript(value: string): void {
    patch({
      planning: Object.freeze({
        ...state().planning,
        script: value.slice(0, 65536),
      }),
    });
  }

  async function planningStep<T>(
    status: "preparing" | "admitting" | "proposing" | "importing",
    run: (signal: AbortSignal) => Promise<T>,
    adopt: (value: T) => Partial<NleWorkspaceState["planning"]>,
  ): Promise<void> {
    const planning = state().planning;
    if (
      planning.status === "preparing" ||
      planning.status === "admitting" ||
      planning.status === "proposing" ||
      planning.status === "importing"
    )
      return;
    planningAbort?.abort();
    const abort = new AbortController();
    planningAbort = abort;
    patch({ planning: Object.freeze({ ...planning, status, error: null }) });
    try {
      const value = await run(abort.signal);
      if (planningAbort !== abort || abort.signal.aborted) return;
      patch({
        planning: Object.freeze({ ...state().planning, ...adopt(value) }),
      });
    } catch (error) {
      if (planningAbort !== abort || abort.signal.aborted) return;
      const code =
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : error !== null && typeof error === "object" && "status" in error
            ? `planning_refused_${String((error as { status: unknown }).status)}`
            : "planning_failed";
      patch({
        planning: Object.freeze({
          ...state().planning,
          status: "error",
          error: code,
        }),
      });
    } finally {
      if (planningAbort === abort) planningAbort = undefined;
    }
  }

  /**
   * GUARD: each segment of a longer video runs its own workflow, and its Context replaces
   * the visible one. Nothing is planned or made from it: the prompt and the length would be one
   * segment's, with nothing on screen to say so. The user's own workflow, run again, is the way on.
   */
  function refusedContextFromRun(): boolean {
    if (
      !contextMadeByRun(contextProjection(), core.ctx.session?.segmentPromptIds)
    )
      return false;
    patch({
      planning: Object.freeze({
        ...state().planning,
        status: "error",
        error: "planning_context_from_run",
      }),
    });
    return true;
  }

  /** `prepare_context`: bind the whole-video target/policy to the exact Context and Production identities. */
  async function nlePrepareContext(): Promise<void> {
    const identity = planningIdentity();
    if (identity === undefined) return;
    if (refusedContextFromRun()) return;
    const { production, context } = identity;
    const planning = state().planning;
    const expectedPlanningRevision =
      planning.projection?.workspace_handle === production.workspaceHandle
        ? planning.projection.planning_revision
        : 0;
    const segmentJoins = planning.segmentJoins ?? DEFAULT_SEGMENT_JOINS;
    // CRITICAL: the choice is kept while the control is off (cuts, or another mode), and then it
    // is not sent: the server refuses a video for a plan that may not join.
    const openingNode =
      segmentJoins === "continuous" &&
      CONTINUOUS_TASK_MODES.includes(context.task_mode)
        ? (planning.openingVideo ?? "")
        : "";
    // Held until the user chooses again: preparing without the video would make another film.
    if (openingNode !== "" && planning.openingVideoChooseAgain) return;
    const prepare = async (revision: number, signal: AbortSignal) => {
      // A receipt is one-shot, so every attempt reads the video again.
      const openingSource =
        openingNode === ""
          ? undefined
          : await readOpeningVideo(
              deps.app,
              openingNode,
              (request) =>
                deps.inputVideoIdentityClient!.observe(request, signal),
              planning.openingVideoFile ?? "",
            );
      return deps.productionPlanningClient.send(
        nextRequestId("plan.prepare"),
        "prepare_context",
        {
          workspace_handle: production.workspaceHandle,
          expected_workspace_revision: production.workspaceRevision,
          expected_workspace_fingerprint: production.workspaceFingerprint,
          context_workspace_handle: context.workspace_id,
          expected_report_revision: context.report_revision,
          expected_report_fingerprint: context.report_fingerprint,
          expected_planning_revision: revision,
          target_seconds: planning.targetSeconds,
          policy: planning.policy,
          // The default is sent as an absent member, so a default prepare keeps its bytes.
          ...(segmentJoins === DEFAULT_SEGMENT_JOINS
            ? {}
            : { segment_joins: segmentJoins }),
          ...(openingSource === undefined
            ? {}
            : { opening_source: openingSource }),
        },
        signal,
      );
    };
    await planningStep(
      "preparing",
      async (signal) => {
        try {
          try {
            return await prepare(expectedPlanningRevision, signal);
          } catch (error) {
            // IMPORTANT (B-M1605-PLAN-01): the server forgets a planning binding when its TTL
            // lapses (or the host restarts) and then admits only a first prepare, revision 0. The
            // refusal carries no body, so the browser cannot tell that from a genuinely stale
            // revision; it asks once more as a first prepare. Without this, every Prepare after
            // the binding expired answered 409 until the target or policy was edited. One retry
            // only: a binding that still exists at another revision refuses revision 0 as well.
            if (
              expectedPlanningRevision === 0 ||
              signal.aborted ||
              refusalStatus(error) !== 409 ||
              refusalCode(error) !== undefined
            )
              throw error;
            return await prepare(0, signal);
          }
        } catch (error) {
          // A project that holds an imported plan admits no other Prepare. Preparing again would
          // be refused again, so this shows the notice that offers a new project.
          if (refusalCode(error) === PLANNING_SOURCE_MISMATCH)
            throw planRefusedByMembers();
          // GUARD: other refusals carry no body, so the step that was refused is the only evidence
          // of why. Prepare answers 422 for exactly one reason: the Context itself cannot be
          // planned as a whole video. The generic 422 sentence tells the user to review storyboard
          // rows, which do not exist yet at this step. A refused video names itself and keeps its
          // name.
          if (refusalStatus(error) !== 422 || refusalCode(error) !== undefined)
            throw error;
          throw Object.assign(new Error("context cannot be planned"), {
            code: "planning_source_unsupported",
            status: 422,
          });
        }
      },
      (value) => ({
        status: "prepared",
        projection:
          value.schema === "h3.context.production_planning.projection.v1"
            ? value
            : null,
        plan: null,
        boundWorkspaceFingerprint: production.workspaceFingerprint,
        storyboardReviewOpen: false,
        // The setting follows the planning context the server bound.
        segmentJoins:
          value.schema === "h3.context.production_planning.projection.v1"
            ? value.segment_joins
            : segmentJoins,
        cutBoundaries: Object.freeze([]),
      }),
    );
    if (state().planning.error === "opening_video_changed")
      patch({
        planning: Object.freeze({
          ...state().planning,
          openingVideoChooseAgain: true,
        }),
      });
    patch({ readiness: initialNleReadinessState });
  }

  function nleOpenStoryboardReview(open: boolean): void {
    const planning = state().planning;
    if (planning.storyboardReviewOpen === open) return;
    patch({
      planning: Object.freeze({ ...planning, storyboardReviewOpen: open }),
    });
  }

  function nleSetStoryboardRows(rows: readonly StoryboardShotDraft[]): void {
    const planning = state().planning;
    patch({
      planning: Object.freeze({
        ...planning,
        storyboardRows: Object.freeze(
          rows.map((row) => Object.freeze({ ...row })),
        ),
        // Editing the reviewed rows invalidates any previous admission/proposal.
        ...proposalInvalidated(planning),
        // Rows are the answer to a refused generated storyboard; its guidance is then spent.
        error:
          planning.error === "planning_storyboard_unavailable"
            ? null
            : planning.error,
      }),
      readiness: initialNleReadinessState,
    });
  }

  function typedRowsForAdmission(rows: readonly StoryboardShotDraft[]) {
    return rows.map((row) => ({
      schema: "h3.context.storyboard_shot.v1",
      shot_id: row.shotId,
      ordinal: row.ordinal,
      start_milliseconds: row.startMilliseconds,
      end_milliseconds: row.endMilliseconds,
      text: row.text,
      subject_ids: [],
      asset_ids: [],
      exact_dialogue: [],
      visible_text: [],
      hard_boundary: row.hardBoundary,
      source_span: [0, 0],
    }));
  }

  /** `admit_storyboard`: canonical parse, or the explicitly user-reviewed typed rows. */
  async function nleAdmitStoryboard(
    source: "canonical_optimized_prompt" | "user_reviewed_typed_rows",
  ): Promise<void> {
    await admitStoryboardFrom(source, state().planning.storyboardRows);
  }

  async function admitStoryboardFrom(
    source: "canonical_optimized_prompt" | "user_reviewed_typed_rows",
    reviewedRows: readonly StoryboardShotDraft[],
  ): Promise<void> {
    const planning = state().planning;
    const production = productionProjection();
    if (
      planning.projection === null ||
      production === undefined ||
      planningIsStale(planning, production.workspaceFingerprint)
    )
      return;
    const projection = planning.projection;
    const userReviewed = source === "user_reviewed_typed_rows";
    if (userReviewed && reviewedRows.length === 0) return;
    await planningStep(
      "admitting",
      async (signal) => {
        try {
          return await deps.productionPlanningClient.send(
            nextRequestId("plan.admit"),
            "admit_storyboard",
            {
              ...planningSelectors(projection),
              source_kind: source,
              typed_rows: userReviewed
                ? typedRowsForAdmission(reviewedRows)
                : [],
              user_reviewed: userReviewed,
            },
            signal,
          );
        } catch (error) {
          // GUARD: the generated storyboard is one clip's shot list, so the server refuses it
          // (422) whenever it cannot set the cuts for this target. That is the ordinary case for
          // a long video, not a fault: name it and lead to the storyboard script instead of
          // showing the generic refusal, which leaves the user with nothing to do next.
          if (userReviewed || refusalStatus(error) !== 422) throw error;
          throw Object.assign(new Error("generated storyboard unavailable"), {
            code: "planning_storyboard_unavailable",
            status: 422,
          });
        }
      },
      (value) => {
        admittedTypedRows = userReviewed ? reviewedRows : null;
        return {
          status: "admitted",
          projection:
            value.schema === "h3.context.production_planning.projection.v1"
              ? value
              : null,
          plan: null,
          storyboardReviewOpen: false,
          cutBoundaries: Object.freeze([]),
        };
      },
    );
    // The script that replaces the refused storyboard is written in the review region.
    if (state().planning.error === "planning_storyboard_unavailable")
      patch({
        planning: Object.freeze({
          ...state().planning,
          storyboardReviewOpen: true,
        }),
      });
    patch({ readiness: initialNleReadinessState });
  }

  /**
   * `propose`: request the immutable proposal for the admitted storyboard, with the continuous
   * boundaries the user switched to cuts. The switches are kept only once the server accepted
   * them, so a refused switch leaves the shown proposal and its switches as they were.
   */
  async function proposeWith(cutBoundaries: readonly number[]): Promise<void> {
    const planning = state().planning;
    const production = productionProjection();
    if (
      planning.projection === null ||
      planning.projection.admission_id === null ||
      production === undefined ||
      planningIsStale(planning, production.workspaceFingerprint)
    )
      return;
    const projection = planning.projection;
    const switched = Object.freeze([...cutBoundaries].sort((a, b) => a - b));
    const asked = await referenceRoute.requestFor({
      // What prepare bound, which is what the proposal is made for.
      segmentJoins: projection.segment_joins,
      continuationUnavailable: planning.continuationUnavailable ?? null,
      // The Context the plan was prepared from; its mode is the mode of the plan's segments.
      taskMode: contextProjection()?.task_mode ?? "",
      subjectText: planning.referenceSubject,
      // IMPORTANT: a film that continues a video takes its look from it, so a text film makes no
      // picture and probes nothing; the server refuses the two together.
      referencePicture:
        projection.opening_source === undefined &&
        (planning.referencePicture ?? true),
    });
    let held = false;
    await planningStep(
      "proposing",
      async (signal) => {
        const propose = (route: typeof asked.request) =>
          deps.productionPlanningClient.send(
            nextRequestId("plan.propose"),
            "propose",
            {
              ...planningSelectors(projection),
              admission_id: projection.admission_id,
              ...(switched.length > 0
                ? { cut_boundaries_milliseconds: switched }
                : {}),
              ...(route === undefined ? {} : { reference_route: route }),
            },
            signal,
          );
        try {
          // GUARD: the route fallback below runs first and sits inside this try, so the refusal read
          // by the whole-shot guard is always the final one. A 422 that the plan without the route
          // clears was the route's refusal and is never reported as a shot that is too long. Every
          // call in here is awaited: a returned promise leaves the try before it settles, so a
          // refusal of the plan without the route would skip the guard and show the generic message.
          if (asked.request === undefined) return await propose(undefined);
          try {
            return await propose(asked.request);
          } catch (error) {
            // The backend holds the route for a plan of one segment, or one whose prompts have no
            // room for the reference sentence. The plan then runs as it did before the route.
            if (refusalStatus(error) !== 422) throw error;
            held = true;
            return await propose(undefined);
          }
        } catch (error) {
          // GUARD: the server refuses a plan with a bare 422 that names no reason. When the
          // admitted reviewed rows hold a shot that must stay whole and is longer than one
          // segment, that is the reason: say so and name the two ways out, instead of the
          // generic refusal, which leaves the user guessing which row to change.
          if (
            refusalStatus(error) === 422 &&
            admittedTypedRows !== null &&
            wholeShotTooLong(admittedTypedRows, planning.policy)
          )
            throw Object.assign(new Error("whole shot too long"), {
              code: "planning_whole_shot_too_long",
              status: 422,
            });
          throw error;
        }
      },
      (value) => {
        const adopted =
          value.schema === "h3.context.production_planning.projection.v1"
            ? value
            : null;
        // A plan of one segment has no join to run on the route, so it is told nothing of it.
        const joined = (adopted?.proposal?.segments.length ?? 0) > 1;
        return {
          status: "proposed",
          projection: adopted,
          plan: null,
          cutBoundaries: switched,
          // GUARD: refusals carry no body, so the plan decides what a refusal meant. Only a
          // text-only plan of two segments or more, with its joins on, was asked for a route the
          // backend measures prompts for; every other refusal cause was ruled out before the
          // request (cuts, one segment, a plan of frames or of the user's references). A held
          // user-reference plan therefore says nothing of length, which it was never asked.
          referenceRouteNotice: !joined
            ? null
            : (asked.notice ??
              (held && asked.request?.origin === "text_only"
                ? "reference_prompt_too_long"
                : null)),
        };
      },
    );
    patch({ readiness: initialNleReadinessState });
  }

  async function nlePropose(): Promise<void> {
    await proposeWith(state().planning.cutBoundaries ?? []);
  }

  /**
   * The per-boundary switch: a continuous boundary becomes a cut, and a boundary the user switched
   * is restored, which lets the planner derive it again. A boundary the plan made a cut is not
   * switchable, because the server joins only inside a shot.
   */
  async function nleSwitchJoinBoundary(milliseconds: number): Promise<void> {
    const planning = state().planning;
    const proposal = planning.projection?.proposal ?? null;
    if (proposal === null) return;
    const current = planning.cutBoundaries ?? [];
    if (current.includes(milliseconds)) {
      await proposeWith(current.filter((value) => value !== milliseconds));
      return;
    }
    let start = 0;
    const joined = proposal.segments.some((segment) => {
      const match =
        start === milliseconds && segment.join_policy === "continuation_v1";
      start += segment.duration_seconds * 1000;
      return match;
    });
    if (joined) await proposeWith([...current, milliseconds]);
  }

  /** The refusal of a plan for a project that holds members, as the import answers it. */
  function planRefusedByMembers(): Error {
    return Object.assign(new Error("plan needs an empty project"), {
      code: "planning_requires_empty_project",
      status: 409,
    });
  }

  /**
   * Whether the project holds a member the server's import would refuse: the retained member
   * attempts of the project's accumulation, read once, and true only when one of them is
   * committed.
   *
   * GUARD: refuse only on a committed attempt. The server refuses an import exactly when the
   * project has members, and a listed attempt is `committed` only when it comes from those
   * members, so this can never refuse a plan the server would accept. Do not widen it to a
   * non-null `workspace`, to an attempt's status, or to `segments.length`: a project that holds
   * only an imported plan has segments and no members, and the server accepts there the import of
   * a plan that was prepared before the first import (a new Prepare there is refused). Everything
   * else, an unreadable or refused read included, answers false, because the server stays the
   * authority and then costs the one picture it cost before. The read lists only the latest
   * attempts, so a member hidden behind a newer failed attempt is not seen here.
   */
  async function projectHoldsAMember(
    production: ProductionProjection,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      const read = await deps.productionActions.readAccumulated(
        nextRequestId("plan.read_members"),
        {
          workspaceHandle: production.workspaceHandle,
          workspaceId: production.workspaceId,
        },
        signal,
      );
      return read.attempts.some((attempt) => attempt.committed);
    } catch (error) {
      if (signal.aborted) throw error;
      return false;
    }
  }

  /**
   * `import_plan`: explicit `Approve and import to Production`. A plan whose reference picture is
   * still pending makes that one picture first, and it is the only queue call this makes; any
   * other plan causes none. The picture adopts as new revisions of the plan, and the plan on
   * screen is always the newest revision the backend answered with.
   */
  async function nleApproveAndImportPlan(): Promise<void> {
    const planning = state().planning;
    const production = productionProjection();
    const proposal = planning.projection?.proposal ?? null;
    if (
      planning.projection === null ||
      proposal === null ||
      !proposal.importable ||
      production === undefined ||
      planningIsStale(planning, production.workspaceFingerprint)
    )
      return;
    const projection = planning.projection;
    // The projection the import is made from: the proposal itself, or the one that adopted its card.
    let imported = projection;
    // IMPORTANT: hold the newest revision at once, not when the import succeeds. The still moved
    // the plan on the backend, and an import that then fails (a dropped connection, a busy host)
    // would otherwise leave the screen on the revision before it: the retry would begin a second
    // still on a stale revision, be refused, and the plan would have to be made again. Not while
    // the step is aborted, because a destroyed view must adopt nothing.
    const hold = (
      next: PlanningProjection | undefined,
      signal: AbortSignal,
    ) => {
      if (next === undefined || signal.aborted) return;
      imported = next;
      patch({
        planning: Object.freeze({ ...state().planning, projection: next }),
      });
    };
    await planningStep(
      "importing",
      async (signal) => {
        if (proposal.execution?.card?.state === "pending") {
          // The picture is one GPU run for a plan that a project holding members always refuses,
          // so that refusal is raised before the picture, not after it.
          if (await projectHoldsAMember(production, signal))
            throw planRefusedByMembers();
          // IMPORTANT: the film runs on its card, so the card is made before the plan is imported;
          // the adoption is one new revision of the proposal, and that revision is what imports.
          const made = await referenceRoute.makeStill(projection, signal);
          hold(
            made.status === "cancelled" ? undefined : made.projection,
            signal,
          );
          if (made.status === "cancelled")
            throw Object.assign(new Error("reference still cancelled"), {
              code: "reference_still_cancelled",
            });
          if (made.status === "failed")
            throw Object.assign(new Error("reference still failed"), {
              code: `reference_still_${made.reason}`,
            });
        }
        try {
          return await deps.productionPlanningClient.send(
            nextRequestId("plan.import"),
            "import_plan",
            {
              ...planningSelectors(imported),
              proposal_id:
                imported.proposal?.proposal_id ?? proposal.proposal_id,
            },
            signal,
          );
        } catch (error) {
          if (
            production.segments.length > 0 &&
            error !== null &&
            typeof error === "object" &&
            "status" in error &&
            error.status === 409
          )
            throw planRefusedByMembers();
          throw error;
        }
      },
      (value) => ({
        status: "imported",
        projection: imported,
        plan:
          value.schema === "h3.context.production_automatic_plan_projection.v1"
            ? value
            : null,
        // The import advanced the Production workspace; bind to the new identity so a later
        // structural edit is detected as staleness.
        boundWorkspaceFingerprint:
          value.schema === "h3.context.production_automatic_plan_projection.v1"
            ? value.workspace_fingerprint
            : state().planning.boundWorkspaceFingerprint,
      }),
    );
    patch({ readiness: initialNleReadinessState });
    // The imported segments are Production truth; refresh the compact projection.
    await actions.runProductionIntent({ action: "read_projection" });
  }

  async function nleCreatePlannedProject(): Promise<void> {
    const planning = state().planning;
    const before = productionProjection();
    if (
      planning.error !== "planning_requires_empty_project" ||
      before === undefined ||
      contextProjection() === undefined
    )
      return;
    if (refusedContextFromRun()) return;
    actions.startNewProductionProject();
    await actions.runProductionIntent({
      action: "create_workspace_from_context",
    });
    const after = productionProjection();
    if (
      after === undefined ||
      (after.workspaceHandle === before.workspaceHandle &&
        after.workspaceId === before.workspaceId)
    )
      return;
    // Read before the reset drops them: what the refused proposal was made from.
    const replay = replayInputsOf(planning);
    resetPlanning(planning, {});
    if (replay !== undefined) await replayPlanInNewProject(replay);
  }

  /**
   * What the proposal on screen was made from: the reviewed rows the server last admitted (null
   * for the generated storyboard) and the boundaries the user switched to cuts. Nothing but a
   * proposal that was admitted has anything to replay.
   */
  function replayInputsOf(planning: NlePlanningState) {
    const projection = planning.projection;
    if (
      projection === null ||
      projection.proposal === null ||
      projection.admission_id === null
    )
      return undefined;
    return {
      rows: admittedTypedRows,
      cutBoundaries: planning.cutBoundaries ?? [],
    };
  }

  /**
   * CRITICAL: plan the same inputs again in the project that was just made, so the user lands on a
   * proposal and presses Approve once. It runs against that new, empty project only, and only
   * after its handle or id changed: a proposal never applies to a project that holds members. The
   * ids are new on purpose (the prepared context, the admission and the proposal are minted per
   * prepare, and the server keeps no way to rebind them), so it never reuses one from the
   * refused plan; the content is the same because the inputs are. Each step is the ordinary one,
   * with its own guards and its own error, and a step that fails or is overtaken (an edit, the
   * view being destroyed) ends the replay there without a retry.
   */
  async function replayPlanInNewProject(
    replay: NonNullable<ReturnType<typeof replayInputsOf>>,
  ): Promise<void> {
    const abort = new AbortController();
    replaying = abort;
    const settledAs = (status: NlePlanningState["status"]) =>
      !abort.signal.aborted && state().planning.status === status;
    try {
      await nlePrepareContext();
      if (!settledAs("prepared")) return;
      await admitStoryboardFrom(
        replay.rows === null
          ? "canonical_optimized_prompt"
          : "user_reviewed_typed_rows",
        replay.rows ?? [],
      );
      if (!settledAs("admitted")) return;
      await proposeWith(replay.cutBoundaries);
    } finally {
      if (replaying === abort) replaying = undefined;
    }
  }

  /** View destroy: an in-flight planning step must not adopt into a destroyed view. */
  function abortAtViewDestroy(): void {
    planningAbort?.abort();
    replaying?.abort();
    // A running reference conversion stops polling and is cancelled with the view that showed
    // it. Guard: every view destroy must reach this call, so it never sits behind an early
    // return or a condition on another in-flight step (the import abort returns early when no
    // import runs). Skipped, a conversion keeps polling and cancelling for a destroyed view.
    // It touches only the conversion's own closure and `session.stopReferenceConversion`, never
    // the import or planning state, so its order against the other aborts is immaterial.
    core.ctx.session.stopReferenceConversion?.();
  }

  return {
    nleAdmitStoryboard,
    nleAdoptContinuationReadiness,
    nleApproveAndImportPlan,
    nleCreatePlannedProject,
    nleOpenStoryboardReview,
    nlePrepareContext,
    nlePropose,
    nleSetOpeningVideo,
    nleSetReferencePicture,
    nleSetSegmentJoins,
    nleSetSegmentationPolicy,
    nleSetStoryboardRows,
    nleSetTargetSeconds,
    nleSetPlanningScript,
    nleSetReferenceSubject,
    nleSwitchJoinBoundary,
    abortAtViewDestroy,
  };
}
