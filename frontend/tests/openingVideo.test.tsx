/**
 * A film that continues the user's video, in the browser: reading the selected Load Video node,
 * preparing with it, and what the planning and sequence views say.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import { nleCopy } from "../src/components/nle/nleCopy";
import { plainReason } from "../src/components/plainReasons";
import type { PlanningProjection } from "../src/contracts/productionPlanningCodec";
import type { AppModeCompiledPrompt } from "../src/host/appModeContract";
import { InputGeometryClientError } from "../src/host/inputGeometry";
import { captureOpeningVideo } from "../src/host/openingVideoSource";
import { ProductionPlanningClientError } from "../src/host/productionPlanningActions";
import { SUPPORTED_LOCALES, type Locale } from "../src/i18n/catalog";
import {
  createNleWorkspacePlanning,
  type NlePlanningSessionCore,
} from "../src/lifecycle/nleWorkspacePlanning";
import {
  initialNlePlanningState,
  initialNleReadinessState,
  initialNleSequenceState,
  initialNleWorkspaceState,
  type NlePlanningState,
  type NleWorkspaceState,
} from "../src/state/nleWorkspaceState";
import {
  CONTEXT_HANDLE,
  HANDLE,
  fp,
  planningProjection,
} from "./support/nleSequenceFixture";
import {
  bindingFixture,
  expandedState,
  spyActions,
} from "./support/nleWorkspaceBinding";

afterEach(cleanup);

const FILE = "clips/mine.mp4";
const FACTS = Object.freeze({
  width: 1280,
  height: 720,
  duration_milliseconds: 8_000,
  has_sound: false,
});
const SOURCES = [{ node_id: "12", label: "Video node 12" }];

const identity = (mark: string) =>
  ({
    schema: "h3.context.input_geometry.receipt.v3",
    kind: "video",
    receipt_handle: `ig_${mark.repeat(54)}`,
    source_fingerprint: fp("7"),
  }) as const;

const canvas = Object.freeze({
  nodes: [
    { id: 12, type: "LoadVideo", widgets_values: [FILE] },
    { id: 13, type: "LoadImage", widgets_values: ["still.png"] },
  ],
});

const compiledNaming = (file: unknown) =>
  ({
    output: { "12": { class_type: "LoadVideo", inputs: { file } } },
    workflow: {},
  }) as unknown as AppModeCompiledPrompt;

describe("reading the selected Load Video node", () => {
  it("names the visible file with a receipt of its own", async () => {
    const observe = vi.fn(async () => identity("r"));

    await expect(
      captureOpeningVideo(canvas, compiledNaming(FILE), "12", observe),
    ).resolves.toEqual({ locator: FILE, source_identity: identity("r") });
    expect(observe).toHaveBeenCalledWith({
      schema: "h3.context.input_geometry.request.v3",
      kind: "video",
      locator: FILE,
    });
  });

  it.each([
    ["13", FILE, "input_unavailable"],
    ["99", FILE, "input_unavailable"],
    ["12", "clips/other.mp4", "input_changed"],
    // A file widget turned into an input compiles to a link, not to the visible text.
    ["12", ["4", 0], "input_changed"],
  ])(
    "refuses node %s compiled as %j before any receipt: %s",
    async (nodeId, compiledFile, code) => {
      const observe = vi.fn(async () => identity("r"));

      await expect(
        captureOpeningVideo(
          canvas,
          compiledNaming(compiledFile),
          nodeId,
          observe,
        ),
      ).rejects.toMatchObject({ code });
      expect(observe).not.toHaveBeenCalled();
    },
  );

  it.each([
    [new InputGeometryClientError("input_too_large"), "input_too_large"],
    [new InputGeometryClientError("geometry_capacity"), "geometry_capacity"],
    [new InputGeometryClientError("route_rejected"), "input_unavailable"],
    [new TypeError("no client"), "input_unavailable"],
  ])("answers the identity refusal %s as %s", async (failure, code) => {
    await expect(
      captureOpeningVideo(canvas, compiledNaming(FILE), "12", async () => {
        throw failure;
      }),
    ).rejects.toMatchObject({ code });
  });
});

type Canvas = Readonly<{
  nodes: readonly Readonly<{
    id: number;
    type: string;
    widgets_values: readonly string[];
  }>[];
}>;

/** The compile of a canvas: every Load Video names the file its widget shows. */
const compiledFor = (shown: Canvas) =>
  ({
    output: Object.fromEntries(
      shown.nodes
        .filter((node) => node.type === "LoadVideo")
        .map((node) => [
          String(node.id),
          {
            class_type: "LoadVideo",
            inputs: { file: node.widgets_values[0] },
          },
        ]),
    ),
    workflow: {},
  }) as unknown as AppModeCompiledPrompt;

