// the shared whole-video planning surface used by the compact Production
// workbench and the expanded NLE. Both callers receive the same session state and actions.

import { Fragment, useState } from "react";

import {
  CONTINUOUS_TASK_MODES,
  DEFAULT_SEGMENT_JOINS,
  MAX_REFERENCE_SUBJECT_CODE_POINTS,
  SEGMENT_JOINS,
  continuousJoinSuccessors,
  proposalBoundaries,
  type SegmentJoins,
  type SegmentationPolicy,
} from "../../contracts/productionPlanningCodec";
import type { Locale } from "../../i18n/catalog";
import {
  clampTargetSeconds,
  type NleWorkspaceState,
  type StoryboardShotDraft,
} from "../../state/nleWorkspaceState";
import {
  STORYBOARD_SCRIPT_MAX_CHARACTERS,
  splitStoryboardScript,
  storyboardScriptFromPrompt,
  type StoryboardScriptError,
} from "../../state/storyboardScript";
import { plainReason } from "../plainReasons";
import { JoinMark, Notice, type NoticeTone } from "../TextSurfaces";
import { NleIconButton, NleIconGroup } from "./NleIconActions";
import { NleProposalPrompt } from "./NleProposalPrompt";
import { fill, nleCopy } from "./nleCopy";
import type { NleWorkspaceBinding } from "./nleWorkspaceBinding";

const POLICIES: readonly SegmentationPolicy[] = [
  "auto_storyboard",
  "fixed_5",
  "fixed_10",
  "fixed_12",
  "fixed_15",
];

/** The select's value while the video must be chosen again; no node id has this shape. */
const CHOOSE_VIDEO_AGAIN = "choose-again";

function tone(state: string): "ok" | "info" | "warn" | "danger" | "idle" {
  if (
    state === "succeeded" ||
    state === "finished" ||
    state === "ready" ||
    state === "reused"
  )
    return "ok";
  if (state === "failed" || state === "error" || state === "cancelled")
    return "danger";
  if (
    state.startsWith("paused") ||
    state === "held" ||
    state.startsWith("recovery") ||
    state.startsWith("current_segment")
  )
    return "warn";
  if (state === "idle") return "idle";
  return "info";
}

/** What the last script action did: the rows it wrote, or why it wrote none. */
type ScriptOutcome =
  | Readonly<{
      code: "script_split_timed" | "script_split_even";
      count: number;
    }>
  | Readonly<{ code: StoryboardScriptError | "script_context_empty" }>;

