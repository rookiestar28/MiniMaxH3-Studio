// The generated transition's control, and the one place a run is shown. The run removes the very
// cut the control hangs on, so its state stands here whatever clip is selected, or none.
import { useEffect } from "react";

import type {
  CompositionClip,
  PublicCompositionSnapshot,
} from "../../contracts/compositionCodec";
import { clipTransitionDescription } from "../../contracts/clipTransitionText";
import type { Locale } from "../../i18n/catalog";
import {
  type ClipTransitionDraft,
  type ClipTransitionMovement,
  type ClipTransitionState,
} from "../../state/clipTransitionState";
import { PLAIN_REASON_TABLES } from "../plainReasons";
import { clipTransitionCopy } from "./clipTransitionCopy";

export type ClipTransitionActions = Readonly<{
  check(
    leftClipId: string,
    rightClipId: string,
    timelineFingerprint: string,
  ): Promise<void>;
  setDraft(draft: ClipTransitionDraft): void;
  start(
    leftClipId: string,
    rightClipId: string,
    movement: ClipTransitionMovement,
    firstShows: string,
    secondShows: string,
  ): Promise<void>;
  cancel(): void;
  place(): Promise<void>;
}>;

export type ClipTransitionBinding = ClipTransitionActions &
  Readonly<{ state: ClipTransitionState }>;

/** The clip that ends where `right` starts on the main track, both of them enabled videos. */
export function transitionCut(
  snapshot: PublicCompositionSnapshot,
  right: CompositionClip,
): Readonly<{ left: CompositionClip; right: CompositionClip }> | null {
  const video = (clip: CompositionClip) =>
    clip.enabled &&
    snapshot.assets.some(
      (asset) => asset.assetId === clip.assetId && asset.kind === "video",
    );
  const track = snapshot.tracks.find(
    (candidate) => candidate.trackId === right.trackId,
  );
  if (track?.kind !== "primary_video" || !video(right)) return null;
  const left = snapshot.clips.find(
    (clip) =>
      clip.clipId !== right.clipId &&
      clip.trackId === right.trackId &&
      clip.startFrame + clip.durationFrames === right.startFrame &&
      video(clip),
  );
  return left === undefined ? null : { left, right };
}

function refusalSentence(locale: Locale, code: string | null): string {
  const copy = clipTransitionCopy[locale];
  if (code !== null && Object.hasOwn(copy.refusals, code))
    return copy.refusals[code as keyof typeof copy.refusals];
  // The reader of a user's own video names its refusals as the start of a longer video does.
  const reader = PLAIN_REASON_TABLES[locale].planning.codes;
  return code !== null && Object.hasOwn(reader, code)
    ? reader[code]!
    : copy.endings.refused;
}

function RunStatus({
  locale,
  transition,
}: {
  locale: Locale;
  transition: ClipTransitionBinding;
}) {
  const copy = clipTransitionCopy[locale];
  const { phase } = transition.state;
  if (phase.kind === "idle") return null;
  const sentence =
    phase.kind === "preparing"
      ? copy.states.preparing
      : phase.kind === "running"
        ? phase.attempt === 1
          ? copy.states.runningFirst
          : copy.states.runningSecond
        : phase.kind === "placing"
          ? copy.states.placing
          : phase.kind === "placed"
            ? phase.connects
              ? copy.states.placed
              : copy.states.placedWeak
            : phase.kind === "not_placed"
              ? copy.notPlaced[phase.reason]
              : phase.kind === "no_room"
                ? copy.states.noRoom
                : phase.reason === "refused"
                  ? refusalSentence(locale, phase.refusal)
                  : copy.endings[phase.reason];
  const retained =
    (phase.kind === "placed" || phase.kind === "not_placed") &&
    phase.retained !== "off"
      ? copy.retained[phase.retained]
      : null;
  return (
    <div data-h3-nle-status="clip-transition-run" data-code={phase.kind}>
      <p className="h3-nle-note" role="status" lang={locale}>
        {sentence}
        {retained === null ? null : ` ${retained}`}
      </p>
      {phase.kind === "preparing" ? (
        <button
          type="button"
          data-h3-nle-control="transition.cancel"
          onClick={() => transition.cancel()}
        >
          {copy.cancel}
        </button>
      ) : null}
      {phase.kind === "no_room" ? (
        <button
          type="button"
          data-h3-nle-control="transition.place"
          onClick={() => void transition.place()}
        >
          {copy.placeIt}
        </button>
      ) : null}
    </div>
  );
}

