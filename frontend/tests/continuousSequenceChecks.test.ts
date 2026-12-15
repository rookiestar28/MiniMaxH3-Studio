import { describe, expect, it } from "vitest";

import {
  assemblyBlocker,
  assemblyOffer,
  assetFrameCounts,
  boundaryMilliseconds,
  bootstrapPublished,
  childExecutionError,
  childPublication,
  continuityProblems,
  executionJoinProblems,
  generatedFrames,
  importedOriginalProblems,
  IMPORT_ENTRY_LIMIT,
  isSequenceStopState,
  ordinalWords,
  PIN_FRAMES,
  PLANNED_ROW,
  plannedRow,
  publishedName,
  receiptFingerprint,
  ROWS,
  rowPlan,
  SEQUENCE_STOP_STATES,
  sequenceStopMessage,
  summarizeChild,
  type ImportedOriginal,
  type QueuedNode,
} from "./e2e/host/continuousSequenceChecks";

// Offline cases for every check the continuous-sequence host journey makes on a value the supplied
// host or the product returns after a UI step. Each fixture takes the shape the Windows host or the
// product's own code gives; the source lines are named beside it.

const HEX16 = "0123456789abcdef";
const HEX32 = HEX16.repeat(2);

/** A child's `/history` entry as ComfyUI 0.47 on Windows writes it. */
function windowsHistoryEntry(
  overrides: Partial<{
    statusStr: string;
    images: Array<Record<string, unknown>>;
  }> = {},
) {
  return {
    prompt: [],
    outputs: {
      // SaveVideo: `ui.PreviewVideo([ui.SavedResult(file, subfolder, output)])`
      // (comfy_extras/nodes_video.py:206); `subfolder` from `os.path.normpath`
      // (folder_paths.py:556), so with "\" on Windows.
      "57": {
        images: overrides.images ?? [
          {
            filename: `${HEX16}_00001_.mp4`,
            subfolder: `video\\h3-context\\managed.${HEX32}`,
            type: "output",
          },
        ],
        animated: [true],
      },
    },
    status: {
      // main.py:395 and execution.py:701 (`int(time.time() * 1000)`), 763, 857.
      status_str: overrides.statusStr ?? "success",
      completed: true,
      messages: [
        ["execution_start", { prompt_id: "p", timestamp: 1_764_900_000_000 }],
        ["execution_cached", { prompt_id: "p", nodes: [], timestamp: 1 }],
        ["execution_success", { prompt_id: "p", timestamp: 1_764_900_300_000 }],
      ],
    },
    meta: {},
  };
}

describe("the published name of a child (R3)", () => {
  it("takes a Windows subfolder in its slash form", () => {
    expect(
      publishedName(
        `${HEX16}_00001_.mp4`,
        `video\\h3-context\\managed.${HEX32}`,
      ),
    ).toBe(`video/h3-context/managed.${HEX32}`);
    expect(publishedName("a.mp4", "video/h3-context")).toBe("video/h3-context");
    expect(publishedName("a.mp4", "")).toBe("");
  });

  it.each([
    ["a .. part", "video\\..\\secret"],
    ["a .. part with slashes", "video/../secret"],
    ["a bare ..", ".."],
    ["a . part", "video\\.\\h3"],
    ["an empty part", "a//b"],
    ["an empty part from backslashes", "a\\\\b"],
    ["a leading slash", "/video"],
    ["a trailing slash", "video/"],
    ["a drive letter", "C:\\video"],
    ["a colon", "video:stream"],
    ["a leading UNC prefix", "\\\\server\\share"],
    ["a space", "video\\h3 context"],
  ])("refuses %s in the subfolder", (_name, subfolder) => {
    expect(() => publishedName("a.mp4", subfolder)).toThrow(
      "a published name is outside the closed character set",
    );
  });

  it.each(["..", ".", "a/b.mp4", "a\\b.mp4", "C:a.mp4", ""])(
    "refuses the filename %j",
    (filename) => {
      expect(() => publishedName(filename, "video")).toThrow(
        "a published name is outside the closed character set",
      );
    },
  );
});

