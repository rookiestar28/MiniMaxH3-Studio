import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  censusFamily,
  classifyVisualHostOutcome,
  createRequestCensus,
  unavailableTemplateVariant,
  visualAccelerationFields,
  visualAccelerationHolds,
  visualAnchorLength,
  visualContextOnlyPrompt,
  visualLatticeFrames,
  visualNativeParityFields,
  visualNativeSelection,
  visualReferenceFields,
  visualReferenceFieldsHold,
  visualSequenceMediaRoot,
  visualSequenceRows,
  visualTemplateVariant,
  type VisualOutcomeInput,
} from "./e2e/host/visualReferenceSequence";
import { completeVisualChild } from "./support/visualReferenceChildFixture";
import {
  VISUAL_SETS,
  type VisualKind,
} from "./support/visualReferenceFixtures";

// The readers of the visual host rows are qualified against child graphs that the candidate's own
// splice producer built (completeVisualChild); hand-written prompts below are negative controls only.
type Node = { class_type: string; inputs: Record<string, unknown> };
const compiledOf = (kinds: readonly VisualKind[], cropped = false) =>
  structuredClone(
    completeVisualChild(kinds, cropped).compiled.output,
  ) as Record<string, Node>;
const counts = (kinds: readonly VisualKind[]) => ({
  images: kinds.filter((kind) => kind === "image").length,
  videos: kinds.filter((kind) => kind === "video").length,
});
const idOf = (prompt: Record<string, Node>, type: string) =>
  Object.keys(prompt).find((id) => prompt[id]!.class_type === type)!;
const label = (kinds: readonly VisualKind[]) => kinds.join("+");

describe("visual host rows", () => {
  it("run H1 before H2 over the fixed-5 allocation of the full retained set", () => {
    expect(visualSequenceRows.map((row) => row.id)).toEqual([
      "vref-image-10",
      "vref-imagevideo-15",
    ]);
    for (const row of visualSequenceRows) {
      expect(row.durations.every((seconds) => seconds === 5)).toBe(true);
      expect(row.durations.reduce((sum, seconds) => sum + seconds, 0)).toBe(
        row.target,
      );
      expect(row.modes.every((mode) => mode === "ref2va")).toBe(true);
      expect(row.modes).toHaveLength(row.durations.length);
    }
    expect(visualSequenceRows.map((row) => [row.images, row.videos])).toEqual([
      [1, 0],
      [1, 1],
    ]);
  });

  it("uses the native 17k+5 frame lattice", () => {
    expect(visualLatticeFrames(5)).toBe(124);
    expect(visualLatticeFrames(10)).toBe(243);
    expect(visualLatticeFrames(15)).toBe(362);
  });

  it("binds generated copies to a canonical evidence identity", () => {
    const first = visualSequenceMediaRoot(".planning/evidence/a/run-1");
    expect(first).toMatch(/^\.tmp\/visual-sequence-generated\/[0-9a-f]{64}$/);
    expect(visualSequenceMediaRoot(".planning/evidence/a/run-2")).not.toBe(
      first,
    );
    for (const bad of [
      "",
      "/abs",
      "C:/abs",
      "a\\b",
      "a/../b",
      "a//b",
      "a/./b",
      "a\0b",
    ])
      expect(() => visualSequenceMediaRoot(bad)).toThrow();
  });
});

describe("visual reference fields over producer-built children", () => {
  it.each(
    VISUAL_SETS.flatMap((kinds) =>
      [false, true].map((cropped) => [label(kinds), kinds, cropped] as const),
    ),
  )(
    "read the complete ordered %s set (cropped %s)",
    (_name, kinds, cropped) => {
      const prompt = compiledOf(kinds, cropped);
      const fields = visualReferenceFields(prompt, counts(kinds));
      expect(fields).toMatchObject({
        nativeAnchors: 1,
        imageRefs: counts(kinds).images,
        videoRefs: counts(kinds).videos,
        imageEndpointsExact: true,
        videoEndpointsExact: true,
        componentNodes: counts(kinds).videos,
        soundtrackLinks: 0,
        audioInputs: 0,
        audioLoaders: 0,
        countsMatch: true,
      });
      expect(fields.cropNodes).toBe(cropped ? counts(kinds).images : 0);
      expect(visualReferenceFieldsHold(fields)).toBe(true);
    },
  );

  const videoSet = ["video"] as const;
  it("refuses a soundtrack link from the components output", () => {
    const prompt = compiledOf(videoSet);
    const components = idOf(prompt, "GetVideoComponents");
    prompt["990"] = {
      class_type: "SaveAudio",
      inputs: { audio: [components, 1] },
    };
    const fields = visualReferenceFields(prompt, counts(videoSet));
    expect(fields.soundtrackLinks).toBe(1);
    expect(visualReferenceFieldsHold(fields)).toBe(false);
  });

  it("refuses an audio socket on the anchor or the registry", () => {
    const prompt = compiledOf(videoSet);
    const anchor = idOf(prompt, "MiniMaxH3ReferenceToVideo");
    prompt[anchor]!.inputs["ref_video_audios.ref_video_audio_0"] = ["1", 1];
    const fields = visualReferenceFields(prompt, counts(videoSet));
    expect(fields.audioInputs).toBe(1);
    expect(visualReferenceFieldsHold(fields)).toBe(false);
  });

  it("refuses an audio loader and a video wired without its components node", () => {
    const withAudio = compiledOf(videoSet);
    withAudio["991"] = { class_type: "LoadAudio", inputs: { audio: "a.wav" } };
    expect(
      visualReferenceFieldsHold(
        visualReferenceFields(withAudio, counts(videoSet)),
      ),
    ).toBe(false);
    const direct = compiledOf(videoSet);
    const anchor = idOf(direct, "MiniMaxH3ReferenceToVideo");
    const loader = idOf(direct, "LoadVideo");
    direct[anchor]!.inputs["ref_videos.ref_video_0"] = [loader, 0];
    const fields = visualReferenceFields(direct, counts(videoSet));
    expect(fields.videoEndpointsExact).toBe(false);
    expect(visualReferenceFieldsHold(fields)).toBe(false);
  });

  it("refuses a count that differs from the retained set and a second anchor", () => {
    const prompt = compiledOf(["image"]);
    expect(
      visualReferenceFieldsHold(
        visualReferenceFields(prompt, { images: 0, videos: 0 }),
      ),
    ).toBe(false);
    expect(
      visualReferenceFieldsHold(
        visualReferenceFields(prompt, { images: 2, videos: 0 }),
      ),
    ).toBe(false);
    prompt["992"] = structuredClone(
      prompt[idOf(prompt, "MiniMaxH3ReferenceToVideo")]!,
    );
    expect(() => visualReferenceFields(prompt, counts(["image"]))).toThrow(
      "one real native anchor is required",
    );
  });

  it("refuses a graph that is not a plain prompt", () => {
    expect(() => visualReferenceFields(null, { images: 0, videos: 0 })).toThrow(
      "invalid native parity graph",
    );
    expect(() =>
      visualReferenceFields(
        { "1": { class_type: 3, inputs: {} } },
        { images: 0, videos: 0 },
      ),
    ).toThrow("invalid native parity graph");
  });
});

