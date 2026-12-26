//  sequence pane: the M26 whole-video planning flow (prepare → admit → propose →
// approve/import), the readiness gate, the managed serial start with the B1
// leave/return controls, and the assembly actions. Every button is one explicit
// accepted action; mount, remount and polling never plan, qualify, queue or assemble.

import { useEffect, useRef, useState } from "react";
import {
  emptySequenceDiagnostics,
  sequenceDiagnosticFailure,
} from "../../host/managedSequenceDiagnostics";

import type { ProductionViewState } from "../ProductionWorkbench";
import type { AssemblyOutputProfileId } from "../../contracts/productionWorkbenchCodec";
import { sidebarCopy, type Locale } from "../../i18n/catalog";
import {
  MODEL_GROUPS,
  type ManagedGenerationDecision,
} from "../../host/templateAcceleration";
import { plainReason } from "../plainReasons";
import {
  liveContinuousJoins,
  sequenceHasEnded,
  sequenceRowsAreCurrent,
  type NleWorkspaceState,
} from "../../state/nleWorkspaceState";
import { fill, nleCopy } from "./nleCopy";
import { NleReplaceQuestion } from "./NleReplaceQuestion";
import type { NleWorkspaceBinding } from "./nleWorkspaceBinding";
import { NleReadinessSummary } from "./NlePlanningSection";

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
    state === "workflow_not_current" ||
    state.startsWith("recovery") ||
    state.startsWith("current_segment")
  )
    return "warn";
  if (state === "idle") return "idle";
  return "info";
}