describe("a child's history entry", () => {
  it("names one video and keeps the host's own subfolder for /view", () => {
    const published = childPublication(windowsHistoryEntry());
    expect(published.view).toEqual({
      filename: `${HEX16}_00001_.mp4`,
      subfolder: `video\\h3-context\\managed.${HEX32}`,
      type: "output",
    });
    expect(published.video).toBe(
      `video/h3-context/managed.${HEX32}/${HEX16}_00001_.mp4`,
    );
    expect(published.executionStartMs).toBe(1_764_900_000_000);
    expect(published.executionEndMs).toBe(1_764_900_300_000);
  });

  it("counts a repeated listing of the same video once", () => {
    const image = {
      filename: "a.mp4",
      subfolder: "video\\h3-context",
      type: "output",
    };
    expect(
      childPublication(windowsHistoryEntry({ images: [image, { ...image }] }))
        .video,
    ).toBe("video/h3-context/a.mp4");
  });

  it("refuses an entry that is not a success, or with no or two videos", () => {
    expect(() =>
      childPublication(windowsHistoryEntry({ statusStr: "error" })),
    ).toThrow("not a success");
    expect(() => childPublication(windowsHistoryEntry({ images: [] }))).toThrow(
      "published 0 videos",
    );
    expect(() =>
      childPublication(
        windowsHistoryEntry({
          images: [
            { filename: "a.mp4", subfolder: "v", type: "output" },
            { filename: "b.mp4", subfolder: "v", type: "output" },
          ],
        }),
      ),
    ).toThrow("published 2 videos");
    expect(() => childPublication(undefined)).toThrow("not a success");
  });

  it("keeps a run window it cannot read as null", () => {
    const entry = windowsHistoryEntry();
    entry.status.messages = [["execution_start", { prompt_id: "p" }]] as never;
    const published = childPublication(entry);
    expect([published.executionStartMs, published.executionEndMs]).toEqual([
      null,
      null,
    ]);
  });
});

describe("the Context bootstrap's history entry", () => {
  it("is published once node 6 lists its workspace output", () => {
    expect(
      bootstrapPublished({ outputs: { "6": { sidebar_workspace: ["{}"] } } }),
    ).toBe(true);
    expect(bootstrapPublished({ outputs: { "6": {} } })).toBe(false);
    expect(bootstrapPublished({ outputs: {} })).toBe(false);
    expect(bootstrapPublished(undefined)).toBe(false);
  });
});

describe("the executions each child ran", () => {
  // Key sets: adapters/managed_sequence_service.py:2238-2258; the join members only on the v2 schema.
  const cutExecution = {
    schema: "h3.context.eligible_segment_execution.v1",
    segment_id: "seg",
    attempt_epoch: 1,
    job_count: 1,
  };
  const joinedExecution = {
    schema: "h3.context.eligible_segment_execution.v2",
    segment_id: "seg",
    attempt_epoch: 1,
    job_count: 1,
    join_policy: "continuation_v1",
    route: "r_g_l",
    pin_frames: PIN_FRAMES,
    head_trim_frames: PIN_FRAMES,
  };
  const of = (...executions: Array<Record<string, unknown>>) =>
    new Map(executions.map((execution, index) => [index + 1, execution]));

  it("passes the cut row as recorded on the supplied host", () => {
    expect(
      executionJoinProblems(
        of(cutExecution, cutExecution, cutExecution),
        ROWS["cut-reference"],
      ),
    ).toEqual([]);
  });

  it("passes the joined row in the product's shape", () => {
    expect(
      executionJoinProblems(
        of(
          {
            ...cutExecution,
            schema: "h3.context.eligible_segment_execution.v2",
            join_policy: "cut",
            route: "r_g_l",
            pin_frames: 0,
            head_trim_frames: 0,
          },
          joinedExecution,
          joinedExecution,
        ),
        ROWS.joined,
      ),
    ).toEqual([]);
  });

  it("names a degraded join, a missing child, a cut run and a wrong pin", () => {
    expect(
      executionJoinProblems(
        of(cutExecution, {
          ...joinedExecution,
          degraded_join_reason: "tail_missing",
        }),
        ROWS.joined,
      ),
    ).toEqual(["child 2: degraded", "child 3: no execution"]);
    expect(
      executionJoinProblems(
        of(cutExecution, cutExecution, { ...joinedExecution, pin_frames: 0 }),
        ROWS.joined,
      ),
    ).toEqual([
      "child 2: ran undefined",
      "child 2: pin or trim is not 39",
      "child 3: pin or trim is not 39",
    ]);
  });
});