/** The real planning slice over a session state held here, with a canvas that has one video. */
function planningSlice(planning: Partial<NlePlanningState>, taskMode = "t2va") {
  let state: NleWorkspaceState = {
    ...initialNleWorkspaceState,
    planning: Object.freeze({ ...initialNlePlanningState, ...planning }),
  };
  let receipts = 0;
  let onCanvas: Canvas = canvas;
  const observe = vi.fn(async () => {
    receipts += 1;
    return identity(String(receipts));
  });
  const send = vi.fn(async (..._args: unknown[]): Promise<unknown> =>
    planningProjection({ opening_source: FACTS }),
  );
  const core = {
    ctx: {
      deps: {
        app: {
          graph: { serialize: () => onCanvas },
          graphToPrompt: async () => compiledFor(onCanvas),
        },
        inputVideoIdentityClient: { observe },
        productionPlanningClient: { send },
      },
      actions: { runProductionIntent: vi.fn() },
    },
    state: () => state,
    patch: (next: Partial<NleWorkspaceState>) => {
      state = { ...state, ...next };
    },
    nextRequestId: (prefix: string) => `${prefix}.1`,
    productionProjection: () => ({
      workspaceHandle: HANDLE,
      workspaceRevision: 2,
      workspaceFingerprint: fp("a"),
      segments: [],
    }),
    contextProjection: () => ({
      workspace_id: CONTEXT_HANDLE,
      report_revision: 0,
      report_fingerprint: fp("a"),
      task_mode: taskMode,
    }),
  } as unknown as NlePlanningSessionCore;
  return {
    slice: createNleWorkspacePlanning(core),
    planning: () => state.planning,
    observe,
    send,
    show: (next: Canvas) => {
      onCanvas = next;
    },
  };
}

const payloadOf = (send: ReturnType<typeof vi.fn>, call: number) =>
  send.mock.calls[call]![2] as Record<string, unknown>;

