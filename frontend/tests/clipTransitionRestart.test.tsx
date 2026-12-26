// @vitest-environment jsdom
// The control over the real session: after a run that leaves the timeline as it was, the same cut
// can be started again without selecting anything.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import wire from "../../tests/fixtures/clip_transition_wire_v1.json";
import { clipTransitionCopy } from "../src/components/nle/clipTransitionCopy";
import { ClipTransitionPanel } from "../src/components/nle/ClipTransitionPanel";
import {
  decodeClipTransitionAnswer,
  type ClipTransitionWireAnswer,
} from "../src/contracts/clipTransitionCodec";
import type { PublicCompositionSnapshot } from "../src/contracts/compositionCodec";
import {
  createNleClipTransition,
  type ClipTransitionHost,
} from "../src/lifecycle/nleClipTransition";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

afterEach(cleanup);

const clip = (clipId: string, startFrame: number) => ({
  clipId,
  assetId: "a",
  trackId: "main",
  startFrame,
  durationFrames: 48,
  enabled: true,
});
const snapshot = {
  workspaceHandle: "authoring-1",
  timelineFingerprint: "f1",
  tracks: [{ trackId: "main", kind: "primary_video" }],
  assets: [{ assetId: "a", kind: "video" }],
  clips: [clip("clip-1", 0), clip("clip-2", 48)],
} as unknown as PublicCompositionSnapshot;

describe("starting again after a run that placed nothing", () => {
  it("offers the same cut again after Cancel", async () => {
    const session = createShellSession();
    session.authoringState = {
      status: "ready",
      projection: { workspaceHandle: "authoring-1" },
    } as unknown as typeof session.authoringState;
    let answerBegin: (answer: ClipTransitionWireAnswer) => void = () => {};
    const asked: string[] = [];
    const host = {
      send: async (_editor: string, request: { action: string }) => {
        asked.push(request.action);
        if (request.action === "begin")
          return new Promise<ClipTransitionWireAnswer>((resolve) => {
            answerBegin = resolve;
          });
        return decodeClipTransitionAnswer(
          request.action === "check"
            ? wire.answers.eligible
            : wire.answers.cancelled,
        );
      },
      selectAssets: async () => ({
        assets: {
          unet: "u",
          textEncoder: "t",
          videoVae: "v",
          audioVae: "a",
          lora: "l",
        },
        bindingFingerprint: "bound",
      }),
      now: () => 0,
      wait: async () => undefined,
    } as unknown as ClipTransitionHost;
    let draw = () => {};
    const transition = createNleClipTransition({
      ctx: { session, deps: {}, actions: {} } as unknown as ShellRuntime,
      state: () => session.nleWorkspace,
      patch: (next) => {
        session.nleWorkspace = { ...session.nleWorkspace, ...next };
        draw();
      },
      syncOwnerRenewal: () => undefined,
      host: () => host,
    });
    const view = () => (
      <ClipTransitionPanel
        locale="en"
        snapshot={snapshot}
        clip={snapshot.clips[1]}
        busy={false}
        transition={{
          state: session.nleWorkspace.clipTransition,
          check: transition.nleCheckClipTransition,
          setDraft: transition.nleSetClipTransitionDraft,
          start: transition.nleStartClipTransition,
          cancel: transition.nleCancelClipTransition,
          place: transition.nlePlaceClipTransition,
        }}
      />
    );
    const mounted = render(view());
    draw = () => mounted.rerender(view());
    const copy = clipTransitionCopy.en;
    const generate = () => screen.getByRole("button", { name: copy.button });
    await act(async () => {});
    expect(generate()).toHaveProperty("disabled", false);
    await act(async () => {
      fireEvent.click(generate());
    });
    expect(generate()).toHaveProperty("disabled", true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: copy.cancel }));
      answerBegin(decodeClipTransitionAnswer(wire.answers.run));
    });
    await act(async () => {});
    expect(screen.getByText(copy.endings.cancelled)).toBeTruthy();
    expect(generate()).toHaveProperty("disabled", false);
    expect(asked).toEqual(["check", "begin", "cancel", "check"]);
  });
});