describe("the queued child graphs", () => {
  // An unspliced slot as the host recorded it: geometry and length are links into the template.
  const cutChild: Record<string, QueuedNode> = {
    "57": { class_type: "SaveVideo", inputs: { video: ["56", 0] } },
    "115:2": {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { width: ["115", 0], height: ["115", 1], length: ["115", 2] },
    },
  };
  // A pinned slot after the splice (sequenceContinuationMaterialization.ts:55-66, 340-368): the
  // Tail and the guide at frame 0, the Finish, and a literal `length`; the queue envelope alone
  // fills the handle widgets (sequenceContinuationPrompt.ts).
  const pinnedChild: Record<string, QueuedNode> = {
    ...cutChild,
    "115:2": {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { width: ["115", 0], height: ["115", 1], length: 175 },
    },
    t: {
      class_type: "comfyui_h3_context.H3Context.SequenceContinuationTail",
      inputs: { handle: "hc_consume" },
    },
    g: { class_type: "MiniMaxH3AddGuide", inputs: { frame_idx: 0 } },
    f: {
      class_type: "comfyui_h3_context.H3Context.SequenceContinuationFinish",
      inputs: { handle: "hc_capture", images: ["t", 0] },
    },
  };

  it("counts an unspliced slot with no literal length", () => {
    const summary = summarizeChild(cutChild);
    expect([summary.anchors, summary.anchorLength]).toEqual([1, null]);
    expect([summary.tails, summary.finishes, summary.guides]).toEqual([
      0, 0, 0,
    ]);
  });

  it("counts a pinned slot's splice and sees its handles", () => {
    const summary = summarizeChild(pinnedChild);
    expect(summary.anchorLength).toBe(175);
    expect([summary.tails, summary.finishes, summary.guides]).toEqual([
      1, 1, 1,
    ]);
    expect(summary.guideFrames).toEqual([0]);
    expect([
      ...summary.tailHandlePresent,
      ...summary.finishHandlePresent,
    ]).toEqual([true, true]);
  });
});

describe("the continuity column after a managed assembly (R4)", () => {
  it("passes every segment unavailable, as the managed path projects it", () => {
    // Read with the real registry offline: before and after a managed assembly, every
    // segment projects `unavailable` (core/production_workbench.py:55; F13 revision 7).
    expect(
      continuityProblems([
        { ordinal: 1, continuityState: "unavailable" },
        { ordinal: 2, continuityState: "unavailable" },
        { ordinal: 3, continuityState: "unavailable" },
      ]),
    ).toEqual([]);
  });

  it("names a segment that shows a join", () => {
    expect(
      continuityProblems([
        { ordinal: 1, continuityState: "unavailable" },
        { ordinal: 2, continuityState: "continuation_v1" },
        { ordinal: 3, continuityState: "cut" },
      ]),
    ).toEqual(["segment 2: continuation_v1", "segment 3: cut"]);
  });
});