export function NlePlanningSection({
  locale,
  planning,
  readiness,
  workspaceFingerprint,
  enabled,
  actions,
  targetLabel,
  contextPromptText,
  contextTaskMode,
  videoSources = [],
}: {
  locale: Locale;
  planning: NleWorkspaceState["planning"];
  readiness: NleWorkspaceState["readiness"];
  workspaceFingerprint: string | undefined;
  enabled: boolean;
  actions: NleWorkspaceBinding["actions"];
  targetLabel?: string;
  /** The current Context prompt, when the browser holds its text; a source for the script. */
  contextPromptText?: string;
  /** The task mode of the current Context, which is the mode the plan's segments will run in. */
  contextTaskMode?: string;
  /** The Load Video nodes on the canvas, one of which a film may continue. */
  videoSources?: readonly Readonly<{ node_id: string; label: string }>[];
}) {
  const text = nleCopy(locale);
  const [localScript, setLocalScript] = useState("");
  const script =
    actions.setPlanningScript === undefined
      ? localScript
      : (planning.script ?? "");
  const setScript = (value: string) =>
    actions.setPlanningScript === undefined
      ? setLocalScript(value)
      : actions.setPlanningScript(value);
  const [scriptOutcome, setScriptOutcome] = useState<ScriptOutcome | null>(
    null,
  );
  const busy = ["preparing", "admitting", "proposing", "importing"].includes(
    planning.status,
  );
  const stale =
    planning.boundWorkspaceFingerprint !== null &&
    planning.boundWorkspaceFingerprint !== workspaceFingerprint;
  const projection = planning.projection;
  const proposal = projection?.proposal ?? null;
  const rows = planning.storyboardRows;
  const segmentJoins = planning.segmentJoins ?? DEFAULT_SEGMENT_JOINS;
  const continuationUnavailable = planning.continuationUnavailable ?? null;
  const referencePicture = planning.referencePicture ?? true;
  // A film may continue a video only where its segments join continuously. The control stays in
  // place when it cannot, and says which setting stands in the way.
  const openingVideo = planning.openingVideo ?? "";
  const openingVideoBlocked =
    contextTaskMode === undefined ||
    !CONTINUOUS_TASK_MODES.includes(contextTaskMode)
      ? ("mode" as const)
      : segmentJoins !== "continuous" || continuationUnavailable !== null
        ? ("joins" as const)
        : videoSources.length === 0 && openingVideo === ""
          ? ("source" as const)
          : null;
  const usesOpeningVideo = openingVideoBlocked === null && openingVideo !== "";
  // The chosen node no longer holds the chosen file. While the video would be sent, the select
  // asks for a new choice and Prepare waits for it.
  const chooseAgain =
    openingVideoBlocked === null && (planning.openingVideoChooseAgain ?? false);
  const openingSource = projection?.opening_source;
  // The line about the subject changes only what a text film's reference picture is made from, so it
  // is offered where that route can be asked: a Text to Video plan whose joins run continuously on a
  // host that can continue. Never for the user's own references, the frame modes or "Cuts only".
  // CRITICAL: it is also hidden while the picture choice is off. With the choice off no picture is
  // made and the line is never sent, so a visible field would tell the user something false. The
  // typed text stays in the session state and comes back, and is sent, when the choice is on again;
  // never clear it here and never show the field for an off choice.
  const offersReferenceSubject =
    actions.setReferenceSubject !== undefined &&
    referencePicture &&
    contextTaskMode === "t2va" &&
    segmentJoins === "continuous" &&
    continuationUnavailable === null &&
    !usesOpeningVideo;
  const referenceSubject = planning.referenceSubject ?? "";
  // The choice changes only the route a proposal asks for, so it is offered where that route can be
  // asked: a Text to Video plan whose joins run continuously on a host that can continue.
  const offersReferencePicture =
    actions.setReferencePicture !== undefined &&
    contextTaskMode === "t2va" &&
    segmentJoins === "continuous" &&
    continuationUnavailable === null &&
    !usesOpeningVideo;
  const switchedBoundaries = planning.cutBoundaries ?? [];
  const boundaries =
    proposal === null ? [] : proposalBoundaries(proposal.segments);
  // A continuous plan joins only when every segment is in one and the same mode that can continue
  // (the backend's list); otherwise every boundary is a cut, which today means a plan with frames.
  // Do not test for "not t2va": a plan of the user's own references is all ref2va and does join.
  const joinsTextOnly =
    proposal !== null &&
    projection?.segment_joins === "continuous" &&
    proposal.segments.some(
      (segment, _, segments) =>
        segment.task_mode !== segments[0]!.task_mode ||
        !CONTINUOUS_TASK_MODES.includes(segment.task_mode),
    );
  const updateRow = (index: number, patch: Partial<StoryboardShotDraft>) => {
    const next = rows.map((row, position) =>
      position === index ? { ...row, ...patch } : row,
    );
    actions.setStoryboardRows(next);
  };
  const addRow = () => {
    const last = rows[rows.length - 1];
    const start = last ? last.endMilliseconds : 0;
    const next = [
      ...rows,
      {
        shotId: `shot-${rows.length + 1}`,
        ordinal: rows.length + 1,
        startMilliseconds: start,
        endMilliseconds: start + 5_000,
        text: "",
        hardBoundary: false,
      },
    ];
    actions.setStoryboardRows(next);
  };
  const removeRow = (index: number) => {
    const next = rows
      .filter((_, position) => position !== index)
      .map((row, position) => ({
        ...row,
        ordinal: position + 1,
        shotId: `shot-${position + 1}`,
      }));
    actions.setStoryboardRows(next);
  };
  const loadScriptFromContext = () => {
    const loaded = storyboardScriptFromPrompt(contextPromptText ?? "");
    if (loaded.length === 0) {
      setScriptOutcome({ code: "script_context_empty" });
      return;
    }
    setScript(loaded);
    setScriptOutcome(null);
  };
  const splitScript = () => {
    const result = splitStoryboardScript(script, planning.targetSeconds);
    if (!result.ok) {
      // A script that cannot be read leaves the rows as they are.
      setScriptOutcome({ code: result.code });
      return;
    }
    actions.setStoryboardRows(result.rows);
    setScriptOutcome({
      code:
        result.timing === "timed" ? "script_split_timed" : "script_split_even",
      count: result.rows.length,
    });
  };
  return (
    <section
      aria-label={text.sequence.title}
      data-h3-nle-planning-status={planning.status}
    >
      <h4>{text.sequence.title}</h4>
      <div className="h3-nle-form">
        <div className="h3-plan-fields h3-field-group h3-form-rows">
          <label className="h3-plan-field h3-field-row">
            <span>{targetLabel ?? text.sequence.target}</span>
            <input
              type="number"
              min={4}
              max={60}
              step={1}
              value={planning.targetSeconds}
              data-h3-nle-control="planning.target_seconds"
              disabled={!enabled || busy}
              onChange={(event) =>
                actions.setTargetSeconds(
                  clampTargetSeconds(Number(event.currentTarget.value)),
                )
              }
            />
          </label>
          <label className="h3-plan-field h3-field-row">
            <span>{text.sequence.policy}</span>
            <select
              value={planning.policy}
              data-h3-nle-control="planning.policy"
              disabled={!enabled || busy}
              onChange={(event) =>
                actions.setPolicy(
                  event.currentTarget.value as SegmentationPolicy,
                )
              }
            >
              {POLICIES.map((policy) => (
                <option key={policy} value={policy}>
                  {text.sequence.policies[policy]}
                </option>
              ))}
            </select>
          </label>
          <label className="h3-plan-field h3-field-row">
            <span>{text.sequence.joins}</span>
            <select
              value={segmentJoins}
              data-h3-nle-control="planning.segment_joins"
              disabled={
                !enabled || busy || actions.setSegmentJoins === undefined
              }
              onChange={(event) =>
                actions.setSegmentJoins?.(
                  event.currentTarget.value as SegmentJoins,
                )
              }
            >
              {SEGMENT_JOINS.map((value) => (
                <option
                  key={value}
                  value={value}
                  disabled={
                    value === "continuous" && continuationUnavailable !== null
                  }
                >
                  {text.sequence.joinOptions[value]}
                </option>
              ))}
            </select>
          </label>
          {/* The hint sits under the one control it explains, inside the same group. */}
          <p
            className="h3-hint"
            lang={locale}
            data-h3-nle-status="planning-joins"
          >
            {text.sequence.joinsHint}
          </p>
          {actions.setOpeningVideo !== undefined ? (
            <>
              <label className="h3-plan-field h3-field-row">
                <span>{text.sequence.openingVideo}</span>
                <select
                  value={
                    chooseAgain
                      ? CHOOSE_VIDEO_AGAIN
                      : openingVideoBlocked === null
                        ? openingVideo
                        : ""
                  }
                  data-h3-nle-control="planning.opening_video"
                  disabled={!enabled || busy || openingVideoBlocked !== null}
                  onChange={(event) =>
                    actions.setOpeningVideo?.(event.currentTarget.value)
                  }
                >
                  {chooseAgain ? (
                    <option value={CHOOSE_VIDEO_AGAIN} disabled>
                      {text.sequence.openingVideoChooseAgain}
                    </option>
                  ) : null}
                  <option value="">{text.sequence.openingVideoNone}</option>
                  {videoSources.map((source) => (
                    <option key={source.node_id} value={source.node_id}>
                      {source.label}
                    </option>
                  ))}
                  {/* A chosen node that left the canvas stays visible as chosen. */}
                  {openingVideo !== "" &&
                  !videoSources.some(
                    (source) => source.node_id === openingVideo,
                  ) ? (
                    <option value={openingVideo}>#{openingVideo}</option>
                  ) : null}
                </select>
              </label>
              <p
                className="h3-hint"
                lang={locale}
                data-h3-nle-status="planning-opening-video"
                data-code={openingVideoBlocked ?? "offered"}
              >
                {openingVideoBlocked === "mode"
                  ? text.sequence.openingVideoNeedsMode
                  : openingVideoBlocked === "joins"
                    ? text.sequence.openingVideoNeedsJoins
                    : openingVideoBlocked === "source"
                      ? text.sequence.openingVideoNoSource
                      : text.sequence.openingVideoHint}
              </p>
              {usesOpeningVideo ? (
                <p
                  className="h3-hint"
                  lang={locale}
                  data-h3-nle-status="planning-opening-video-crop"
                >
                  {text.sequence.openingVideoCrop}
                </p>
              ) : null}
              {usesOpeningVideo && openingSource !== undefined ? (
                <p
                  className="h3-hint"
                  lang={locale}
                  data-h3-nle-status="planning-opening-video-facts"
                >
                  {fill(text.sequence.openingVideoFacts, {
                    width: openingSource.width,
                    height: openingSource.height,
                    seconds: (
                      openingSource.duration_milliseconds / 1000
                    ).toFixed(1),
                    sound: openingSource.has_sound
                      ? text.sequence.openingVideoSound
                      : text.sequence.openingVideoSilent,
                  })}
                </p>
              ) : null}
              {usesOpeningVideo && contextTaskMode === "t2va" ? (
                <p
                  className="h3-hint"
                  lang={locale}
                  data-h3-nle-status="planning-opening-video-look"
                >
                  {text.sequence.openingVideoReferencePicture}
                </p>
              ) : null}
            </>
          ) : null}
          {offersReferencePicture ? (
            <>
              <label className="h3-plan-field h3-field-row">
                <span>{text.sequence.referencePicture}</span>
                <input
                  type="checkbox"
                  role="switch"
                  checked={referencePicture}
                  data-h3-nle-control="planning.reference_picture"
                  disabled={!enabled || busy}
                  onChange={(event) =>
                    actions.setReferencePicture?.(event.currentTarget.checked)
                  }
                />
              </label>
              <p
                className="h3-hint"
                lang={locale}
                data-h3-nle-status="planning-reference-picture"
              >
                {text.sequence.referencePictureHint}
              </p>
            </>
          ) : null}
          {offersReferenceSubject ? (
            <>
              <label className="h3-plan-field h3-field-row">
                <span>{text.sequence.referenceSubject}</span>
                <input
                  type="text"
                  value={referenceSubject}
                  data-h3-nle-control="planning.reference_subject"
                  disabled={!enabled || busy}
                  onChange={(event) =>
                    actions.setReferenceSubject?.(event.currentTarget.value)
                  }
                />
              </label>
              <p
                className="h3-hint"
                lang={locale}
                data-h3-nle-status="planning-reference-subject"
              >
                {text.sequence.referenceSubjectHint}{" "}
                <span data-h3-nle-status="planning-reference-subject-count">
                  {fill(text.sequence.referenceSubjectCount, {
                    used: Array.from(referenceSubject).length,
                    max: MAX_REFERENCE_SUBJECT_CODE_POINTS,
                  })}
                </span>
              </p>
            </>
          ) : null}
        </div>
        {continuationUnavailable !== null ? (
          <Notice
            tone="warn"
            role="status"
            data-h3-nle-status="planning-continuation"
            data-code={continuationUnavailable}
          >
            {fill(text.sequence.continuationUnavailable, {
              reason:
                text.sequence.continuationReasons[continuationUnavailable],
            })}
          </Notice>
        ) : null}
        <NleIconGroup label={text.sequence.planningActions}>
          <NleIconButton
            icon="layers"
            hue="info"
            control="planning.prepare_context"
            label={text.sequence.prepare}
            description={text.sequence.describe.prepare}
            disabled={!enabled || busy || chooseAgain}
            onActivate={() => void actions.prepareContext()}
          />
          <NleIconButton
            icon="table"
            hue="understand"
            control="planning.admit_canonical"
            label={text.sequence.admitCanonical}
            description={text.sequence.describe.admitCanonical}
            disabled={!enabled || busy || projection === null || stale}
            onActivate={() =>
              void actions.admitStoryboard("canonical_optimized_prompt")
            }
          />
          <NleIconButton
            icon="review"
            hue="edit"
            control="planning.review_storyboard"
            label={text.sequence.reviewStoryboard}
            description={text.sequence.describe.reviewStoryboard}
            pressed={planning.storyboardReviewOpen}
            disabled={!enabled || busy || projection === null || stale}
            onActivate={() =>
              actions.openStoryboardReview(!planning.storyboardReviewOpen)
            }
          />
          <NleIconButton
            icon="split"
            hue="audit"
            control="planning.propose"
            label={text.sequence.propose}
            description={text.sequence.describe.propose}
            disabled={
              !enabled ||
              busy ||
              projection === null ||
              projection.admission_id === null ||
              stale
            }
            onActivate={() => void actions.propose()}
          />
          <NleIconButton
            icon="import"
            hue="production"
            control="planning.approve_import"
            label={text.sequence.approveImport}
            description={text.sequence.describe.approveImport}
            disabled={
              !enabled ||
              busy ||
              proposal === null ||
              !proposal.importable ||
              stale
            }
            onActivate={() => void actions.approveAndImportPlan()}
          />
        </NleIconGroup>
        {stale ? (
          <Notice
            tone="danger"
            role="status"
            data-h3-nle-status="planning-stale"
          >
            {text.sequence.stale}
          </Notice>
        ) : null}
        {projection !== null ? (
          // A value the product shows back: an inset plate, label above value, never prose.
          <div className="h3-readout" data-h3-nle-status="planning-context">
            <small className="h3-readout-label">
              {fill(text.sequence.prepared, {
                revision: projection.workspace_revision,
              })}
            </small>{" "}
            <span className="h3-readout-value">
              {fill(text.sequence.sourceAndTarget, {
                source: projection.source_duration_seconds,
                target: projection.target_seconds,
              })}
            </span>
          </div>
        ) : null}
        {planning.storyboardReviewOpen ? (
          <div className="h3-nle-form" data-h3-nle-region="storyboard-review">
            <div className="h3-field-group">
              <label className="h3-field-row" data-h3-row="stack">
                <span>{text.sequence.scriptLabel}</span>
                <textarea
                  value={script}
                  maxLength={STORYBOARD_SCRIPT_MAX_CHARACTERS}
                  data-h3-nle-control="planning.script_text"
                  disabled={busy}
                  onChange={(event) => {
                    setScript(event.currentTarget.value);
                    setScriptOutcome(null);
                  }}
                />
              </label>
              <p className="h3-hint" lang={locale}>
                {text.sequence.scriptHint}
              </p>
            </div>
            <NleIconGroup label={text.sequence.scriptActions}>
              <NleIconButton
                icon="scriptFromContext"
                hue="understand"
                control="planning.script_load_context"
                label={text.sequence.scriptLoadContext}
                description={text.sequence.describe.scriptLoadContext}
                disabled={busy || !contextPromptText}
                onActivate={loadScriptFromContext}
              />
              <NleIconButton
                icon="scriptSplit"
                hue="edit"
                control="planning.script_split"
                label={text.sequence.scriptSplit}
                description={text.sequence.describe.scriptSplit}
                disabled={busy || script.trim().length === 0}
                onActivate={splitScript}
              />
            </NleIconGroup>
            {scriptOutcome !== null ? (
              <Notice
                tone={"count" in scriptOutcome ? "ok" : "danger"}
                role="status"
                data-h3-nle-status="planning-script"
                data-code={scriptOutcome.code}
              >
                {"count" in scriptOutcome
                  ? fill(
                      scriptOutcome.code === "script_split_timed"
                        ? text.sequence.scriptSplitTimed
                        : text.sequence.scriptSplitEven,
                      {
                        count: scriptOutcome.count,
                        target: planning.targetSeconds,
                      },
                    )
                  : text.sequence.scriptErrors[scriptOutcome.code]}
              </Notice>
            ) : null}
            <ol className="h3-nle-storyboard">
              {rows.map((row, index) => (
                <li key={row.shotId} className="h3-field-group">
                  <label className="h3-field-row" data-h3-row="stack">
                    <span>
                      {fill(text.sequence.shotText, { ordinal: row.ordinal })}
                    </span>
                    <input
                      type="text"
                      value={row.text}
                      onChange={(event) =>
                        updateRow(index, { text: event.currentTarget.value })
                      }
                    />
                  </label>
                  <div className="h3-nle-form-row">
                    <label className="h3-field-row">
                      <span>{text.sequence.shotStart}</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={row.startMilliseconds}
                        onChange={(event) =>
                          updateRow(index, {
                            startMilliseconds: Math.max(
                              0,
                              Number(event.currentTarget.value) || 0,
                            ),
                          })
                        }
                      />
                    </label>
                    <label className="h3-field-row">
                      <span>{text.sequence.shotEnd}</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={row.endMilliseconds}
                        onChange={(event) =>
                          updateRow(index, {
                            endMilliseconds: Math.max(
                              1,
                              Number(event.currentTarget.value) || 1,
                            ),
                          })
                        }
                      />
                    </label>
                    <label className="h3-field-row">
                      <span>{text.sequence.hardBoundary}</span>
                      <input
                        type="checkbox"
                        role="switch"
                        checked={row.hardBoundary}
                        onChange={(event) =>
                          updateRow(index, {
                            hardBoundary: event.currentTarget.checked,
                          })
                        }
                      />
                    </label>
                    <button type="button" onClick={() => removeRow(index)}>
                      {fill(text.sequence.removeRow, { ordinal: row.ordinal })}
                    </button>
                  </div>
                </li>
              ))}
            </ol>
            <NleIconGroup label={text.sequence.reviewActions}>
              <NleIconButton
                icon="add"
                hue="info"
                control="planning.add_row"
                label={text.sequence.addRow}
                description={text.sequence.describe.addRow}
                disabled={rows.length >= 32}
                onActivate={addRow}
              />
              <NleIconButton
                icon="reviewed"
                hue="edit"
                control="planning.admit_reviewed"
                label={text.sequence.admitReviewed}
                description={text.sequence.describe.admitReviewed}
                disabled={
                  busy ||
                  rows.length === 0 ||
                  rows.some(
                    (row) =>
                      row.text.length === 0 ||
                      row.endMilliseconds <= row.startMilliseconds,
                  )
                }
                onActivate={() =>
                  void actions.admitStoryboard("user_reviewed_typed_rows")
                }
              />
            </NleIconGroup>
          </div>
        ) : null}
        {proposal !== null ? (
          <div
            data-h3-nle-region="proposal"
            data-h3-nle-proposal={proposal.proposal_id}
          >
            <h5 className="h3-text-heading">
              {fill(text.sequence.proposal, {
                count: proposal.segments.length,
              })}
            </h5>
            <ol className="h3-seg-list">
              {proposal.segments.map((segment, index) => {
                const boundary = index > 0 ? boundaries[index - 1] : undefined;
                const switched =
                  boundary !== undefined &&
                  switchedBoundaries.includes(boundary.milliseconds);
                const previous = segment.ordinal - 1;
                // The same scene twice is said once: an exact match with the segment above.
                const before =
                  index > 0 ? proposal.segments[index - 1] : undefined;
                const samePrevious =
                  before !== undefined &&
                  before.local_prompt === segment.local_prompt
                    ? before.ordinal
                    : undefined;
                return (
                  <Fragment key={segment.segment_id}>
                    {/* IMPORTANT: the join belongs to the boundary above this segment, so its
                        strip is a sibling between the two cards, never a child of either, and
                        holds the button that switches that boundary. `role="presentation"` keeps
                        the list counting segments only. */}
                    {boundary !== undefined ? (
                      <li
                        role="presentation"
                        className="h3-seg-join"
                        data-h3-nle-join={boundary.joinPolicy}
                        data-h3-nle-join-switched={String(switched)}
                      >
                        <JoinMark
                          kind={
                            boundary.joinPolicy === "continuation_v1"
                              ? "joined"
                              : "cut"
                          }
                        />
                        <small>
                          {fill(
                            boundary.joinPolicy === "continuation_v1"
                              ? text.sequence.boundaryJoin
                              : switched
                                ? text.sequence.boundarySwitched
                                : text.sequence.boundaryCut,
                            { previous },
                          )}
                        </small>
                        {/* Only a continuous boundary, or one the user switched, can be switched:
                            the planner joins inside a shot and never across a shot change. */}
                        {actions.switchJoinBoundary !== undefined &&
                        (boundary.joinPolicy === "continuation_v1" ||
                          switched) ? (
                          <button
                            type="button"
                            data-h3-nle-control="planning.switch_join"
                            aria-label={fill(
                              switched
                                ? text.sequence.restoreJoinLabel
                                : text.sequence.switchToCutLabel,
                              { previous, ordinal: segment.ordinal },
                            )}
                            disabled={!enabled || busy || stale}
                            onClick={() =>
                              void actions.switchJoinBoundary?.(
                                boundary.milliseconds,
                              )
                            }
                          >
                            {switched
                              ? text.sequence.restoreJoin
                              : text.sequence.switchToCut}
                          </button>
                        ) : null}
                      </li>
                    ) : null}
                    <li
                      className="h3-seg-card"
                      data-h3-nle-segment={segment.segment_id}
                    >
                      <span className="h3-seg-title">
                        {fill(text.sequence.proposalSegment, {
                          ordinal: segment.ordinal,
                          mode: plainReason(
                            locale,
                            "taskMode",
                            segment.task_mode,
                          ),
                          seconds: segment.duration_seconds,
                        })}
                      </span>
                      {index === 0 &&
                      segment.join_policy === "continuation_v1" ? (
                        <div data-h3-nle-status="planning-opening-segment">
                          <small lang={locale}>
                            {text.sequence.openingVideoSegment}
                          </small>
                          <p className="h3-hint" lang={locale}>
                            {text.sequence.openingVideoSpeech}
                          </p>
                        </div>
                      ) : null}
                      <NleProposalPrompt
                        locale={locale}
                        prompt={segment.local_prompt}
                        samePrevious={samePrevious}
                      />
                    </li>
                  </Fragment>
                );
              })}
            </ol>
            {joinsTextOnly ? (
              <Notice tone="info" data-h3-nle-status="planning-joins-mode">
                {text.sequence.joinsTextOnly}
              </Notice>
            ) : null}
            {proposal.blocker_codes.length > 0 ? (
              <PlainCodeList
                tone="danger"
                label={text.sequence.blockers}
                locale={locale}
                codes={proposal.blocker_codes}
                // The join to the user's video has no switch, so its remedy is another one.
                sentenceCode={(code) =>
                  code === "continuation_head_not_quiet" &&
                  openingSource !== undefined
                    ? "continuation_head_not_quiet_opening"
                    : code
                }
                status="proposal-blockers"
              />
            ) : null}
            {proposal.start_hold_codes.length > 0 ? (
              <div className="h3-text-section">
                <h5 className="h3-text-heading">{text.sequence.holds}</h5>
                <PlainCodeList
                  tone="info"
                  locale={locale}
                  codes={proposal.start_hold_codes}
                  status="proposal-holds"
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {planning.plan !== null ? (
          <Notice
            tone="ok"
            data-h3-nle-status="plan"
            data-h3-nle-plan={planning.plan.plan_fingerprint}
          >
            {fill(text.sequence.imported, {
              count: planning.plan.segment_ids.length,
            })}
          </Notice>
        ) : null}
        {planning.projection?.proposal?.execution?.card != null ? (
          <p
            className="h3-nle-note"
            role="status"
            data-h3-nle-status="planning-reference-card"
            data-code={planning.projection.proposal.execution.card.state}
          >
            {planning.projection.proposal.execution.card.state === "ready"
              ? text.sequence.referenceCard.ready
              : text.sequence.referenceCard.pending}
          </p>
        ) : null}
        {(planning.referenceRouteNotice ?? null) !== null ? (
          <p
            className="h3-nle-note"
            role="status"
            data-h3-nle-status="planning-reference-route"
            data-code={planning.referenceRouteNotice}
          >
            {plainReason(
              locale,
              "planning",
              `reference_route_${planning.referenceRouteNotice}`,
            )}
          </p>
        ) : null}
        {planning.error !== null ? (
          <>
            <Notice
              tone="danger"
              role="status"
              data-h3-nle-status="planning-error"
              data-code={planning.error}
            >
              {plainReason(locale, "planning", planning.error)}
            </Notice>
            {/* Without a visible Context the action does nothing, so it is not offered. */}
            {planning.error === "planning_requires_empty_project" && enabled ? (
              <NleIconGroup label={text.sequence.planningActions}>
                <NleIconButton
                  icon="project"
                  hue="production"
                  control="planning.create_project"
                  label={text.sequence.createPlannedProject}
                  description={text.sequence.describe.createPlannedProject}
                  disabled={false}
                  onActivate={() => void actions.createPlannedProject()}
                />
              </NleIconGroup>
            ) : null}
          </>
        ) : null}
        <NleReadinessSummary
          locale={locale}
          planning={planning}
          readiness={readiness}
          workspaceFingerprint={workspaceFingerprint}
          actions={actions}
        />
      </div>
    </section>
  );
}

/**
 * the readiness request and its state, shared by Production's planning section and the
 * editor's Sequence tab. The request needs an accepted plan bound to the current Production
 * workspace, whichever surface asks.
 */
export function NleReadinessSummary({
  locale,
  planning,
  readiness,
  workspaceFingerprint,
  actions,
}: {
  locale: Locale;
  planning: NleWorkspaceState["planning"];
  readiness: NleWorkspaceState["readiness"];
  workspaceFingerprint: string | undefined;
  actions: NleWorkspaceBinding["actions"];
}) {
  const text = nleCopy(locale);
  const stale =
    planning.boundWorkspaceFingerprint !== null &&
    planning.boundWorkspaceFingerprint !== workspaceFingerprint;
  // A plan with a continuous join on a host whose readiness found continuation missing: Start
  // keeps its gate and the server refuses it, so the remedy is said here, before generation.
  const continuation = readiness.readiness?.qualification?.continuation;
  const continuationRemedy =
    continuation !== undefined &&
    continuation.reason !== null &&
    readiness.boundPlanFingerprint === planning.plan?.plan_fingerprint &&
    continuousJoinSuccessors(planning.plan, planning.projection).size > 0
      ? continuation.reason
      : null;
  const generated = actions.planAlreadyGenerated?.() === true;
  return (
    <>
      <NleIconGroup label={text.sequence.readinessActions}>
        <NleIconButton
          icon="readiness"
          hue="ok"
          control="readiness.request"
          label={text.sequence.readiness}
          description={text.sequence.describe.readiness}
          disabled={
            readiness.status === "requesting" ||
            planning.plan === null ||
            stale ||
            generated
          }
          onActivate={() => void actions.requestReadiness()}
        />
        <span
          className="h3-nle-chip"
          data-tone={tone(readiness.status)}
          data-h3-nle-status="readiness"
          data-state={readiness.status}
        >
          {text.sequence.readinessState[readiness.status]}
        </span>
      </NleIconGroup>
      {generated ? (
        <Notice tone="info" role="status" data-h3-nle-status="plan-generated">
          {plainReason(locale, "readiness", "generation_authority_closed")}
        </Notice>
      ) : null}
      {!generated &&
      readiness.readiness !== null &&
      readiness.status === "held" ? (
        <p
          className="h3-text"
          data-h3-nle-status="readiness-reason"
          data-code={readiness.readiness.reason}
        >
          {plainReason(locale, "readiness", readiness.readiness.reason)}
        </p>
      ) : null}
      {continuationRemedy !== null ? (
        <Notice
          tone="danger"
          role="status"
          data-h3-nle-status="readiness-continuation"
          data-code={continuationRemedy}
        >
          {fill(text.sequence.continuationRemedy, {
            reason: text.sequence.continuationReasons[continuationRemedy],
          })}
        </Notice>
      ) : null}
    </>
  );
}

/** Plain sentences for proposal codes; the codes stay on the element for diagnostics. */
function PlainCodeList({
  tone,
  label,
  locale,
  codes,
  status,
  sentenceCode = (code) => code,
}: {
  tone: NoticeTone;
  /** Left out where a section heading above the notice already names the list. */
  label?: string;
  locale: Locale;
  codes: readonly string[];
  status: string;
  /** Which sentence says a code here, where a plan needs another one than usual. */
  sentenceCode?: (code: string) => string;
}) {
  return (
    <Notice
      tone={tone}
      data-h3-nle-status={status}
      data-codes={codes.join(" ")}
    >
      {label !== undefined ? <strong>{label}</strong> : null}
      <ul>
        {[
          ...new Set(
            codes.map((code) =>
              plainReason(locale, "proposal", sentenceCode(code)),
            ),
          ),
        ].map((sentence) => (
          <li key={sentence}>{sentence}</li>
        ))}
      </ul>
    </Notice>
  );
}