describe("visual native parity", () => {
  // The producer-built child already carries its Context request and native anchor. These helpers only
  // set the fields under test and add a loader and a seed node, so each case is a structural control
  // over the producer's own shape.
  const REQUEST = "comfyui_h3_context.H3Context.Request";
  const tuned = (intent = "A", width = 1344) => {
    const prompt = compiledOf(["image"]);
    prompt[idOf(prompt, REQUEST)]!.inputs.user_intent = intent;
    const anchor = prompt[idOf(prompt, "MiniMaxH3ReferenceToVideo")]!;
    anchor.inputs.width = width;
    anchor.inputs.height = 768;
    anchor.inputs.length = 124;
    prompt["981"] = {
      class_type: "UNETLoader",
      inputs: { unet_name: "u.safetensors" },
    };
    prompt["982"] = { class_type: "KSampler", inputs: { seed: 1 } };
    return prompt;
  };

  it("reads intent, models, seeds and the anchor geometry and length", () => {
    const selection = visualNativeSelection(tuned());
    expect(selection.intent).toBe("A");
    expect(selection.models.length).toBeGreaterThanOrEqual(1);
    expect(selection.seeds.length).toBeGreaterThanOrEqual(1);
    expect(selection.width).toEqual({ kind: "literal", value: 1344 });
    expect(selection.height).toEqual({ kind: "literal", value: 768 });
    expect(selection.length).toEqual({ kind: "literal", value: 124 });
  });

  it("reports each field independently", () => {
    const base = visualNativeSelection(tuned());
    expect(visualNativeParityFields(base, base)).toEqual({
      intent: true,
      models: true,
      seeds: true,
      width: true,
      height: true,
      length: true,
    });
    expect(
      visualNativeParityFields(base, visualNativeSelection(tuned("B", 1280))),
    ).toEqual({
      intent: false,
      models: true,
      seeds: true,
      width: false,
      height: true,
      length: true,
    });
    const reseeded = tuned();
    reseeded["982"]!.inputs.seed = 2;
    expect(
      visualNativeParityFields(base, visualNativeSelection(reseeded)),
    ).toMatchObject({ seeds: false, models: true, width: true });
    const swapped = tuned();
    swapped["981"]!.inputs.unet_name = "other.safetensors";
    expect(
      visualNativeParityFields(base, visualNativeSelection(swapped)),
    ).toMatchObject({ models: false, seeds: true });
  });

  it("summarises the anchor length without the upstream graph", () => {
    expect(visualAnchorLength(visualNativeSelection(tuned()))).toEqual({
      kind: "literal",
      value: 124,
    });
    const linked = tuned();
    linked["983"] = { class_type: "PrimitiveInt", inputs: { value: 124 } };
    linked[idOf(linked, "MiniMaxH3ReferenceToVideo")]!.inputs.length = [
      "983",
      0,
    ];
    expect(visualAnchorLength(visualNativeSelection(linked))).toEqual({
      kind: "connection",
      value: null,
    });
    const text = tuned();
    text[idOf(text, "MiniMaxH3ReferenceToVideo")]!.inputs.length = "124";
    expect(visualAnchorLength(visualNativeSelection(text))).toEqual({
      kind: "other",
      value: null,
    });
  });

  it("does not depend on node ids", () => {
    const prompt = tuned();
    const renumbered = Object.fromEntries(
      Object.entries(structuredClone(prompt)).map(([id, node]) => [
        `n${id}`,
        node,
      ]),
    ) as Record<string, Node>;
    for (const node of Object.values(renumbered))
      for (const [key, value] of Object.entries(node.inputs))
        if (
          Array.isArray(value) &&
          value.length === 2 &&
          typeof value[1] === "number"
        )
          node.inputs[key] = [`n${String(value[0])}`, value[1]];
    expect(
      visualNativeParityFields(
        visualNativeSelection(prompt),
        visualNativeSelection(renumbered),
      ),
    ).toEqual({
      intent: true,
      models: true,
      seeds: true,
      width: true,
      height: true,
      length: true,
    });
  });

  it("requires exactly one anchor and one request with a text intent", () => {
    const refused = "one real native anchor and Context intent are required";
    const none = compiledOf(["image"]);
    delete none[idOf(none, REQUEST)];
    expect(() => visualNativeSelection(none)).toThrow(refused);
    const two = tuned();
    two["983"] = structuredClone(two[idOf(two, REQUEST)]!);
    expect(() => visualNativeSelection(two)).toThrow(refused);
    const noText = tuned();
    noText[idOf(noText, REQUEST)]!.inputs.user_intent = ["1", 0];
    expect(() => visualNativeSelection(noText)).toThrow(refused);
    const noAnchor = tuned();
    delete noAnchor[idOf(noAnchor, "MiniMaxH3ReferenceToVideo")];
    expect(() => visualNativeSelection(noAnchor)).toThrow(refused);
  });

  it("refuses a cyclic connection", () => {
    const prompt = tuned();
    prompt["981"]!.inputs.loop = ["982", 0];
    prompt["982"]!.inputs.model = ["981", 0];
    expect(() => visualNativeSelection(prompt)).toThrow(
      "invalid native parity graph",
    );
  });
});