describe("the plan's boundary receipt fingerprints", () => {
  // Pinned with the server's own `canonical_fingerprint` (core/canonical.py:146) on these wires.
  const cut = {
    schema: "h3.context.production_cut_boundary_receipt.v1",
    predecessor_segment_id: "seg_a",
    successor_segment_id: "seg_b",
    boundary_milliseconds: 5000,
    join_policy: "cut",
    predecessor_artifact_required: false,
  };
  const joined = {
    schema: "h3.context.production_continuation_boundary_receipt.v1",
    predecessor_segment_id: "seg_b",
    successor_segment_id: "seg_c",
    boundary_milliseconds: 10000,
    join_policy: "continuation_v1",
    predecessor_artifact_required: true,
    route: "r_g_l",
    trim_receipt_fingerprint: `sha256:${"ab".repeat(32)}`,
  };

  it("equal the server's for a cut and a continuation receipt", () => {
    expect(receiptFingerprint(cut)).toBe(
      "sha256:8f048734cba8daa2c9e7491eb7d5373de502e285124d886c6214c73bcb7df092",
    );
    expect(receiptFingerprint(joined)).toBe(
      "sha256:d205df55f7bfc6dbdd35ecc8167fde0557a7ca33ddde008972890abeae507db8",
    );
  });

  it("do not depend on the order of the members", () => {
    const reversed = Object.fromEntries(Object.entries(joined).reverse());
    expect(receiptFingerprint(reversed)).toBe(receiptFingerprint(joined));
  });

  it("refuse a member outside the canonical subset", () => {
    expect(() =>
      receiptFingerprint({ ...cut, boundary_milliseconds: 0.5 }),
    ).toThrow("outside the canonical subset");
    expect(() => receiptFingerprint({ ...cut, nested: {} })).toThrow(
      "outside the canonical subset",
    );
  });
});

describe("the frame counts of the imported originals (R5)", () => {
  it("reads asset frame counts in the composition's snake-case shape only", () => {
    // core/composition_contract.py:317-329, inside an authoring/action body; the media runtime's
    // camel-case asset (core/authoring_media.py:455-462) is not the editor's composition.
    const frames = new Map<string, number>();
    assetFrameCounts(
      {
        workbench: {
          composition: {
            assets: [
              { asset_id: "asset_1", kind: "video", source_frame_count: 124 },
              { assetId: "asset_2", sourceFrameCount: 136 },
            ],
          },
        },
      },
      frames,
    );
    expect([...frames]).toEqual([["asset_1", 124]]);
  });

  it("takes the generated count from the product, never from a linked anchor", () => {
    expect(generatedFrames(175, 124)).toBe(175);
    expect(generatedFrames(null, 124)).toBe(124);
    expect(generatedFrames(undefined, undefined)).toBeNull();
  });

  // Counts from lattice_generation_frames (core/sequence_continuation.py:115): a 5 s cut slot
  // generates 124 frames; a pinned 5 s slot generates 175 and shows 175 - 39 = 136.
  const original = (
    ordinal: number,
    values: Partial<ImportedOriginal> = {},
  ): ImportedOriginal => ({
    ordinal,
    importedFrames: 124,
    deliveredFrames: 124,
    generatedFrames: 124,
    expectedFrames: null,
    anchorLength: null,
    ...values,
  });
  const pinned = (ordinal: number, values: Partial<ImportedOriginal> = {}) =>
    original(ordinal, {
      importedFrames: 136,
      deliveredFrames: 136,
      generatedFrames: 175,
      expectedFrames: 136,
      anchorLength: 175,
      ...values,
    });

  it("passes the cut row as the host recorded its anchors", () => {
    expect(
      importedOriginalProblems(
        [original(1), original(2), original(3)],
        ROWS["cut-reference"],
      ),
    ).toEqual([]);
  });

  it("passes the joined row in the product's shape", () => {
    expect(
      importedOriginalProblems(
        [original(1, { expectedFrames: 124 }), pinned(2), pinned(3)],
        ROWS.joined,
      ),
    ).toEqual([]);
  });

  it("names a replayed head, a missing count and a mismatched anchor", () => {
    expect(
      importedOriginalProblems(
        [
          original(1, { generatedFrames: null }),
          pinned(2, { importedFrames: 175 }),
          pinned(3, { anchorLength: 136 }),
        ],
        ROWS.joined,
      ),
    ).toEqual([
      "segment 1: no generated frame count",
      "segment 2: imported frames differ from delivered",
      "segment 3: the queued anchor length differs",
    ]);
    expect(
      importedOriginalProblems(
        [original(1), original(2)],
        ROWS["cut-reference"],
      ),
    ).toEqual(["the imported originals are not segments 1, 2 and 3"]);
  });
});

