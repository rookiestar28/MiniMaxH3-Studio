// @vitest-environment jsdom
// The transition's control: where it is offered, what it says before the start, and how a run
// is shown whatever clip is selected.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import wire from "../../tests/fixtures/clip_transition_wire_v1.json";
import { clipTransitionCopy } from "../src/components/nle/clipTransitionCopy";
import {
  ClipTransitionPanel,
  transitionCut,
  type ClipTransitionBinding,
} from "../src/components/nle/ClipTransitionPanel";
import { decodeClipTransitionAnswer } from "../src/contracts/clipTransitionCodec";
import type {
  CompositionClip,
  PublicCompositionSnapshot,
} from "../src/contracts/compositionCodec";
import {
  initialClipTransitionState,
  type ClipTransitionState,
} from "../src/state/clipTransitionState";

afterEach(cleanup);

const clip = (
  clipId: string,
  startFrame: number,
  assetId: string,
  trackId = "main",
): CompositionClip =>
  ({
    clipId,
    assetId,
    trackId,
    startFrame,
    durationFrames: 48,
    enabled: true,
  }) as unknown as CompositionClip;

const left = clip("clip-1", 0, "a");
const right = clip("clip-2", 48, "b");
const snapshot = (clips = [left, right]) =>
  ({
    workspaceHandle: "editor-1",
    timelineFingerprint: "f1",
    tracks: [
      { trackId: "main", kind: "primary_video" },
      { trackId: "over", kind: "video_overlay" },
    ],
    assets: [
      { assetId: "a", kind: "video" },
      { assetId: "b", kind: "video" },
      { assetId: "still", kind: "image" },
    ],
    clips,
  }) as unknown as PublicCompositionSnapshot;

const eligible = decodeClipTransitionAnswer(wire.answers.eligible);
if (eligible.outcome !== "eligible") throw new Error(eligible.outcome);

const checked: ClipTransitionState["check"] = {
  leftClipId: "clip-1",
  rightClipId: "clip-2",
  timelineFingerprint: "f1",
  result: { kind: "eligible", answer: eligible },
};

function panel(
  state: Partial<ClipTransitionState> = {},
  // `null` for no selection; a missing argument selects the right clip.
  selected: CompositionClip | null = right,
  clips?: CompositionClip[],
) {
  const transition: ClipTransitionBinding = {
    state: {
      ...initialClipTransitionState,
      editorHandle: "editor-1",
      ...state,
    },
    check: vi.fn(async () => undefined),
    setDraft: vi.fn(),
    start: vi.fn(async () => undefined),
    cancel: vi.fn(),
    place: vi.fn(async () => undefined),
  };
  const view = render(
    <ClipTransitionPanel
      locale="en"
      snapshot={snapshot(clips)}
      clip={selected ?? undefined}
      busy={false}
      transition={transition}
    />,
  );
  return { ...view, transition };
}

const copy = clipTransitionCopy.en;
const generate = () => screen.getByRole("button", { name: copy.button });

describe("where a transition is offered", () => {
  it("takes the clip that ends where the selected one starts on the main track", () => {
    expect(transitionCut(snapshot(), right)).toEqual({ left, right });
    expect(transitionCut(snapshot(), left)).toBeNull();
    for (const other of [
      clip("clip-2", 49, "b"),
      clip("clip-2", 48, "still"),
      clip("clip-2", 48, "b", "over"),
      { ...right, enabled: false },
    ])
      expect(transitionCut(snapshot([left, other]), other)).toBeNull();
  });

  it("shows nothing without a cut and without a run", () => {
    expect(panel({}, left).container.innerHTML).toBe("");
  });

  it("asks the server about the cut it shows", () => {
    const { transition } = panel();
    expect(transition.check).toHaveBeenCalledWith("clip-1", "clip-2", "f1");
  });
});

describe("the start of a transition", () => {
  it("states the notes and waits for both descriptions of a whip pan", () => {
    panel({ check: checked });
    for (const note of [
      copy.notes.length,
      copy.notes.moves,
      copy.notes.removesTransition,
      copy.notes.lockedTracks,
      copy.notes.twoGenerations,
      copy.notes.oneVideo,
      copy.notes.softer.replace("{width}", "1344").replace("{height}", "768"),
    ])
      expect(screen.getByText(note)).toBeTruthy();
    expect(screen.queryByText(copy.notes.removesFade)).toBeNull();
    expect(screen.queryByText(copy.notes.givesUpOther)).toBeNull();
    expect(generate()).toHaveProperty("disabled", true);
  });

  it("starts with what was typed for this cut", () => {
    const { transition } = panel({
      check: checked,
      draft: {
        rightClipId: "clip-2",
        movement: null,
        firstShows: "a lighthouse",
        secondShows: "a forest path",
      },
    });
    fireEvent.click(generate());
    expect(transition.start).toHaveBeenCalledWith(
      "clip-1",
      "clip-2",
      "whip_pan",
      "a lighthouse",
      "a forest path",
    );
  });

  it("presets Keep going for one source and needs no descriptions", () => {
    const same = clip("clip-2", 48, "a");
    const { transition } = panel({ check: checked }, same, [left, same]);
    expect(screen.queryByText(copy.textLimit)).toBeNull();
    fireEvent.click(generate());
    expect(transition.start).toHaveBeenCalledWith(
      "clip-1",
      "clip-2",
      "keep_going",
      "",
      "",
    );
  });

  it("keeps a text typed for another cut out of this one", () => {
    const { transition } = panel({
      check: checked,
      draft: {
        rightClipId: "clip-9",
        movement: "keep_going",
        firstShows: "other",
        secondShows: "other",
      },
    });
    const field = screen.getByLabelText(copy.firstShows);
    expect(field).toHaveProperty("value", "");
    fireEvent.change(field, { target: { value: "a harbour" } });
    expect(transition.setDraft).toHaveBeenCalledWith({
      rightClipId: "clip-2",
      movement: null,
      firstShows: "a harbour",
      secondShows: "",
    });
  });

  it("gives the refusal of this cut and ignores one of an older timeline", () => {
    const refused = (timelineFingerprint: string) => ({
      check: {
        leftClipId: "clip-1",
        rightClipId: "clip-2",
        timelineFingerprint,
        result: {
          kind: "refused" as const,
          code: "transition_clip_too_short",
        },
      },
    });
    panel(refused("f1"));
    expect(
      screen.getByText(copy.refusals.transition_clip_too_short),
    ).toBeTruthy();
    expect(generate()).toHaveProperty("disabled", true);
    cleanup();
    panel(refused("f0"));
    expect(
      screen.queryByText(copy.refusals.transition_clip_too_short),
    ).toBeNull();
  });
});