describe("visual Context-only prompt", () => {
  const shellType = "comfyui_h3_context.H3Context.ProductShell";
  const registryType = "comfyui_h3_context.H3Context.ReferenceRegistry";
  const canvas = (): Record<string, Node> => ({
    "1": { class_type: "LoadImage", inputs: { image: "a/b.png" } },
    "2": { class_type: "LoadVideo", inputs: { file: "a/b.mp4" } },
    "3": {
      class_type: registryType,
      inputs: { "images.image0": ["1", 0], "videos.video0": ["2", 0] },
    },
    "4": {
      class_type: "comfyui_h3_context.H3Context.Request",
      inputs: { user_intent: "x", duration_seconds: ["5", 0] },
    },
    "5": { class_type: "PrimitiveFloat", inputs: { value: 5 } },
    "6": {
      class_type: "comfyui_h3_context.H3Context.Plan",
      inputs: { request: ["4", 0], reference_registry: ["3", 0] },
    },
    "7": { class_type: shellType, inputs: { report: ["6", 0] } },
    "8": { class_type: "GetVideoComponents", inputs: { video: ["2", 0] } },
    "9": {
      class_type: "MiniMaxH3ReferenceToVideo",
      inputs: { "ref_videos.ref_video_0": ["8", 0] },
    },
    "10": { class_type: "UNETLoader", inputs: { unet_name: "u" } },
  });

  it("keeps the shell closure with its loaders and drops every native node", () => {
    const { prompt, shellId } = visualContextOnlyPrompt(canvas());
    expect(shellId).toBe("7");
    expect(Object.keys(prompt).sort()).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
  });

  it("stops on an execution node inside the closure, a missing or second shell and no registry", () => {
    const loading = canvas();
    loading["6"]!.inputs.model = ["10", 0];
    expect(() => visualContextOnlyPrompt(loading)).toThrow(
      "model-free Context bootstrap contains an execution node",
    );
    const none = canvas();
    delete none["7"];
    expect(() => visualContextOnlyPrompt(none)).toThrow(
      "one original shell is required",
    );
    const two = canvas();
    two["11"] = { class_type: shellType, inputs: { report: ["6", 0] } };
    expect(() => visualContextOnlyPrompt(two)).toThrow(
      "one original shell is required",
    );
    const bare = canvas();
    delete bare["3"];
    bare["6"]!.inputs = { request: ["4", 0] };
    expect(() => visualContextOnlyPrompt(bare)).toThrow(
      "the Context closure has no reference registry",
    );
  });

  it("refuses a dangling link", () => {
    const dangling = canvas();
    dangling["6"]!.inputs.reference_registry = ["99", 0];
    expect(() => visualContextOnlyPrompt(dangling)).toThrow();
  });
});