describe("the assembly offer the journey waits for", () => {
  // The decoded workbench projection's shape, as the journey holds it: before a job exists, an absent media runtime gives an unavailable assembly with no capability and the
  // failure code media_runtime_not_authorized (comfyui_production_workspace.py,
  // _assembly_projection), and the server leaves assemble_sequence out of the allowed actions.
  const notAuthorized = {
    allowedActions: ["read_projection", "refresh"],
    assembly: {
      state: "unavailable",
      failureCode: "media_runtime_not_authorized",
      capabilityFingerprint: null,
    },
  };
  const offered = {
    allowedActions: ["read_projection", "assemble_sequence"],
    assembly: {
      state: "unavailable",
      failureCode: "predecessor_not_ready",
      capabilityFingerprint: `sha256:${"a".repeat(64)}`,
    },
  };

  it("names the server's failure code when the action is not offered", () => {
    expect(assemblyBlocker(notAuthorized)).toBe(
      "assembly not offered: state unavailable, failure media_runtime_not_authorized, capability absent",
    );
    expect(assemblyOffer(notAuthorized)).toEqual({
      offered: false,
      state: "unavailable",
      failureCode: "media_runtime_not_authorized",
      capability: false,
    });
  });

  it("is satisfied only by the offered action, whatever the assembly state", () => {
    expect(assemblyBlocker(offered)).toBeNull();
    expect(assemblyOffer(offered).offered).toBe(true);
    expect(
      assemblyBlocker({ ...offered, allowedActions: ["read_projection"] }),
    ).toBe(
      "assembly not offered: state unavailable, failure predecessor_not_ready, capability present",
    );
  });

  it("says none when an unoffered assembly carries no failure code", () => {
    expect(
      assemblyBlocker({
        allowedActions: [],
        assembly: {
          state: "running",
          failureCode: null,
          capabilityFingerprint: `sha256:${"b".repeat(64)}`,
        },
      }),
    ).toBe(
      "assembly not offered: state running, failure none, capability present",
    );
  });
});