export function NleSequencePanel({
  binding,
}: {
  binding: NleWorkspaceBinding;
}) {
  const { locale, state, production, contextAvailable, actions } = binding;
  const text = nleCopy(locale);
  const productionProjection =
    "projection" in production ? production.projection : undefined;
  // Each boundary's join, read from the live plan's own receipts. A plan without a continuous join
  // shows no boundary rows, so a cut-only sequence reads exactly as it did before joins existed.
  const joins = liveContinuousJoins(
    state.planning,
    productionProjection?.workspaceFingerprint,
  );
  // planning happens in Production only. The editor's Sequence tab keeps every run control
  // and the readiness request, under one heading, and says where planning lives.
  return (
    <div className="h3-nle-inspector" data-h3-nle-region="sequence">
      <h4>{text.sequence.title}</h4>
      <p className="h3-nle-note" data-h3-nle-status="planning-location">
        {text.sequence.planningLocation}
      </p>
      {productionProjection === undefined ? (
        <p className="h3-nle-note" data-h3-nle-status="sequence-production">
          {text.sequence.productionUnavailable}
        </p>
      ) : null}
      {!contextAvailable ? (
        <p className="h3-nle-note" data-h3-nle-status="sequence-context">
          {text.sequence.contextUnavailable}
        </p>
      ) : null}
      <NleReadinessSummary
        locale={locale}
        planning={state.planning}
        readiness={state.readiness}
        workspaceFingerprint={productionProjection?.workspaceFingerprint}
        actions={actions}
      />
      <SequenceSection
        locale={locale}
        sequence={state.sequence}
        readiness={state.readiness}
        actions={actions}
        startable={actions.sequenceStartable()}
      />
      {state.sequence.ui === "finished" &&
      state.planning.projection?.opening_source !== undefined ? (
        <p className="h3-nle-note" data-h3-nle-status="sequence-opening-video">
          {text.sequence.openingVideoNotInFilm}
        </p>
      ) : null}
      {productionProjection !== undefined ? (
        <ol
          className="h3-nle-slots"
          aria-label={text.sequence.segmentDurations}
        >
          {productionProjection.segments.map((segment, index) => (
            <li key={segment.segmentId} className="h3-readout">
              {fill(text.sequence.segmentDuration, {
                ordinal: segment.ordinal,
                requested: segment.duration.requestedMilliseconds / 1000,
                delivered: segment.duration.deliveredMilliseconds / 1000,
                frames: segment.duration.frameCount,
              })}
              {joins.size > 0 && index > 0 ? (
                <small
                  data-h3-nle-join={
                    joins.has(segment.segmentId) ? "continuation_v1" : "cut"
                  }
                >
                  {fill(
                    joins.has(segment.segmentId)
                      ? text.sequence.boundaryJoin
                      : text.sequence.boundaryCut,
                    { previous: segment.ordinal - 1 },
                  )}
                </small>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
      <AssemblySection
        locale={locale}
        production={production}
        actions={actions}
        mediaTools={binding.mediaTools}
      />
    </div>
  );
}

function SequenceSection({
  locale,
  sequence,
  readiness,
  actions,
  startable,
}: {
  locale: Locale;
  sequence: NleWorkspaceState["sequence"];
  readiness: NleWorkspaceState["readiness"];
  actions: NleWorkspaceBinding["actions"];
  startable: boolean;
}) {
  const text = nleCopy(locale);
  const ui = sequence.ui;
  const pointer = actions.recoveryPointerPresent();
  const diagnostic = sequence.diagnostics ?? emptySequenceDiagnostics();
  const asking = sequence.replaceQuestion === true;
  const asker = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    // The buttons are disabled while the question is open, so focus returns once it closed.
    if (asking) return;
    asker.current?.focus();
    asker.current = null;
  }, [asking]);
  return (
    <section
      aria-label={text.sequence.state[ui]}
      data-h3-nle-sequence-ui={ui}
      data-h3-nle-parent-state={diagnostic.parentState ?? "null"}
      data-h3-nle-active-child-ordinal={diagnostic.activeChildOrdinal ?? "null"}
      data-h3-nle-gate-child-ordinal={diagnostic.gate.childOrdinal ?? "null"}
      data-h3-nle-gate-artifact-recorded={String(
        diagnostic.gate.artifactRecorded,
      )}
      data-h3-nle-gate-terminal-kind-known={String(
        diagnostic.gate.terminalKindKnown,
      )}
      data-h3-nle-gate-terminal-fingerprint-present={String(
        diagnostic.gate.terminalFingerprintPresent,
      )}
      data-h3-nle-gate-released={String(diagnostic.gate.released)}
      data-h3-nle-gate-parent-terminal-recorded={String(
        diagnostic.gate.parentTerminalRecorded,
      )}
      data-h3-nle-successor-ordinal={diagnostic.successor.ordinal ?? "null"}
      data-h3-nle-successor-prepared={String(diagnostic.successor.prepared)}
      data-h3-nle-failure-code={
        sequenceDiagnosticFailure(sequence.failure) ?? "null"
      }
      data-h3-nle-ui-state={ui}
      data-h3-nle-failure-origin={diagnostic.failureAttribution.origin}
      data-h3-nle-failure-boundary={diagnostic.failureAttribution.boundary}
      data-h3-nle-failure-managed-action={
        diagnostic.failureAttribution.managedAction
      }
      data-h3-nle-failure-http-status-class={
        diagnostic.failureAttribution.httpStatusClass
      }
    >
      <div className="h3-nle-form">
        {asking ? (
          <NleReplaceQuestion
            text={text.sequence.replaceQuestion}
            onAnswer={actions.answerReplaceQuestion}
          />
        ) : null}
        <div className="h3-nle-actions">
          <span
            className="h3-nle-chip"
            data-tone={tone(ui)}
            data-h3-nle-status="sequence"
            data-state={ui}
            role="status"
            aria-live="polite"
          >
            {text.sequence.state[ui]}
          </span>
          {sequence.failure !== null ? (
            <span
              className="h3-nle-danger"
              data-h3-nle-status="sequence-failure"
              data-code={sequence.failure}
            >
              {plainReason(locale, "sequence", sequence.failure).replace(
                "{node}",
                sequence.failureNode ?? "",
              )}
            </span>
          ) : null}
        </div>
        <FastGenerationLine
          locale={locale}
          decision={sequence.fastGeneration}
        />
        <div className="h3-nle-actions">
          <button
            type="button"
            data-h3-nle-control="sequence.start"
            disabled={!startable || readiness.status !== "ready"}
            onClick={(event) => {
              asker.current = event.currentTarget;
              void actions.startSequence();
            }}
          >
            {text.sequence.start}
          </button>
          <button
            type="button"
            data-h3-nle-control="sequence.detach"
            title={text.sequence.detachHint}
            disabled={ui !== "detach_ready" || sequence.busy}
            onClick={() => void actions.detachSequence()}
          >
            {text.sequence.detach}
          </button>
          <button
            type="button"
            data-h3-nle-control="sequence.reattach"
            disabled={
              sequence.busy ||
              !pointer ||
              ui === "attached_current_child" ||
              ui === "detach_ready" ||
              ui === "workflow_not_current" ||
              ui === "starting"
            }
            onClick={() => void actions.reattachSequence()}
          >
            {text.sequence.reattach}
          </button>
          <button
            type="button"
            data-h3-nle-control="sequence.resume"
            disabled={
              (ui !== "resume_ready" && ui !== "workflow_not_current") ||
              sequence.busy
            }
            onClick={(event) => {
              asker.current = event.currentTarget;
              void actions.resumeSequence();
            }}
          >
            {text.sequence.resume}
          </button>
          <button
            type="button"
            data-h3-nle-control="sequence.cancel"
            disabled={
              sequence.busy ||
              ui === "idle" ||
              sequenceHasEnded(ui) ||
              ui === "recovery_unavailable_or_expired"
            }
            onClick={() => void actions.cancelSequence()}
          >
            {text.sequence.cancel}
          </button>
          <button
            type="button"
            data-h3-nle-control="sequence.refresh"
            disabled={sequence.busy || !pointer}
            onClick={() => void actions.refreshSequence()}
          >
            {text.sequence.refresh}
          </button>
        </div>
        {ui === "detach_ready" ||
        ui === "safe_to_leave" ||
        ui === "detaching" ? (
          <p className="h3-nle-note" data-h3-nle-status="detach-hint">
            {text.sequence.detachHint}
          </p>
        ) : null}
        {ui === "safe_to_leave" &&
        sequence.recoveryExpiresAtEpochMs !== null ? (
          <p
            className="h3-nle-note"
            role="status"
            data-h3-nle-status="recovery-deadline"
          >
            {fill(text.sequence.recoveryDeadline, {
              deadline: new Date(
                sequence.recoveryExpiresAtEpochMs,
              ).toISOString(),
            })}
          </p>
        ) : null}
        {ui === "workflow_not_current" ? (
          <p
            className="h3-nle-note"
            role="status"
            data-h3-nle-status="workflow-hold"
          >
            {text.sequence.workflowHold}
          </p>
        ) : null}
        {pointer && ui === "idle" ? (
          <p className="h3-nle-note" data-h3-nle-status="recovery-pointer">
            {text.sequence.recoveryPointer}
          </p>
        ) : null}
        {/* The rows are the last the server returned. Only the note is drawn from `ui`, never a row. */}
        {sequence.projection !== null &&
        !sequenceRowsAreCurrent(
          ui,
          sequence.projection,
          sequence.lastReadFailed,
        ) ? (
          <p
            className="h3-nle-note"
            role="status"
            data-h3-nle-status="rows-not-current"
          >
            {text.sequence.rowsNotCurrent}
          </p>
        ) : null}
        {sequence.projection !== null ? (
          <ol
            className="h3-nle-slots"
            data-h3-nle-parent={sequence.projection.parentSequenceId}
            data-h3-nle-parent-state={sequence.projection.state}
          >
            {sequence.projection.slots.map((slot) => (
              <li
                key={slot.segmentId}
                className="h3-seg-card"
                data-state={slot.state}
                data-h3-nle-segment={slot.segmentId}
              >
                <span className="h3-nle-chip" data-tone={tone(slot.state)}>
                  {fill(text.sequence.slot, {
                    ordinal: slot.ordinal,
                    state: plainReason(locale, "slot", slot.state),
                  })}
                </span>
                {/* The boundary before this slot ran as a cut. The reason is the server's own
                    observation, shown as it is and never inferred from the plan or the state. */}
                {slot.degradedJoinReason !== undefined ? (
                  <small data-h3-nle-degraded-join={slot.degradedJoinReason}>
                    {fill(text.sequence.degradedJoin[slot.degradedJoinReason], {
                      previous: slot.ordinal - 1,
                    })}
                  </small>
                ) : null}
                {slot.state === "failed" ? (
                  <button
                    type="button"
                    data-h3-nle-control="sequence.retry_segment"
                    disabled={sequence.busy}
                    onClick={(event) => {
                      asker.current = event.currentTarget;
                      void actions.retrySegment(slot.segmentId);
                    }}
                  >
                    {fill(text.sequence.retrySegment, {
                      ordinal: slot.ordinal,
                    })}
                  </button>
                ) : null}
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    </section>
  );
}

/**
 * What Start decided about fast generation, per model group, in the sidebar's words.
 *
 * IMPORTANT: information only. It renders nothing before a Start has decided, it is not
 * read back as state, and it never feeds `disabled` on any control: a sequence whose fast
 * generation fell back to the standard path still starts, so a line that gated Start would turn a
 * missing optional LoRA into a blocked sequence.
 */
function FastGenerationLine({
  locale,
  decision,
}: {
  locale: Locale;
  decision: ManagedGenerationDecision | null | undefined;
}) {
  if (decision === null || decision === undefined) return null;
  const copy = sidebarCopy(locale).fastGeneration;
  const lines = MODEL_GROUPS.flatMap((group) => {
    const entry = decision.acceleration[group];
    if (entry === undefined) return [];
    const notice = decision.notices[group];
    const kind =
      entry.mode === "lightning"
        ? ("on" as const)
        : notice === undefined
          ? ("off" as const)
          : ("unavailable" as const);
    // A template without the switch runs its own count, which this line does not know.
    const counted = notice !== "fast_generation_unavailable";
    return [
      {
        group,
        kind,
        steps: counted ? entry.steps : undefined,
        text: counted
          ? copy[kind].replace("{steps}", String(entry.steps))
          : copy.unavailableTemplate,
      },
    ];
  });
  const alike = new Set(lines.map((line) => `${line.kind} ${line.steps}`));
  const shown = alike.size === 1 ? lines.slice(0, 1) : lines;
  // The count-free line already says what the template notice would.
  const notices = [...new Set(Object.values(decision.notices))].filter(
    (notice) => notice !== "fast_generation_unavailable",
  );
  return (
    <>
      {shown.map((line) => (
        <p
          key={line.group}
          className="h3-nle-note"
          data-h3-nle-status="fast-generation"
          data-h3-fast-generation={line.kind}
          data-h3-steps={line.steps}
          data-h3-group={shown.length > 1 ? line.group : undefined}
        >
          {shown.length > 1
            ? `${copy.groupName[line.group]} · ${line.text}`
            : line.text}
        </p>
      ))}
      {notices.map((notice) => (
        <p
          key={notice}
          className="h3-nle-note"
          data-h3-nle-status="fast-generation-notice"
          data-code={notice}
        >
          {plainReason(locale, "fastGenerationNotice", notice)}
        </p>
      ))}
    </>
  );
}

function AssemblySection({
  locale,
  production,
  actions,
  mediaTools,
}: {
  locale: Locale;
  production: ProductionViewState;
  actions: NleWorkspaceBinding["actions"];
  mediaTools: NleWorkspaceBinding["mediaTools"];
}) {
  const text = nleCopy(locale);
  const failureCode =
    "projection" in production
      ? production.projection?.assembly.failureCode
      : undefined;
  const refused = mediaTools?.refused;
  const clear = mediaTools?.clear;
  // A projection that says the runtime is not authorized may only predate its start-up. The
  // session re-reads it once, when the status reads ready; an absent projection changes nothing.
  useEffect(() => {
    if (failureCode === undefined) return;
    if (failureCode === "media_runtime_not_authorized") refused?.("assembly");
    else clear?.("assembly");
  }, [failureCode, refused, clear]);
  const [chosenProfile, setChosenProfile] =
    useState<AssemblyOutputProfileId | null>(null);
  const projection =
    "projection" in production ? production.projection : undefined;
  if (projection === undefined) return null;
  const assembly = projection.assembly;
  const allowed = new Set(projection.allowedActions);
  const busy =
    production.status === "pending" || production.status === "loading";
  // Before an assembly starts the user chooses among the offered profiles (the projection's
  // profile is the default); once a job exists the projection's profile is the job's own.
  const choosing =
    assembly.state === "unavailable" && assembly.outputProfiles.length > 1;
  const profile: AssemblyOutputProfileId =
    choosing &&
    chosenProfile !== null &&
    assembly.outputProfiles.some(
      (item) => item.outputProfileId === chosenProfile,
    )
      ? chosenProfile
      : assembly.outputProfileId;
  return (
    <section
      aria-label={text.sequence.assembly}
      data-h3-nle-assembly-state={assembly.state}
    >
      <h4>{text.sequence.assembly}</h4>
      <div className="h3-nle-form">
        <p className="h3-nle-note" data-h3-nle-status="assembly">
          {fill(text.sequence.assemblyState, {
            state: plainReason(locale, "assemblyState", assembly.state),
            completed: assembly.progress.completed,
            total: assembly.progress.total,
          })}
        </p>
        {assembly.failureCode !== null ? (
          <p
            className={
              assembly.state === "failed" ? "h3-nle-danger" : "h3-nle-note"
            }
            data-h3-nle-status="assembly-failure"
            data-code={assembly.failureCode}
            data-detail-code={assembly.failureDetailCode ?? undefined}
          >
            {plainReason(locale, "assembly", assembly.failureCode)}
          </p>
        ) : null}
        {choosing ? (
          <label className="h3-plan-field">
            <span>{text.sequence.assemblyProfileChoice}</span>
            <select
              value={profile}
              data-h3-nle-control="assembly.profile"
              disabled={busy}
              onChange={(event) =>
                setChosenProfile(
                  event.currentTarget.value as AssemblyOutputProfileId,
                )
              }
            >
              {assembly.outputProfiles.map((item) => (
                <option key={item.outputProfileId} value={item.outputProfileId}>
                  {text.sequence.assemblyProfiles[item.outputProfileId]}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <p
          className="h3-nle-note"
          data-h3-nle-status="assembly-profile"
          data-profile={profile}
        >
          {text.sequence.assemblyProfileNotes[profile]}
        </p>
        {assembly.capabilityFingerprint !== null ? (
          <p className="h3-nle-note" data-h3-nle-status="assembly-inputs">
            {fill(text.sequence.assemblyInputs, {
              artifacts: assembly.artifactReceiptFingerprints.length,
              cuts: assembly.cutBoundaryReceiptFingerprints.length,
            })}
          </p>
        ) : null}
        {assembly.receiptFingerprint !== null ? (
          <p
            role="status"
            className="h3-nle-note"
            data-h3-nle-status="assembly-receipt"
          >
            {text.sequence.assemblyReceipt}
          </p>
        ) : null}
        {assembly.seams.length > 0 ? (
          <section aria-label={text.sequence.seams}>
            <ol data-h3-nle-status="assembly-seams">
              {assembly.seams.map((seam) => (
                <li
                  key={seam.boundaryIndex}
                  data-h3-nle-seam-label={seam.label}
                >
                  {fill(text.sequence.seamLine, {
                    index: seam.boundaryIndex + 1,
                    label: text.sequence.seamLabels[seam.label],
                  })}
                </li>
              ))}
            </ol>
          </section>
        ) : null}
        <div className="h3-nle-actions">
          <button
            type="button"
            data-h3-nle-control="assembly.assemble"
            disabled={busy || !allowed.has("assemble_sequence")}
            onClick={() => void actions.assembly("assemble_sequence", profile)}
          >
            {text.sequence.assemble}
          </button>
          <button
            type="button"
            data-h3-nle-control="assembly.cancel"
            disabled={busy || !allowed.has("cancel_assembly")}
            onClick={() => void actions.assembly("cancel_assembly")}
          >
            {text.sequence.cancelAssembly}
          </button>
          <button
            type="button"
            data-h3-nle-control="assembly.retry"
            disabled={busy || !allowed.has("retry_assembly")}
            onClick={() => void actions.assembly("retry_assembly")}
          >
            {text.sequence.retryAssembly}
          </button>
          <button
            type="button"
            data-h3-nle-control="production.refresh"
            disabled={busy}
            onClick={() => void actions.refreshProduction()}
          >
            {text.sequence.refresh}
          </button>
        </div>
      </div>
    </section>
  );
}