describe("visual host outcome classifier", () => {
  const success: VisualOutcomeInput = {
    stage: "complete",
    startAccepted: true,
    admissionRefused: false,
    parentState: "succeeded",
    failureCode: null,
    childStates: ["complete", "complete"],
    assemblyState: "succeeded",
    captureGap: false,
    cleanupErrors: [],
    primaryFailed: false,
    expectedChildren: 2,
    templateRefused: null,
    accelerationFailed: false,
  };
  const failed = (change: Partial<VisualOutcomeInput>): VisualOutcomeInput => ({
    ...success,
    primaryFailed: true,
    ...change,
  });
  const result = (input: VisualOutcomeInput) => {
    const outcome = classifyVisualHostOutcome(input);
    return [outcome.category, outcome.disposition];
  };

  it("passes only a complete success with clean observation and teardown", () => {
    expect(result(success)).toEqual(["success", "PASS"]);
    expect(result({ ...success, captureGap: true })).toEqual([
      "capture_gap",
      "INCONCLUSIVE",
    ]);
    expect(
      result({ ...success, cleanupErrors: ["workspace_release_failed"] }),
    ).toEqual(["teardown_failure", "FAIL"]);
  });

  it("never passes a finished parent that is not succeeded or an incomplete chain", () => {
    for (const change of [
      { parentState: "cancelled" },
      { assemblyState: "failed" },
      { childStates: ["complete"] },
      { childStates: ["complete", "pending"] },
      { startAccepted: false },
      { failureCode: "sequence_media_changed" },
    ] as Partial<VisualOutcomeInput>[])
      expect(
        classifyVisualHostOutcome({ ...success, ...change }).disposition,
      ).not.toBe("PASS");
  });

  it("maps every failure stage to its section 8.2 category", () => {
    expect(
      result(
        failed({
          stage: "planning",
          startAccepted: false,
          admissionRefused: true,
        }),
      ),
    ).toEqual(["admission_refusal", "FAIL"]);
    for (const stage of ["bootstrap", "planning", "readiness"] as const)
      expect(
        result(
          failed({
            stage,
            startAccepted: false,
            parentState: null,
            childStates: [],
          }),
        ),
      ).toEqual(["preparation_failure", "FAIL"]);
    expect(
      result(
        failed({
          stage: "start",
          startAccepted: false,
          parentState: null,
          childStates: [],
        }),
      ),
    ).toEqual(["start_refusal", "FAIL"]);
    expect(
      result(
        failed({
          stage: "children",
          parentState: "paused_failure",
          failureCode: "sequence_media_changed",
        }),
      ),
    ).toEqual(["prepared_child_failure", "FAIL"]);
    expect(
      result(
        failed({
          stage: "children",
          parentState: "paused_failure",
          failureCode: "child_failed",
        }),
      ),
    ).toEqual(["child_execution_failure", "FAIL"]);
    for (const parentState of [
      "cancelled",
      "paused_client_absent",
      "paused_unknown_ownership",
      "paused_canvas_drift",
    ])
      expect(result(failed({ stage: "children", parentState }))).toEqual([
        "paused_or_cancelled",
        "FAIL",
      ]);
    expect(
      result(failed({ stage: "children", parentState: "active" })),
    ).toEqual(["child_execution_failure", "FAIL"]);
    for (const stage of ["assembly", "capture"] as const)
      expect(result(failed({ stage, assemblyState: "failed" }))).toEqual([
        "assembly_failure",
        "FAIL",
      ]);
  });

  it("stops a refused template before the product runs and never calls it a pass or a product failure", () => {
    for (const templateRefused of [
      "base_mismatch",
      "structure_refused",
      "unavailable",
    ] as const)
      expect(
        result(
          failed({
            stage: "bootstrap",
            startAccepted: false,
            parentState: null,
            childStates: [],
            templateRefused,
          }),
        ),
      ).toEqual(["template_precondition", "INCONCLUSIVE"]);
    // A refusal that is only noticed after Start is not an expected precondition stop.
    expect(
      result(failed({ stage: "children", templateRefused: "base_mismatch" })),
    ).toEqual(["unclassified", "CAPTURE_GAP"]);
    expect(
      result({
        ...success,
        templateRefused: "base_mismatch",
      }).at(1),
    ).not.toBe("PASS");
  });

  it("fails a queued child that lacks the acceleration, only once Start was accepted", () => {
    expect(
      result(failed({ stage: "children", accelerationFailed: true })),
    ).toEqual(["acceleration_missing", "FAIL"]);
    expect(
      result(
        failed({
          stage: "children",
          parentState: "paused_failure",
          failureCode: "child_failed",
          accelerationFailed: true,
        }),
      ),
    ).toEqual(["acceleration_missing", "FAIL"]);
    expect(
      result(
        failed({
          stage: "start",
          startAccepted: false,
          parentState: null,
          childStates: [],
          accelerationFailed: true,
        }),
      ),
    ).toEqual(["unclassified", "CAPTURE_GAP"]);
    expect(result({ ...success, accelerationFailed: true }).at(1)).not.toBe(
      "PASS",
    );
  });

  it("turns every combination it does not recognise into CAPTURE_GAP", () => {
    expect(result(failed({ templateRefused: "applied" as never }))).toEqual([
      "unclassified",
      "CAPTURE_GAP",
    ]);
    expect(result(failed({ stage: "bogus" as never }))).toEqual([
      "unclassified",
      "CAPTURE_GAP",
    ]);
    expect(result(failed({ parentState: "expired" }))).toEqual([
      "unclassified",
      "CAPTURE_GAP",
    ]);
    expect(result(failed({ failureCode: "Bad Code!" }))).toEqual([
      "unclassified",
      "CAPTURE_GAP",
    ]);
    // No primary failure and no success is a result the apparatus cannot explain.
    expect(result({ ...success, assemblyState: null })).toEqual([
      "unclassified",
      "CAPTURE_GAP",
    ]);
    expect(
      result(failed({ stage: "complete", parentState: "active" })),
    ).toEqual(["unclassified", "CAPTURE_GAP"]);
  });
});