describe("the stop on a paused sequence and the child's execution error", () => {
  const SENTINEL = "A sentinel prompt that must never be printed.";

  /**
   * A child's `/history` entry after an `execution_error`, in the shape ComfyUI 0.47 wrote for the
   * refused join child (the saved host read of 2026-12-05): `status.messages` holds
   * `[name, body]` pairs, and the error body carries the node, the exception, the traceback and
   * the node's current inputs. Content-free here except the sentinel.
   */
  function erroredEntry(
    error: Partial<Record<string, unknown>> = {},
  ): Record<string, unknown> {
    return {
      prompt: [1, "p", { "1": { inputs: { text: SENTINEL } } }, {}, []],
      outputs: {},
      meta: {},
      status: {
        status_str: "error",
        completed: false,
        messages: [
          ["execution_start", { prompt_id: "p", timestamp: 1 }],
          ["execution_cached", { nodes: [], prompt_id: "p", timestamp: 2 }],
          [
            "execution_error",
            {
              prompt_id: "p",
              node_id: "140:171",
              node_type:
                "comfyui_h3_context.H3Context.SequenceContinuationFinish",
              executed: ["115"],
              exception_message: "continuation_geometry\n",
              exception_type:
                "comfyui_h3_context.core.sequence_continuation.SequenceContinuationError",
              traceback: [`Traceback line naming ${SENTINEL}\n`],
              current_inputs: { prompt: [SENTINEL] },
              current_outputs: { prompt: [SENTINEL] },
              timestamp: 3,
              ...error,
            },
          ],
        ],
      },
    };
  }

  it("names the node, its type, the exception and a closed-code message", () => {
    const line = childExecutionError(erroredEntry());
    expect(line).toBe(
      "140:171 SequenceContinuationFinish SequenceContinuationError continuation_geometry",
    );
    expect(line).not.toContain("sentinel");
  });

  it("withholds a message that is not a closed code, and reads nothing else", () => {
    const line = childExecutionError(
      erroredEntry({ exception_message: `Bad input: ${SENTINEL}` }),
    );
    expect(line).toBe(
      "140:171 SequenceContinuationFinish SequenceContinuationError message withheld (56 characters)",
    );
    expect(line).not.toContain("sentinel");
    expect(
      childExecutionError(
        erroredEntry({ node_type: SENTINEL, exception_message: 7 }),
      ),
    ).toBe("140:171 unreadable SequenceContinuationError no message");
  });

  it("gives null for a successful entry and for one with no execution error", () => {
    expect(
      childExecutionError({
        status: {
          status_str: "success",
          completed: true,
          messages: [
            ["execution_start", { prompt_id: "p", timestamp: 1 }],
            ["execution_success", { prompt_id: "p", timestamp: 2 }],
          ],
        },
      }),
    ).toBeNull();
    expect(
      childExecutionError({ status: { status_str: "error", messages: [] } }),
    ).toBeNull();
    expect(childExecutionError(undefined)).toBeNull();
    expect(childExecutionError({ outputs: {} })).toBeNull();
  });

  it("stops on the paused-on-trouble states only", () => {
    expect([...SEQUENCE_STOP_STATES]).toEqual([
      "failed",
      "paused_unknown_ownership",
      "recovery_unavailable_or_expired",
    ]);
    for (const state of SEQUENCE_STOP_STATES)
      expect(isSequenceStopState(state)).toBe(true);
    for (const state of [
      "finished",
      "starting",
      "attached_current_child",
      "current_segment_completed",
      "resume_ready",
      null,
    ])
      expect(isSequenceStopState(state)).toBe(false);
  });

  it("throws one line naming each queued child", () => {
    expect(
      sequenceStopMessage("failed", [
        childExecutionError(erroredEntry()),
        null,
      ]),
    ).toBe(
      "managed sequence stopped: state failed; child 1: 140:171 SequenceContinuationFinish SequenceContinuationError continuation_geometry; child 2: no execution error",
    );
    expect(sequenceStopMessage("paused_unknown_ownership", [])).toBe(
      "managed sequence stopped: state paused_unknown_ownership; no child was queued",
    );
  });
});