function StartForm({
  locale,
  snapshot,
  cut,
  busy,
  transition,
}: {
  locale: Locale;
  snapshot: PublicCompositionSnapshot;
  cut: NonNullable<ReturnType<typeof transitionCut>>;
  busy: boolean;
  transition: ClipTransitionBinding;
}) {
  const copy = clipTransitionCopy[locale];
  const { left, right } = cut;
  const fingerprint = snapshot.timelineFingerprint;
  const { check: ask } = transition;
  const { check, draft: typed, phase } = transition.state;
  const result =
    check !== null &&
    check.leftClipId === left.clipId &&
    check.rightClipId === right.clipId &&
    check.timelineFingerprint === fingerprint
      ? check.result
      : null;
  // Asked on mount, for a new cut or timeline, and whenever the session has dropped its answer.
  // The session holds back a repeat, so only `preparing` and `placing` are left out here.
  const unanswered = result === null;
  const quiet = phase.kind !== "preparing" && phase.kind !== "placing";
  useEffect(() => {
    if (quiet) void ask(left.clipId, right.clipId, fingerprint);
  }, [ask, left.clipId, right.clipId, fingerprint, unanswered, quiet]);
  const draft: ClipTransitionDraft =
    typed?.rightClipId === right.clipId
      ? typed
      : {
          rightClipId: right.clipId,
          movement: null,
          firstShows: "",
          secondShows: "",
        };
  const movement: ClipTransitionMovement =
    draft.movement ??
    (left.assetId === right.assetId ? "keep_going" : "whip_pan");
  const described =
    clipTransitionDescription(draft.firstShows) !== null &&
    clipTransitionDescription(draft.secondShows) !== null;
  // IMPORTANT: `quiet` keeps a start out while a video is being placed: it would be dropped.
  const ready =
    result?.kind === "eligible" &&
    !busy &&
    quiet &&
    (movement === "keep_going" || described);
  const edit = (change: Partial<ClipTransitionDraft>) =>
    transition.setDraft({ ...draft, ...change });

  const notes: string[] = [];
  if (result?.kind === "eligible") {
    const answer = result.answer;
    const size = (sentence: string) =>
      sentence
        .replace("{width}", String(answer.width))
        .replace("{height}", String(answer.height));
    notes.push(copy.notes.length, copy.notes.moves);
    if (answer.removesTransition) notes.push(copy.notes.removesTransition);
    if (answer.removesFadeIn || answer.removesFadeOut)
      notes.push(copy.notes.removesFade);
    if (answer.lockedTracksAfter.length > 0)
      notes.push(copy.notes.lockedTracks);
    notes.push(size(answer.smaller ? copy.notes.softer : copy.notes.size));
    notes.push(copy.notes.twoGenerations, copy.notes.oneVideo);
    if (answer.other !== "none") notes.push(copy.notes.givesUpOther);
  }

  return (
    <div className="h3-form-rows">
      <label className="h3-field-row">
        <span>{copy.movement}</span>
        <select
          value={movement}
          data-h3-nle-control="transition.movement"
          onChange={(event) =>
            edit({
              movement: event.currentTarget.value as ClipTransitionMovement,
            })
          }
        >
          <option value="whip_pan">{copy.whipPan}</option>
          <option value="keep_going">{copy.keepGoing}</option>
        </select>
      </label>
      {movement === "whip_pan" ? (
        <>
          {(
            [
              ["firstShows", copy.firstShows, copy.firstExample],
              ["secondShows", copy.secondShows, copy.secondExample],
            ] as const
          ).map(([field, label, example]) => (
            <label key={field} className="h3-field-row" data-h3-row="stack">
              <span>{label}</span>
              <input
                type="text"
                value={draft[field]}
                placeholder={example}
                data-h3-nle-control={`transition.${field}`}
                onChange={(event) =>
                  edit({ [field]: event.currentTarget.value })
                }
              />
            </label>
          ))}
          <p className="h3-hint" lang={locale}>
            {copy.textLimit}
          </p>
        </>
      ) : null}
      {result?.kind === "refused" ? (
        <p
          className="h3-nle-note"
          role="status"
          lang={locale}
          data-h3-nle-status="clip-transition-refused"
          data-code={result.code}
        >
          {refusalSentence(locale, result.code)}
        </p>
      ) : null}
      {notes.length > 0 ? (
        <ul
          className="h3-hint"
          lang={locale}
          data-h3-nle-status="clip-transition-notes"
        >
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        data-h3-nle-control="transition.generate"
        disabled={!ready}
        onClick={() =>
          void transition.start(
            left.clipId,
            right.clipId,
            movement,
            draft.firstShows,
            draft.secondShows,
          )
        }
      >
        {copy.button}
      </button>
    </div>
  );
}

export function ClipTransitionPanel({
  locale,
  snapshot,
  clip,
  busy,
  transition,
}: {
  locale: Locale;
  snapshot: PublicCompositionSnapshot;
  // The selected clip, if any: the control offers the cut at its left.
  clip: CompositionClip | undefined;
  busy: boolean;
  transition: ClipTransitionBinding;
}) {
  const copy = clipTransitionCopy[locale];
  const cut = clip === undefined ? null : transitionCut(snapshot, clip);
  // IMPORTANT: a run belongs to the editor it was started in. Shown in another, "the transition is
  // on the timeline" stands in a project that has none, and Place it acts on the other one.
  const running =
    transition.state.phase.kind !== "idle" &&
    transition.state.editorHandle === snapshot.workspaceHandle;
  // A start that was not accepted is said in the editor it was pressed in.
  const { refusedStart } = transition.state;
  const notStarted =
    refusedStart && refusedStart.editorHandle === snapshot.workspaceHandle
      ? refusedStart
      : null;
  if (cut === null && !running && notStarted === null) return null;
  return (
    <section aria-label={copy.heading} data-h3-nle-section="clip-transition">
      <h4 className="h3-nle-inspector-bar">{copy.heading}</h4>
      {running ? <RunStatus locale={locale} transition={transition} /> : null}
      {notStarted === null ? null : (
        <p
          className="h3-nle-note"
          role="status"
          lang={locale}
          data-h3-nle-status="clip-transition-not-started"
          data-code={notStarted.reason}
        >
          {copy.states.notStarted}{" "}
          {notStarted.reason === "refused"
            ? refusalSentence(locale, notStarted.refusal)
            : copy.endings[notStarted.reason]}
        </p>
      )}
      {cut === null ? null : (
        <StartForm
          key={cut.right.clipId}
          locale={locale}
          snapshot={snapshot}
          cut={cut}
          busy={busy}
          transition={transition}
        />
      )}
    </section>
  );
}