describe("visual request census", () => {
  it("keeps only uncapped aggregate counts before Start", () => {
    const census = createRequestCensus();
    for (let index = 0; index < 2000; index++)
      census.observe("GET", "/api/queue", index);
    census.observe("POST", "/api/prompt", 5);
    census.observe("WEIRD", "/h3-context/v1/input/geometry", 6);
    const report = census.report();
    expect(report.beforeStart).toEqual({
      "identity:OTHER": 1,
      "other:GET": 2000,
      "prompt:POST": 1,
    });
    expect(report.afterStartTotal).toBe(0);
    expect(report.rows).toEqual([]);
    expect(report.overflow).toBe(false);
  });

  it("bounds the rows after Start by count and by bytes and flags the overflow", () => {
    const byCount = createRequestCensus();
    byCount.markStart();
    for (let index = 0; index < 600; index++)
      byCount.observe("GET", "/history/x", index);
    expect(byCount.report()).toMatchObject({
      afterStartTotal: 600,
      afterStartRows: 512,
      overflow: true,
    });
    const byBytes = createRequestCensus({ entries: 512, bytes: 100 });
    byBytes.markStart();
    for (let index = 0; index < 10; index++)
      byBytes.observe("GET", "/view", 123456 + index);
    const report = byBytes.report();
    expect(report.overflow).toBe(true);
    expect(report.afterStartBytes).toBeLessThanOrEqual(100);
    expect(report.afterStartTotal).toBe(10);
    const exact = createRequestCensus();
    exact.markStart();
    exact.observe("GET", "/view", 1);
    expect(exact.report().overflow).toBe(false);
  });

  it("classifies by the producer route constants and never records a path", () => {
    expect(censusFamily("/api/prompt")).toBe("prompt");
    expect(censusFamily("/h3-context/v1/production/planning/action")).toBe(
      "planning",
    );
    expect(censusFamily("/h3-context/v1/production/action")).toBe("production");
    expect(censusFamily("/h3-context/v1/input/geometry")).toBe("identity");
    expect(censusFamily("/history/abc")).toBe("history");
    expect(censusFamily("/view")).toBe("view");
    expect(censusFamily("/anything/else")).toBe("other");
    const census = createRequestCensus();
    census.markStart();
    census.observe("POST", "/api/prompt", 1);
    expect(JSON.stringify(census.report())).not.toContain("/api");
  });
});

// The host window collector reads these two bodies out of the row observation. Each snapshot is the
// body the helper itself builds, so the collector is qualified against the producer and never
// against a hand-written shape; a change of either helper fails here before it can reach a window.
describe("producer-built observation bodies", () => {
  const base: VisualOutcomeInput = {
    stage: "complete",
    startAccepted: true,
    admissionRefused: false,
    parentState: "succeeded",
    failureCode: null,
    childStates: ["complete", "complete"],
    assemblyState: "succeeded",
    captureGap: false,
    cleanupErrors: [],
    primaryFailed: false,
    expectedChildren: 2,
    templateRefused: null,
    accelerationFailed: false,
  };
  const failure = (
    change: Partial<VisualOutcomeInput>,
  ): VisualOutcomeInput => ({
    ...base,
    primaryFailed: true,
    ...change,
  });
  const OUTCOMES: Array<[string, VisualOutcomeInput]> = [
    ["success", base],
    ["capture_gap", { ...base, captureGap: true }],
    [
      "teardown_failure",
      { ...base, cleanupErrors: ["workspace_release_failed"] },
    ],
    [
      "admission_refusal",
      failure({
        stage: "planning",
        startAccepted: false,
        admissionRefused: true,
      }),
    ],
    [
      "preparation_failure",
      failure({
        stage: "readiness",
        startAccepted: false,
        parentState: null,
        childStates: [],
      }),
    ],
    [
      "start_refusal",
      failure({
        stage: "start",
        startAccepted: false,
        parentState: null,
        childStates: [],
      }),
    ],
    [
      "prepared_child_failure",
      failure({
        stage: "children",
        parentState: "paused_failure",
        failureCode: "sequence_media_changed",
      }),
    ],
    [
      "child_execution_failure",
      failure({
        stage: "children",
        parentState: "paused_failure",
        failureCode: "child_failed",
      }),
    ],
    [
      "paused_or_cancelled",
      failure({ stage: "children", parentState: "cancelled" }),
    ],
    [
      "assembly_failure",
      failure({ stage: "assembly", assemblyState: "failed" }),
    ],
    [
      "template_precondition",
      failure({
        stage: "bootstrap",
        startAccepted: false,
        parentState: null,
        childStates: [],
        templateRefused: "base_mismatch",
      }),
    ],
    [
      "acceleration_missing",
      failure({ stage: "children", accelerationFailed: true }),
    ],
    ["unclassified", failure({ stage: "bogus" as never })],
  ];

  it.each(OUTCOMES)("snapshots the %s outcome", async (name, input) => {
    await expect(
      `${JSON.stringify(classifyVisualHostOutcome(input), null, 2)}\n`,
    ).toMatchFileSnapshot(
      `./fixtures/visual_host_observation/outcome-${name}.json`,
    );
  });

  it.each(VISUAL_SETS.map((kinds) => [label(kinds), kinds] as const))(
    "snapshots the reference fields of the %s child",
    async (name, kinds) => {
      await expect(
        `${JSON.stringify(visualReferenceFields(compiledOf(kinds), counts(kinds)), null, 2)}\n`,
      ).toMatchFileSnapshot(
        `./fixtures/visual_host_observation/reference-fields-${name.replace("+", "-")}.json`,
      );
    },
  );

  it("snapshots the census reports of an empty, a bounded and an overflowing row", async () => {
    const empty = createRequestCensus();
    const bounded = createRequestCensus();
    bounded.observe("GET", "/api/queue", 1);
    bounded.markStart();
    bounded.observe("POST", "/api/prompt", 10);
    bounded.observe("GET", "/history/x", 20);
    const overflowing = createRequestCensus({ entries: 2, bytes: 65_536 });
    overflowing.markStart();
    for (let index = 0; index < 3; index++)
      overflowing.observe("GET", "/view", 100 + index);
    for (const [name, census] of [
      ["empty", empty],
      ["bounded", bounded],
      ["overflow", overflowing],
    ] as const)
      await expect(
        `${JSON.stringify(census.report(), null, 2)}\n`,
      ).toMatchFileSnapshot(
        `./fixtures/visual_host_observation/census-${name}.json`,
      );
  });
});