describe("where a run is shown", () => {
  it("shows a run and its outcome only in the editor it was started in", () => {
    panel({ phase: { kind: "no_room" } }, null);
    expect(screen.getByRole("button", { name: copy.placeIt })).toBeTruthy();
    cleanup();
    const other = panel(
      { phase: { kind: "no_room" }, editorHandle: "editor-2" },
      null,
    );
    expect(other.container.innerHTML).toBe("");
    cleanup();
    panel({
      phase: { kind: "placed", connects: true, retained: "off" },
      editorHandle: "editor-2",
    });
    expect(screen.queryByText(copy.states.placed)).toBeNull();
  });

  it("says in its own editor why a second start was not accepted", () => {
    const refusedStart = {
      editorHandle: "editor-1",
      reason: "unreachable" as const,
      refusal: null,
    };
    const said = `${copy.states.notStarted} ${copy.endings.unreachable}`;
    panel({ phase: { kind: "running", attempt: 1 }, refusedStart });
    expect(screen.getByText(said)).toBeTruthy();
    expect(screen.getByText(copy.states.runningFirst)).toBeTruthy();
    cleanup();
    // The run that was kept belongs to another editor: only the refusal is shown here.
    panel(
      {
        phase: { kind: "running", attempt: 1 },
        editorHandle: "editor-2",
        refusedStart,
      },
      null,
    );
    expect(screen.getByText(said)).toBeTruthy();
    expect(screen.queryByText(copy.states.runningFirst)).toBeNull();
  });

  it("takes no start while the last video is being placed", () => {
    const draft = {
      rightClipId: "clip-2",
      movement: "keep_going" as const,
      firstShows: "",
      secondShows: "",
    };
    panel({ check: checked, draft });
    expect(generate()).toHaveProperty("disabled", false);
    cleanup();
    panel({ check: checked, draft, phase: { kind: "placing", attempt: 1 } });
    expect(generate()).toHaveProperty("disabled", true);
  });

  it("offers Cancel only while preparing", () => {
    const { transition } = panel({ phase: { kind: "preparing" } }, null);
    fireEvent.click(screen.getByRole("button", { name: copy.cancel }));
    expect(transition.cancel).toHaveBeenCalled();
    cleanup();
    panel({ phase: { kind: "running", attempt: 2 } }, null);
    expect(screen.getByText(copy.states.runningSecond)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers Place it for a video that found no room", () => {
    const { transition } = panel({ phase: { kind: "no_room" } }, null);
    fireEvent.click(screen.getByRole("button", { name: copy.placeIt }));
    expect(transition.place).toHaveBeenCalled();
  });

  it.each(["kept", "off", "full", "unavailable"] as const)(
    "shows that keeping answered %s",
    (retained) => {
      panel(
        { phase: { kind: "not_placed", reason: "cut_changed", retained } },
        null,
      );
      expect(screen.getByRole("status").textContent).toBe(
        retained === "off"
          ? copy.notPlaced.cut_changed
          : `${copy.notPlaced.cut_changed} ${copy.retained[retained]}`,
      );
    },
  );

  it("says what became of the video and of keeping it", () => {
    panel(
      { phase: { kind: "placed", connects: false, retained: "full" } },
      null,
    );
    expect(screen.getByRole("status").textContent).toBe(
      `${copy.states.placedWeak} ${copy.retained.full}`,
    );
  });

  it("names a refusal of the route, and a reader's own code", () => {
    const ended = (refusal: string) => ({
      phase: { kind: "ended" as const, reason: "refused" as const, refusal },
    });
    panel(ended("transition_track_locked"), null);
    expect(screen.getByRole("status").textContent).toBe(
      copy.refusals.transition_track_locked,
    );
    cleanup();
    panel(ended("opening_source_too_short"), null);
    expect(screen.getByRole("status").textContent).not.toBe(
      copy.endings.refused,
    );
    cleanup();
    panel(ended("internal_invariant"), null);
    expect(screen.getByRole("status").textContent).toBe(copy.endings.refused);
  });
});