describe("preparing a plan that continues a video", () => {
  it("sends the selection, and drops the plan when the selection changes", async () => {
    const subject = planningSlice({});
    subject.slice.nleSetOpeningVideo("12");

    await subject.slice.nlePrepareContext();

    expect(payloadOf(subject.send, 0).opening_source).toEqual({
      locator: FILE,
      source_identity: identity("1"),
    });
    subject.slice.nleSetOpeningVideo("");
    expect(subject.planning()).toMatchObject({
      openingVideo: "",
      projection: null,
      status: "idle",
    });
  });

  it.each<
    [Readonly<{ openingVideo: string; segmentJoins?: "cuts" }>, "t2va" | "i2va"]
  >([
    [{ openingVideo: "" }, "t2va"],
    [{ openingVideo: "12", segmentJoins: "cuts" }, "t2va"],
    [{ openingVideo: "12" }, "i2va"],
  ])("sends no video for %j in %s", async (planning, taskMode) => {
    const subject = planningSlice(planning, taskMode);
    subject.send.mockResolvedValue(
      planningProjection(
        planning.segmentJoins === "cuts" ? { segment_joins: "cuts" } : {},
      ),
    );

    await subject.slice.nlePrepareContext();

    expect(Object.hasOwn(payloadOf(subject.send, 0), "opening_source")).toBe(
      false,
    );
    expect(subject.observe).not.toHaveBeenCalled();
  });

  it.each([
    [422, "opening_source_too_short" as const],
    [409, "input_changed" as const],
  ])(
    "keeps the refused video's code at %i and asks only once",
    async (status, code) => {
      const subject = planningSlice({
        openingVideo: "12",
        openingVideoFile: FILE,
        projection: planningProjection() as unknown as PlanningProjection,
      });
      subject.send.mockRejectedValue(
        new ProductionPlanningClientError(status, code),
      );

      await subject.slice.nlePrepareContext();

      expect(subject.send).toHaveBeenCalledTimes(1);
      expect(subject.planning()).toMatchObject({
        status: "error",
        error: code,
      });
    },
  );

  it("reads the video again for the one retry of a forgotten plan", async () => {
    const subject = planningSlice({
      openingVideo: "12",
      openingVideoFile: FILE,
      projection: planningProjection() as unknown as PlanningProjection,
    });
    subject.send.mockRejectedValueOnce(new ProductionPlanningClientError(409));

    await subject.slice.nlePrepareContext();

    const handles = [0, 1].map(
      (call) =>
        (
          payloadOf(subject.send, call).opening_source as {
            source_identity: { receipt_handle: string };
          }
        ).source_identity.receipt_handle,
    );
    expect(handles).toEqual([
      identity("1").receipt_handle,
      identity("2").receipt_handle,
    ]);
  });
});

const OTHER = "clips/other.mp4";
const video = (id: number, file: string) => ({
  id,
  type: "LoadVideo",
  widgets_values: [file],
});
const canvasOf = (...nodes: ReturnType<typeof video>[]): Canvas => ({ nodes });