// The pinned Ref2VA template wires one PrimitiveBoolean ("Enable Lightning LoRA") to the `switch`
// input of the model switch and of the steps switch. The hermetic document below keeps only that
// wiring and a pretty-printed layout like the host's file; the real bytes are read under the opt-in
// below, never copied into the repository.
type Doc = {
  nodes: Array<Record<string, unknown>>;
  links: unknown[][];
};
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const miniTemplate = (change?: (doc: Doc) => void): Buffer => {
  const doc: Doc = {
    nodes: [
      {
        id: 141,
        type: "ComfySwitchNode",
        title: "If/Else Switch (model)",
        inputs: [{ name: "on_false" }, { name: "on_true" }, { name: "switch" }],
        widgets_values: [false],
      },
      {
        id: 142,
        type: "ComfySwitchNode",
        title: "If/Else Switch (Steps)",
        inputs: [{ name: "on_false" }, { name: "on_true" }, { name: "switch" }],
        widgets_values: [false],
      },
      {
        id: 146,
        type: "PrimitiveBoolean",
        title: "Boolean (Enable Lightning LoRA)",
        inputs: [],
        widgets_values: [false],
      },
      { id: 116, type: "MarkdownNote", widgets_values: ["a note é"] },
    ],
    links: [
      [290, 146, 0, 141, 2, "BOOLEAN"],
      [291, 146, 0, 142, 2, "BOOLEAN"],
    ],
  };
  change?.(doc);
  return Buffer.from(JSON.stringify(doc, null, 2), "utf8");
};

