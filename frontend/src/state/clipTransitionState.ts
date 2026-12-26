// The one generated transition of this editor session: where its run stands, and what the user
// typed. It lives in the session, not in a clip: the run removes the very cut its control hangs on,
// and the user may select, move or delete clips while it runs.

import type {
  ClipTransitionRetained,
  ClipTransitionWireAnswer,
} from "../contracts/clipTransitionCodec";

export type ClipTransitionEligible = Extract<
  ClipTransitionWireAnswer,
  { outcome: "eligible" }
>;

export type ClipTransitionMovement = "whip_pan" | "keep_going";

/** Why a finished video was not put on the timeline. It is in the list of videos all the same. */
export type ClipTransitionNotPlaced =
  "cut_changed" | "timeline_full" | "placement_unavailable";

/** How a run ended without any video. */
export type ClipTransitionEnding =
  | "cancelled"
  | "queue_rejected"
  | "submission_unknown"
  | "generation_failed"
  | "output_missing"
  | "history_unavailable"
  | "files_changed"
  // A model file the run needs is not on the host; nothing was started.
  | "files_missing"
  | "prompt_refused"
  // `begin` got no reply; whether the server opened an operation is not known.
  | "unreachable"
  | "superseded"
  | "life_over"
  // A refusal of the route that the list above does not name; `refusal` holds its code.
  | "refused";

export type ClipTransitionPhase =
  | Readonly<{ kind: "idle" }>
  // `begin` is in flight, or the files are probed before queueing. Cancel exists only here.
  | Readonly<{ kind: "preparing" }>
  // ComfyUI holds the prompt: only its own queue control stops it from here on.
  | Readonly<{ kind: "running"; attempt: 1 | 2 }>
  // `complete` is in flight. A lost answer is asked again and stays in this phase.
  | Readonly<{ kind: "placing"; attempt: 1 | 2 }>
  | Readonly<{
      kind: "placed";
      connects: boolean;
      retained: ClipTransitionRetained;
    }>
  | Readonly<{
      kind: "not_placed";
      reason: ClipTransitionNotPlaced;
      retained: ClipTransitionRetained;
    }>
  // No room in the list of videos: nothing is admitted yet and the run is still open.
  | Readonly<{ kind: "no_room" }>
  | Readonly<{
      kind: "ended";
      reason: ClipTransitionEnding;
      refusal: string | null;
    }>;

export type ClipTransitionDraft = Readonly<{
  // The clip at the right of the cut these texts were typed for.
  rightClipId: string;
  // `null` until the user chooses: the preset then follows the two sources.
  movement: ClipTransitionMovement | null;
  firstShows: string;
  secondShows: string;
}>;

/** What the server said about one cut, for the editor's timeline as it was then. */
export type ClipTransitionCheck = Readonly<{
  leftClipId: string;
  rightClipId: string;
  timelineFingerprint: string;
  result:
    | Readonly<{ kind: "asking" }>
    | Readonly<{ kind: "eligible"; answer: ClipTransitionEligible }>
    | Readonly<{ kind: "refused"; code: string }>;
}>;

export type ClipTransitionState = Readonly<{
  phase: ClipTransitionPhase;
  // The editor the run was started in: the run and its outcome are shown there only.
  editorHandle: string | null;
  draft: ClipTransitionDraft | null;
  check: ClipTransitionCheck | null;
  // Why the latest start was not accepted, while the run before it is still the one followed.
  refusedStart?: Readonly<{
    editorHandle: string;
    reason: ClipTransitionEnding;
    refusal: string | null;
  }> | null;
}>;

export const initialClipTransitionState: ClipTransitionState = Object.freeze({
  phase: Object.freeze({ kind: "idle" as const }),
  editorHandle: null,
  draft: null,
  check: null,
  refusedStart: null,
});

/**
 * Whether the server still holds an operation for this editor session.
 *
 * CRITICAL: the browser renews both workspaces for as long as this is true, whatever the tab, the
 * page or the view. A phase left out here lets an unwatched page lose its editor after 900 seconds,
 * and with it both generations.
 */
export function clipTransitionOpen(phase: ClipTransitionPhase): boolean {
  return (
    phase.kind === "preparing" ||
    phase.kind === "running" ||
    phase.kind === "placing" ||
    phase.kind === "no_room"
  );
}