// A node id is not a video: a rebuilt canvas can give the chosen id to another Load Video.
describe("a chosen video whose node changes under it", () => {
  /** The video is chosen on the first canvas; then the canvas becomes `changed`. */
  function chosenThen(changed: Canvas) {
    const subject = planningSlice({});
    subject.slice.nleSetOpeningVideo("12");
    subject.show(changed);
    return subject;
  }

  it.each([
    ["another Load Video took the id", [video(12, OTHER), video(14, FILE)]],
    ["the same node holds another file", [video(12, OTHER)]],
    ["the node is gone", [video(14, FILE)]],
  ])("sends nothing and asks again when %s", async (_name, nodes) => {
    const subject = chosenThen(canvasOf(...nodes));

    await subject.slice.nlePrepareContext();

    expect(subject.observe).not.toHaveBeenCalled();
    expect(subject.send).not.toHaveBeenCalled();
    expect(subject.planning()).toMatchObject({
      status: "error",
      error: "opening_video_changed",
      openingVideo: "12",
      openingVideoChooseAgain: true,
    });
  });

  it("sends nothing when no file was recorded with the choice", async () => {
    const subject = planningSlice({ openingVideo: "12" });

    await subject.slice.nlePrepareContext();

    expect(subject.observe).not.toHaveBeenCalled();
    expect(subject.send).not.toHaveBeenCalled();
    expect(subject.planning().openingVideoChooseAgain).toBe(true);
  });

  it.each([
    ["the canvas is unchanged", [video(12, FILE)]],
    ["other nodes were renumbered", [video(12, FILE), video(40, OTHER)]],
    ["two nodes hold the file", [video(14, FILE), video(12, FILE)]],
  ])("goes on when %s", async (_name, nodes) => {
    const subject = chosenThen(canvasOf(...nodes));

    await subject.slice.nlePrepareContext();

    expect(payloadOf(subject.send, 0).opening_source).toMatchObject({
      locator: FILE,
    });
  });

  it("keeps asking through a target change and holds Prepare", async () => {
    const subject = chosenThen(canvasOf(video(12, OTHER)));
    await subject.slice.nlePrepareContext();

    // The default is the longest target, so the edit goes down.
    subject.slice.nleSetTargetSeconds(subject.planning().targetSeconds - 1);

    expect(subject.planning()).toMatchObject({
      error: null,
      openingVideoChooseAgain: true,
    });
    await subject.slice.nlePrepareContext();
    expect(subject.observe).not.toHaveBeenCalled();
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("takes the same entry chosen again as the file the node holds now", async () => {
    const subject = chosenThen(canvasOf(video(12, OTHER)));
    await subject.slice.nlePrepareContext();

    subject.slice.nleSetOpeningVideo("12");

    expect(subject.planning().openingVideoChooseAgain).toBe(false);
    await subject.slice.nlePrepareContext();
    expect(payloadOf(subject.send, 0).opening_source).toMatchObject({
      locator: OTHER,
    });
  });

  it("takes none as a choice", async () => {
    const subject = chosenThen(canvasOf(video(12, OTHER)));
    await subject.slice.nlePrepareContext();

    subject.slice.nleSetOpeningVideo("");

    expect(subject.planning()).toMatchObject({
      openingVideo: "",
      openingVideoChooseAgain: false,
    });
    await subject.slice.nlePrepareContext();
    expect(Object.hasOwn(payloadOf(subject.send, 0), "opening_source")).toBe(
      false,
    );
  });
});

const joined = (overrides: Record<string, unknown> = {}) =>
  planningProjection({
    opening_source: FACTS,
    admission_id: "admission_owned",
    proposal: {
      proposal_id: "proposal_owned",
      revision: 1,
      fingerprint: fp("6"),
      importable: true,
      blocker_codes: [],
      start_hold_codes: [],
      segments: [
        {
          segment_id: "segment_1",
          ordinal: 1,
          task_mode: "t2va",
          duration_seconds: 8,
          join_policy: "continuation_v1",
          local_prompt: "A blue sphere turns.",
        },
      ],
      ...overrides,
    },
  }) as unknown as PlanningProjection;

describe.each(SUPPORTED_LOCALES)("the planning section in %s", (locale) => {
  const text = nleCopy(locale).sequence;

  function section(
    planning: Partial<NlePlanningState>,
    {
      taskMode = "t2va",
      videoSources = SOURCES,
    }: { taskMode?: string; videoSources?: typeof SOURCES } = {},
  ) {
    const actions = {
      ...spyActions(),
      setSegmentJoins: vi.fn(),
      setReferencePicture: vi.fn(),
      setOpeningVideo: vi.fn(),
    };
    const { container } = render(
      <NlePlanningSection
        locale={locale as Locale}
        planning={{ ...initialNlePlanningState, ...planning }}
        readiness={initialNleReadinessState}
        workspaceFingerprint={fp("a")}
        enabled
        actions={actions}
        contextTaskMode={taskMode}
        videoSources={videoSources}
      />,
    );
    const find = <T extends Element>(selector: string) =>
      container.querySelector<T>(selector);
    return {
      control: () =>
        find<HTMLSelectElement>(
          '[data-h3-nle-control="planning.opening_video"]',
        )!,
      status: (name: string) => find(`[data-h3-nle-status="${name}"]`),
      picture: () => find('[data-h3-nle-control="planning.reference_picture"]'),
      container,
    };
  }

  it.each([
    [{}, {}, "offered", text.openingVideoHint, false],
    [{}, { taskMode: "i2va" }, "mode", text.openingVideoNeedsMode, true],
    [
      { segmentJoins: "cuts" as const },
      {},
      "joins",
      text.openingVideoNeedsJoins,
      true,
    ],
    [{}, { videoSources: [] }, "source", text.openingVideoNoSource, true],
  ])(
    "says why the control is %j %j: %s",
    (planning, options, code, sentence, disabled) => {
      const view = section(planning, options);

      const hint = view.status("planning-opening-video")!;
      expect(hint.getAttribute("data-code")).toBe(code);
      expect(hint.textContent).toBe(sentence);
      expect(view.control().disabled).toBe(disabled);
    },
  );

  it("shows the facts, hides the reference picture and marks segment 1", () => {
    const view = section({ openingVideo: "12", projection: joined() });

    expect(view.control().value).toBe("12");
    expect(view.status("planning-opening-video-crop")!.textContent).toBe(
      text.openingVideoCrop,
    );
    expect(view.status("planning-opening-video-facts")!.textContent).toContain(
      "1280 × 720",
    );
    expect(view.status("planning-opening-video-facts")!.textContent).toContain(
      text.openingVideoSilent,
    );
    expect(view.picture()).toBeNull();
    expect(view.status("planning-opening-video-look")!.textContent).toBe(
      text.openingVideoReferencePicture,
    );
    expect(view.status("planning-opening-segment")!.textContent).toBe(
      `${text.openingVideoSegment}${text.openingVideoSpeech}`,
    );
  });

  it("keeps the two lines of segment 1 apart", () => {
    const view = section({ openingVideo: "12", projection: joined() });

    // The card is a grid: two inline elements in one wrapper ran together as one sentence.
    const marked = view.status("planning-opening-segment")!;
    expect(marked.tagName).toBe("DIV");
    expect(marked.querySelector("p.h3-hint")!.textContent).toBe(
      text.openingVideoSpeech,
    );
  });

  it("offers the reference picture while no video is chosen", () => {
    const view = section({});

    expect(view.picture()).not.toBeNull();
    expect(view.status("planning-opening-video-crop")).toBeNull();
    expect(view.status("planning-opening-video-look")).toBeNull();
  });

  const prepare = (container: HTMLElement) =>
    container.querySelector(
      '[data-h3-nle-control="planning.prepare_context"]',
    )!;

  it("asks for the video again and holds Prepare", () => {
    const view = section({
      openingVideo: "12",
      openingVideoChooseAgain: true,
      status: "error",
      error: "opening_video_changed",
    });
    const first = view.control().options[0]!;

    expect(view.control().value).toBe(first.value);
    expect(first.disabled).toBe(true);
    expect(first.textContent).toBe(text.openingVideoChooseAgain);
    expect(prepare(view.container).getAttribute("aria-disabled")).toBe("true");
    expect(view.status("planning-error")!.textContent).toContain(
      plainReason(locale as Locale, "planning", "opening_video_changed"),
    );
  });

  it("leaves Prepare open while the video would not be sent", () => {
    const view = section({
      openingVideo: "12",
      openingVideoChooseAgain: true,
      segmentJoins: "cuts",
    });

    expect(view.control().value).toBe("");
    expect(prepare(view.container).getAttribute("aria-disabled")).toBeNull();
  });

  it("gives the head blocker a remedy the user can carry out", () => {
    const view = section({
      openingVideo: "12",
      projection: joined({
        importable: false,
        blocker_codes: ["continuation_head_not_quiet"],
      }),
    });
    const blockers = view.status("proposal-blockers")!;

    expect(blockers.getAttribute("data-codes")).toBe(
      "continuation_head_not_quiet",
    );
    expect(blockers.textContent).toContain(
      plainReason(
        locale as Locale,
        "proposal",
        "continuation_head_not_quiet_opening",
      ),
    );
  });

  it.each([
    ["finished" as const, true],
    ["idle" as const, false],
  ])("says after a %s run whether the video is in the film", (ui, shown) => {
    const { container } = render(
      <NleSequencePanel
        binding={bindingFixture({
          locale: locale as Locale,
          state: expandedState({
            sequence: { ...initialNleSequenceState, ui },
            planning: { ...initialNlePlanningState, projection: joined() },
          }),
        })}
      />,
    );

    const note = container.querySelector(
      '[data-h3-nle-status="sequence-opening-video"]',
    );
    expect(note === null ? null : note.textContent).toBe(
      shown ? text.openingVideoNotInFilm : null,
    );
  });
});