describe("visual template variant", () => {
  it("turns on the one Lightning default and changes nothing else", () => {
    const original = miniTemplate();
    const { observation, body } = visualTemplateVariant(
      original,
      sha(original),
    );
    expect(observation).toEqual({
      status: "applied",
      name: "video_minimax_h3_r2v",
      originalSHA256: sha(original),
      variedSHA256: sha(Buffer.from(body!, "utf8")),
      changedPaths: ["nodes[2].widgets_values[0]"],
      switchLinks: 2,
    });
    const before = JSON.parse(original.toString("utf8")) as Doc;
    const after = JSON.parse(body!) as Doc;
    expect(after.nodes[2]!.widgets_values).toEqual([true]);
    // The switches keep their own stored value: the link, not the widget, decides.
    expect(after.nodes[0]!.widgets_values).toEqual([false]);
    expect(after.nodes[1]!.widgets_values).toEqual([false]);
    after.nodes[2]!.widgets_values = [false];
    expect(after).toEqual(before);
    expect(observation.variedSHA256).not.toBe(observation.originalSHA256);
  });

  it("refuses any body that is not the frozen original before it parses it", () => {
    const original = miniTemplate();
    const other = miniTemplate((doc) => {
      doc.nodes[3]!.widgets_values = ["another note"];
    });
    for (const expected of [sha(other), "abc", "A".repeat(64), ""]) {
      const outcome = visualTemplateVariant(original, expected);
      expect(outcome.body).toBeNull();
      expect(outcome.observation).toEqual({
        status: "base_mismatch",
        name: "video_minimax_h3_r2v",
        originalSHA256: sha(original),
        variedSHA256: null,
        changedPaths: [],
        switchLinks: 0,
      });
    }
    // Invalid bytes under a matching hash are a structure refusal, not a crash.
    for (const bytes of [
      Buffer.from([0xff, 0xfe, 0x00]),
      Buffer.from("not json", "utf8"),
      Buffer.from("[]", "utf8"),
      Buffer.from('{"nodes":[],"links":{}}', "utf8"),
    ])
      expect(visualTemplateVariant(bytes, sha(bytes))).toMatchObject({
        body: null,
        observation: { status: "structure_refused", switchLinks: 0 },
      });
  });

  it("refuses a structure that is not the pinned wiring, however the hash matches", () => {
    const wirings: Array<[string, (doc: Doc) => void]> = [
      ["no Lightning Boolean", (doc) => doc.nodes.splice(2, 1)],
      [
        "a second Lightning Boolean",
        (doc) => doc.nodes.push({ ...doc.nodes[2]!, id: 147 }),
      ],
      [
        "a Boolean that is already on",
        (doc) => {
          doc.nodes[2]!.widgets_values = [true];
        },
      ],
      [
        "a Boolean with another title",
        (doc) => {
          doc.nodes[2]!.title = "Boolean";
        },
      ],
      [
        "a Boolean with no stored value",
        (doc) => {
          doc.nodes[2]!.widgets_values = [];
        },
      ],
      ["a Boolean wired to one switch only", (doc) => doc.links.pop()],
      [
        "a Boolean wired to a node that is not a switch",
        (doc) => {
          doc.nodes[1]!.type = "PrimitiveInt";
        },
      ],
      [
        "a Boolean wired to a switch through another socket",
        (doc) => {
          doc.links[1]![4] = 1;
        },
      ],
      [
        "a third switch following the Boolean",
        (doc) => {
          doc.nodes.push({ ...doc.nodes[1]!, id: 143 });
          doc.links.push([292, 146, 0, 143, 2, "BOOLEAN"]);
        },
      ],
    ];
    for (const [name, change] of wirings) {
      const bytes = miniTemplate(change);
      const outcome = visualTemplateVariant(bytes, sha(bytes));
      expect([name, outcome.observation.status, outcome.body]).toEqual([
        name,
        "structure_refused",
        null,
      ]);
    }
  });

  it("reports an unavailable template with no hash", () => {
    expect(unavailableTemplateVariant()).toEqual({
      status: "unavailable",
      name: "video_minimax_h3_r2v",
      originalSHA256: null,
      variedSHA256: null,
      changedPaths: [],
      switchLinks: 0,
    });
  });

  // Opt-in: set H3_CONTEXT_VISUAL_TEMPLATE_FILE to the host's installed template to read its real
  // bytes. Nothing is written, and nothing from the file enters the repository.
  const realFile = process.env.H3_CONTEXT_VISUAL_TEMPLATE_FILE;
  it.skipIf(!realFile)(
    "applies to the real installed template with exactly the Lightning wiring",
    async () => {
      const { readFileSync } = await import("node:fs");
      const bytes = readFileSync(realFile!);
      const { observation, body } = visualTemplateVariant(bytes, sha(bytes));
      expect(observation.status).toBe("applied");
      expect(observation.switchLinks).toBe(2);
      expect(observation.changedPaths).toHaveLength(1);
      const real = JSON.parse(bytes.toString("utf8")) as Doc;
      const varied = JSON.parse(body!) as Doc;
      const toggle = real.nodes.findIndex(
        (node) => node.title === "Boolean (Enable Lightning LoRA)",
      );
      expect(varied.nodes[toggle]!.widgets_values).toEqual([true]);
      // The real graph: the Boolean feeds both switches, whose true branches are the LoRA loader and
      // the 4-step integer, and whose false branches are the plain model and the 20-step integer.
      const byId = new Map(real.nodes.map((node) => [node.id, node]));
      const fed = real.links.filter(
        (edge) => edge[1] === real.nodes[toggle]!.id,
      );
      expect(fed).toHaveLength(2);
      const branches = (switchId: unknown) =>
        Object.fromEntries(
          real.links
            .filter((edge) => edge[3] === switchId)
            .map((edge) => [
              (byId.get(switchId)!.inputs as Array<{ name: string }>)[
                Number(edge[4])
              ]!.name,
              byId.get(edge[1])!,
            ]),
        ) as Record<string, Record<string, unknown>>;
      const [modelSwitch, stepsSwitch] = fed.map((edge) =>
        branches(edge[3]),
      ) as Array<Record<string, Record<string, unknown>>>;
      const ofKind = (type: string) =>
        [modelSwitch!, stepsSwitch!].find(
          (branch) => branch.on_true?.type === type,
        );
      expect(ofKind("LoraLoaderModelOnly")!.on_false!.type).toBe("UNETLoader");
      expect(ofKind("PrimitiveInt")!.on_true!.widgets_values).toEqual([
        4,
        "fixed",
      ]);
      expect(ofKind("PrimitiveInt")!.on_false!.widgets_values).toEqual([
        20,
        "fixed",
      ]);
    },
  );
});