describe("the fixture-planned row", () => {
  const C = "continuation_v1" as const;
  const X = "cut" as const;
  const shot = (start: number, end: number, hardBoundary = false) => ({
    text: `Shot ${start}.`,
    startMilliseconds: start,
    endMilliseconds: end,
    hardBoundary,
  });
  const v2 = (overrides: Record<string, unknown> = {}) => ({
    schema: "ContinuousSequenceHostFixtureV2",
    shots: [shot(0, 28_000), shot(28_000, 60_000)],
    targetSeconds: 60,
    policy: "auto_storyboard",
    joins: "continuous",
    durations: [15, 13, 15, 12, 5],
    boundaries: [C, X, C, C],
    ...overrides,
  });

  it("derives exactly the two fixed rows from their joins", () => {
    expect(plannedRow("cuts", [X, X])).toEqual({ ...ROWS["cut-reference"] });
    expect(plannedRow("continuous", [C, C])).toEqual({ ...ROWS.joined });
  });

  it("expects a Tail and a guide where a child continues, a Finish where it trims or is continued", () => {
    // The mixed plan: a shot change at the second boundary.
    expect(plannedRow("continuous", [C, X, C, C])).toEqual({
      joins: "continuous",
      boundaries: [C, X, C, C],
      tails: [0, 1, 0, 1, 1],
      finishes: [1, 1, 1, 1, 1],
      guides: [0, 1, 0, 1, 1],
    });
    // A dialogue plan whose only join is inside the shot without a line.
    expect(plannedRow("continuous", [X, X, C, X])).toMatchObject({
      tails: [0, 0, 0, 1, 0],
      finishes: [0, 0, 1, 1, 0],
      guides: [0, 0, 0, 1, 0],
    });
  });

  it("reads a V2 fixture only for the planned row, and a V1 fixture only for a fixed row", () => {
    const plan = rowPlan(PLANNED_ROW, v2());
    expect(plan?.row.boundaries).toEqual([C, X, C, C]);
    expect(plan?.shots).toHaveLength(2);
    expect(rowPlan("joined", v2())).toBeNull();
    const v1 = {
      schema: "ContinuousSequenceHostFixtureV1",
      shotText: "One shot.",
      targetSeconds: 15,
      policy: "fixed_5",
      durations: [5, 5, 5],
    };
    expect(rowPlan("joined", v1)?.row).toBe(ROWS.joined);
    expect(rowPlan("joined", v1)?.shots).toEqual(
      [shot(0, 15_000)].map((s) => ({ ...s, text: "One shot." })),
    );
    expect(rowPlan(PLANNED_ROW, v1)).toBeNull();
  });

  it.each([
    ["a gap between shots", { shots: [shot(0, 28_000), shot(29_000, 60_000)] }],
    [
      "shots short of the target",
      { shots: [shot(0, 28_000), shot(28_000, 59_000)] },
    ],
    ["lengths that miss the target", { durations: [15, 13, 15, 12, 4] }],
    ["one join too few", { boundaries: [C, X, C] }],
    ["a join outside the two", { boundaries: [C, X, C, "degraded"] }],
    ["a continuation under Cuts", { joins: "cuts" }],
    ["two segments", { durations: [30, 30], boundaries: [X] }],
    [
      "a hard boundary that is not a boolean",
      { shots: [{ ...shot(0, 60_000), hardBoundary: "yes" }] },
    ],
    ["an empty shot text", { shots: [{ ...shot(0, 60_000), text: "" }] }],
  ])("refuses a V2 fixture with %s", (_name, overrides) => {
    expect(rowPlan(PLANNED_ROW, v2(overrides))).toBeNull();
  });

  it("names the boundaries and the ordinals of any length", () => {
    expect(boundaryMilliseconds([15, 13, 15, 12, 5])).toEqual([
      15_000, 28_000, 43_000, 55_000,
    ]);
    expect(boundaryMilliseconds([5, 5, 5])).toEqual([5_000, 10_000]);
    expect(ordinalWords(3)).toBe("1, 2 and 3");
    expect(ordinalWords(5)).toBe("1, 2, 3, 4 and 5");
  });

  it("checks the first three imported originals of a five-segment plan (the import limit)", () => {
    const row = plannedRow("continuous", [C, X, C, C]);
    const originals = (ordinals: number[]) =>
      ordinals.map((ordinal) => ({
        ordinal,
        importedFrames: 120,
        deliveredFrames: 120,
        generatedFrames: ordinal === 2 ? 159 : 120,
        expectedFrames: 120,
        anchorLength: null,
      }));
    expect(IMPORT_ENTRY_LIMIT).toBe(3);
    expect(importedOriginalProblems(originals([1, 2, 3]), row)).toEqual([]);
    expect(importedOriginalProblems(originals([1, 2, 3, 4, 5]), row)).toContain(
      "the imported originals are not segments 1, 2 and 3",
    );
    expect(importedOriginalProblems(originals([1, 2]), row)).toContain(
      "the imported originals are not segments 1, 2 and 3",
    );
  });
});