describe("visual acceleration reader over compiled children", () => {
  const LORA =
    "turbo\\Minimax_H3_Ref2V_Turbo_4Step_v0.1_ComfyUI_BF16.safetensors";
  type Change = {
    on?: boolean | "literal";
    steps?: unknown;
    lora?: string;
    strength?: number;
    guider?: "direct" | "absent" | "second";
    scheduler?: "absent";
  };
  // The producer-built child plus the Lightning subgraph in the compiled form the accepted host
  // journey reads: switches link `switch`, `on_false` and `on_true`; primitives carry `value`.
  const child = (change: Change = {}) => {
    const prompt = compiledOf(["image"]);
    const anchor = idOf(prompt, "MiniMaxH3ReferenceToVideo");
    const on = change.on ?? true;
    Object.assign(prompt, {
      L127: {
        class_type: "UNETLoader",
        inputs: { unet_name: "unet.safetensors", weight_dtype: "default" },
      },
      L145: {
        class_type: "LoraLoaderModelOnly",
        inputs: {
          model: ["L127", 0],
          lora_name: change.lora ?? LORA,
          strength_model: change.strength ?? 1,
        },
      },
      L146: { class_type: "PrimitiveBoolean", inputs: { value: on === true } },
      L141: {
        class_type: "ComfySwitchNode",
        inputs: {
          switch: on === "literal" ? true : ["L146", 0],
          on_false: ["L127", 0],
          on_true: ["L145", 0],
        },
      },
      L143: { class_type: "PrimitiveInt", inputs: { value: 20 } },
      L144: {
        class_type: "PrimitiveInt",
        inputs: { value: change.steps ?? 4 },
      },
      L142: {
        class_type: "ComfySwitchNode",
        inputs: {
          switch: on === "literal" ? true : ["L146", 0],
          on_false: ["L143", 0],
          on_true: ["L144", 0],
        },
      },
    });
    if (change.scheduler !== "absent")
      prompt.L124 = {
        class_type: "BasicScheduler",
        inputs: {
          model: ["L127", 0],
          scheduler: "simple",
          steps: ["L142", 0],
          denoise: 1,
        },
      };
    if (change.guider !== "absent")
      prompt.L126 = {
        class_type: "BasicGuider",
        inputs: {
          model: change.guider === "direct" ? ["L127", 0] : ["L141", 0],
          conditioning: [anchor, 0],
        },
      };
    if (change.guider === "second")
      prompt.L127b = {
        class_type: "BasicGuider",
        inputs: { model: ["L141", 0], conditioning: [anchor, 0] },
      };
    return prompt;
  };
  const read = (change?: Change) => visualAccelerationFields(child(change));

  it("holds for the LoRA on the guider's model path with 4 steps, whatever the folder or case", () => {
    expect(read()).toEqual({
      guiders: 1,
      schedulers: 1,
      switchValue: true,
      loraOnGuiderPath: true,
      loraWeightOfficial: true,
      loraStrengthOne: true,
      stepsSwitchValue: true,
      steps: 4,
    });
    expect(visualAccelerationHolds(read())).toBe(true);
    expect(visualAccelerationHolds(read({ on: "literal" }))).toBe(true);
    expect(
      visualAccelerationHolds(
        read({
          lora: "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
        }),
      ),
    ).toBe(true);
  });

  it("accepts every step count the owner allows and no other", () => {
    for (const steps of [1, 4, 6, 8])
      expect(visualAccelerationHolds(read({ steps }))).toBe(true);
    for (const steps of [0, 9, 20, -1, 4.5, "4", true])
      expect(visualAccelerationHolds(read({ steps }))).toBe(false);
  });

  it("fails the template's own default, which queues 20 steps without the LoRA", () => {
    expect(read({ on: false })).toEqual({
      guiders: 1,
      schedulers: 1,
      switchValue: false,
      loraOnGuiderPath: false,
      loraWeightOfficial: false,
      loraStrengthOne: false,
      stepsSwitchValue: false,
      steps: 20,
    });
    expect(visualAccelerationHolds(read({ on: false }))).toBe(false);
  });

  it("fails a LoRA that is not the official weight, not at strength one or off the guider's path", () => {
    expect(
      visualAccelerationHolds(read({ lora: "other_turbo_4step.safetensors" })),
    ).toBe(false);
    expect(visualAccelerationHolds(read({ lora: `${LORA}.bak` }))).toBe(false);
    expect(visualAccelerationHolds(read({ strength: 0.5 }))).toBe(false);
    // Fed straight from the loader, the switch never sees the LoRA.
    expect(read({ guider: "direct" })).toMatchObject({
      switchValue: null,
      loraOnGuiderPath: false,
    });
    expect(visualAccelerationHolds(read({ guider: "direct" }))).toBe(false);
  });

  it("requires exactly one guider and one scheduler", () => {
    for (const change of [
      { guider: "absent" },
      { guider: "second" },
      { scheduler: "absent" },
    ] as const)
      expect(visualAccelerationHolds(read(change))).toBe(false);
  });

  it("refuses a prompt that is not a plain prompt and never copies a host name", () => {
    expect(() => visualAccelerationFields([])).toThrow();
    expect(() => visualAccelerationFields({ a: { inputs: {} } })).toThrow();
    expect(JSON.stringify(read())).not.toMatch(/turbo|safetensors|\\\\/i);
  });

  it("snapshots the acceleration fields of the owner's child, the default child and a slow child", async () => {
    for (const [name, change] of [
      ["lightning", {}],
      ["default", { on: false }],
      ["steps-20", { steps: 20 }],
    ] as const)
      await expect(
        `${JSON.stringify(read(change), null, 2)}\n`,
      ).toMatchFileSnapshot(
        `./fixtures/visual_host_observation/acceleration-${name}.json`,
      );
  });

  it("snapshots the template variant observations of every status", async () => {
    const original = miniTemplate();
    const wrong = miniTemplate((doc) => {
      doc.nodes.splice(2, 1);
    });
    for (const [name, observation] of [
      ["applied", visualTemplateVariant(original, sha(original)).observation],
      [
        "base_mismatch",
        visualTemplateVariant(original, sha(wrong)).observation,
      ],
      [
        "structure_refused",
        visualTemplateVariant(wrong, sha(wrong)).observation,
      ],
      ["unavailable", unavailableTemplateVariant()],
    ] as const) {
      // The pinned secret scanner flags any quoted 64-digit hex string, so the snapshot keeps the
      // closed shape and masks each digest to zeros. The exact digests are asserted above, against
      // the bytes they were taken from.
      for (const digest of [
        observation.originalSHA256,
        observation.variedSHA256,
      ])
        if (digest !== null) expect(digest).toMatch(/^[0-9a-f]{64}$/);
      await expect(
        `${JSON.stringify(observation, null, 2).replace(/[0-9a-f]{64}/g, "0".repeat(64))}\n`,
      ).toMatchFileSnapshot(
        `./fixtures/visual_host_observation/template-variant-${name}.json`,
      );
    }
  });
});
