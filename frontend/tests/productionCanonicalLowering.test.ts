import {
  withCompiledPackIdentity,
  hasSameCompiledMetadata,
} from "./support/compiledMetadataFixture";
import { describe, expect, it, vi } from "vitest";

import {
  PRODUCTION_CANONICAL_LOWERING_SCHEMA,
  createAppModeController,
  type AppModeCompiledPrompt,
  type AppModeInputs,
  type ManagedAppModePreflight,
  type ProductionCanonicalLowering,
} from "../src/host/appMode";
import { loadAvailableProfile } from "./support/generationProfileFixture";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";
import { createQualifiedBasePrompt } from "./support/qualifiedBasePrompt";
import { acceptedQueueResponse } from "./support/queuePromptTestDouble";
import { loadSyntheticTemplate } from "./support/templateFixture";
import { ManagedSerialSequenceRunnerError } from "../src/host/managedSequenceRunnerContract";
import { validateProductionCanonicalLowering } from "../src/host/appModeContract";

const inputs: AppModeInputs = Object.freeze({
  task_mode: "t2va",
  user_intent: "A blue sphere turns slowly.",
  duration_milliseconds: 8_000,
  frame_count: 192,
});

const lowering: ProductionCanonicalLowering = Object.freeze({
  schema: PRODUCTION_CANONICAL_LOWERING_SCHEMA,
  canonicalPrompt: inputs.user_intent,
  baseReportFingerprint: `sha256:${"7".repeat(64)}`,
  baseReportRevision: 0,
  overrideRevision: 1,
  reason: "Materialize approved Production segment prompt",
});

function compiledPreparedPrompt(
  override: Partial<
    Record<"base_report_fingerprint" | "prompt_text", unknown>
  > = {},
): AppModeCompiledPrompt {
  const output = createQualifiedBasePrompt(
    inputs,
    {},
    {
      sharedDurationSource: true,
    },
  ) as Record<string, Record<string, unknown>>;
  (output["4"]!.inputs as Record<string, unknown>).prompt_document = ["9", 3];
  output["9"] = {
    class_type: "comfyui_h3_context.H3Context.AuditOverride",
    inputs: {
      report: ["3", 1],
      base_report_fingerprint: lowering.baseReportFingerprint,
      revision: lowering.overrideRevision,
      reason: lowering.reason,
      prompt_text: lowering.canonicalPrompt,
      ...override,
    },
  };
  return { output, workflow: {} };
}

function environment(
  compiled = compiledPreparedPrompt(),
  mutateLoaded?: (candidate: {
    nodes?: Array<Record<string, unknown>>;
  }) => void,
) {
  const activeWorkflow = {};
  let visible: { nodes?: Array<Record<string, unknown>>; links?: unknown[] } = {
    nodes: [],
    links: [],
  };
  const loadGraphData = vi.fn((candidate: unknown) => {
    visible = structuredClone(candidate) as typeof visible;
    mutateLoaded?.(visible);
  });
  const graphToPrompt = vi.fn().mockResolvedValue(compiled);
  const queuePrompt = vi.fn(
    async (_batch: number, _compiled: AppModeCompiledPrompt) =>
      acceptedQueueResponse(31),
  );
  const bound = fixtureBackedAppModeHost(
    {
      extensionManager: {
        workflow: {
          activeWorkflow,
          openWorkflows: [activeWorkflow],
        },
      },
      loadApiJson: vi.fn(),
      loadGraphData,
      graphToPrompt,
      graph: { serialize: () => structuredClone(visible) },
    },
    { queuePrompt },
  );
  const bindCanvasIdentity = vi.fn();
  const onQueueSubmitted = vi.fn();
  const onQueueAccepted = vi.fn();
  const onQueueFailed = vi.fn();
  const prepareManaged = vi.fn(async (preflight: ManagedAppModePreflight) => ({
    expectedIdentity: {
      graphFingerprint: preflight.observation.graph_fingerprint,
      compiledPromptFingerprint:
        preflight.observation.compiled_prompt_fingerprint,
    },
    bindCanvasIdentity,
    onQueueSubmitted,
    onQueueAccepted,
    onQueueFailed,
  }));
  return {
    ...bound,
    bindCanvasIdentity,
    graphToPrompt,
    loadGraphData,
    onQueueAccepted,
    onQueueFailed,
    onQueueSubmitted,
    prepareManaged,
    queuePrompt,
  };
}

describe("M26-03 Production canonical graph lowering", () => {
  it.each(["i2va", "l2va", "fl2va"] as const)(
    "admits the closed V2 %s canonical recipe",
    (task_mode) => {
      const frameInputs: AppModeInputs = {
        ...inputs,
        task_mode,
        ...(task_mode !== "l2va" ? { first_frame_source: "frame.first" } : {}),
        ...(task_mode !== "i2va" ? { last_frame_source: "frame.last" } : {}),
      };
      const authority = {
        ...lowering,
        schema: "h3.context.production_canonical_lowering.v2",
        taskMode: task_mode,
        bindingRoles:
          task_mode === "fl2va"
            ? ["first_frame", "last_frame"]
            : [task_mode === "i2va" ? "first_frame" : "last_frame"],
      };
      expect(() =>
        validateProductionCanonicalLowering(
          authority as ProductionCanonicalLowering,
          frameInputs,
        ),
      ).not.toThrow();
      expect(() =>
        validateProductionCanonicalLowering(
          {
            ...authority,
            bindingRoles: [],
          } as unknown as ProductionCanonicalLowering,
          frameInputs,
        ),
      ).toThrow();
      expect(() =>
        validateProductionCanonicalLowering(lowering, frameInputs),
      ).toThrow();
    },
  );
  describe("M26-15 visual Ref2VA recipe", () => {
    const refInputs = { ...inputs, task_mode: "ref2va" } as AppModeInputs;
    const recipe = (
      kinds: readonly ("image" | "video")[],
      override: Record<string, unknown> = {},
    ) => ({
      ...lowering,
      schema: "h3.context.production_canonical_lowering.v2",
      taskMode: "ref2va",
      bindingRoles: kinds.map(() => "reference"),
      bindingAssets: kinds.map((kind) => ({
        assetId: `${kind}_1`,
        role: "reference",
        kind,
      })),
      ...override,
    });
    const validate = (value: unknown, given: AppModeInputs = refInputs) =>
      validateProductionCanonicalLowering(
        value as ProductionCanonicalLowering,
        given,
      );

    it.each([
      ["one image", ["image"]],
      ["one video", ["video"]],
      ["one image and one video", ["image", "video"]],
    ] as const)("admits the closed V2 ref2va recipe for %s", (_name, kinds) => {
      expect(() => validate(recipe(kinds))).not.toThrow();
    });
    it.each([
      ["empty", recipe([], {})],
      [
        "frame role",
        recipe(["image"], {
          bindingRoles: ["first_frame"],
          bindingAssets: [
            { assetId: "image_1", role: "first_frame", kind: "image" },
          ],
        }),
      ],
      [
        "audio",
        recipe(["image"], {
          bindingRoles: ["audio_source"],
          bindingAssets: [
            { assetId: "audio_1", role: "audio_source", kind: "audio" },
          ],
        }),
      ],
      ["video before image", recipe(["video", "image"])],
      ["two images", recipe(["image", "image"])],
      [
        "foreign asset id",
        recipe(["image"], {
          bindingAssets: [
            { assetId: "image_2", role: "reference", kind: "image" },
          ],
        }),
      ],
      ["roles disagree with the rows", recipe(["image"], { bindingRoles: [] })],
      ["missing rows", { ...recipe(["image"]), bindingAssets: undefined }],
      ["extra top-level key", recipe(["image"], { extra: true })],
      [
        "extra row key",
        recipe(["image"], {
          bindingAssets: [
            {
              assetId: "image_1",
              role: "reference",
              kind: "image",
              extra: true,
            },
          ],
        }),
      ],
      ["rows not an array", recipe(["image"], { bindingAssets: "image_1" })],
    ])("refuses a ref2va recipe with %s", (_name, value) => {
      expect(() => validate(value)).toThrow();
    });
    it("keeps the recipe joined to the request's own mode and schema", () => {
      // A ref2va recipe never validates for another request mode, a V1 schema never admits
      // ref2va, and a frame recipe never carries visual rows.
      expect(() =>
        validate(recipe(["image"]), { ...inputs, task_mode: "i2va" }),
      ).toThrow();
      expect(() =>
        validate({ ...lowering, taskMode: "ref2va" }, refInputs),
      ).toThrow();
      expect(() => validate(lowering, refInputs)).toThrow();
      expect(() =>
        validate(
          {
            ...recipe(["image"]),
            taskMode: "i2va",
            bindingRoles: ["first_frame"],
          },
          { ...inputs, task_mode: "i2va" },
        ),
      ).toThrow();
    });
  });
  it.each(["sequence_media_changed", "sequence_media_unavailable"] as const)(
    "preserves typed pre-queue %s through AppMode",
    async (code) => {
      const subject = environment();
      await expect(
        createAppModeController(subject.app, subject.api, {
          loadProfile: loadAvailableProfile,
          loadTemplate: loadSyntheticTemplate,
        }).start(inputs, {
          replaceExisting: true,
          preparedCanonicalPrompt: lowering,
          prepareManaged: async () => {
            throw new ManagedSerialSequenceRunnerError(code);
          },
        }),
      ).rejects.toMatchObject({ name: "AppModeError", code });
      expect(subject.queuePrompt).not.toHaveBeenCalled();
    },
  );
  it("materializes, compiles and queues the one certified AuditOverride graph", async () => {
    const compiled = withCompiledPackIdentity(compiledPreparedPrompt());
    const expectedCompiled = structuredClone(compiled);
    const subject = environment(compiled);
    await expect(
      createAppModeController(subject.app, subject.api, {
        loadProfile: loadAvailableProfile,
        loadTemplate: loadSyntheticTemplate,
      }).start(inputs, {
        replaceExisting: true,
        preparedCanonicalPrompt: lowering,
        prepareManaged: subject.prepareManaged,
      }),
    ).resolves.toMatchObject({ queuePromptId: expect.any(String) });

    expect(subject.loadGraphData).toHaveBeenCalledOnce();
    const candidate = subject.loadGraphData.mock.calls[0]![0] as {
      nodes: Array<Record<string, unknown>>;
      links: Array<[number, number, number, number, number, string]>;
    };
    await expect(JSON.stringify(candidate, null, 2)).toMatchFileSnapshot(
      "./fixtures/managedT2vaGraph.json",
    );
    const compiler = candidate.nodes.find(
      (node) => node.type === "comfyui_h3_context.H3Context.Compiler",
    )!;
    const audit = candidate.nodes.find(
      (node) => node.type === "comfyui_h3_context.H3Context.AuditOverride",
    )!;
    const validator = candidate.nodes.find(
      (node) => node.type === "comfyui_h3_context.H3Context.Validator",
    )!;
    const auditReport = (audit.inputs as Array<Record<string, unknown>>).find(
      (input) => input.name === "report",
    )!;
    const validatorDocument = (
      validator.inputs as Array<Record<string, unknown>>
    ).find((input) => input.name === "prompt_document")!;
    expect(audit.widgets_values).toEqual([
      lowering.baseReportFingerprint,
      lowering.overrideRevision,
      lowering.reason,
      lowering.canonicalPrompt,
    ]);
    expect(
      candidate.links.find((link) => link[0] === auditReport.link)?.slice(1, 5),
    ).toEqual([
      compiler.id,
      1,
      audit.id,
      (audit.inputs as unknown[]).indexOf(auditReport),
    ]);
    expect(
      candidate.links
        .find((link) => link[0] === validatorDocument.link)
        ?.slice(1, 5),
    ).toEqual([
      audit.id,
      3,
      validator.id,
      (validator.inputs as unknown[]).indexOf(validatorDocument),
    ]);
    expect(subject.graphToPrompt).toHaveBeenCalledOnce();
    expect(subject.prepareManaged).toHaveBeenCalledOnce();
    expect(subject.bindCanvasIdentity).toHaveBeenCalledOnce();
    expect(subject.onQueueSubmitted).toHaveBeenCalledOnce();
    expect(subject.onQueueAccepted).toHaveBeenCalledOnce();
    expect(subject.onQueueFailed).not.toHaveBeenCalled();
    expect(subject.queuePrompt).toHaveBeenCalledOnce();
    expect(
      hasSameCompiledMetadata(
        subject.queuePrompt.mock.calls[0]![1] as AppModeCompiledPrompt,
        expectedCompiled,
      ),
    ).toBe(true);
  });

  it.each([
    ["wrong base revision", { ...lowering, baseReportRevision: 1 }],
    ["non-object authority", null],
  ])(
    "refuses a %s before template read, compile, canvas write or queue",
    async (_case, descriptor) => {
      const subject = environment();
      await expect(
        createAppModeController(subject.app, subject.api, {
          loadProfile: loadAvailableProfile,
          loadTemplate: vi.fn(loadSyntheticTemplate),
        }).start(inputs, {
          replaceExisting: true,
          preparedCanonicalPrompt: descriptor as ProductionCanonicalLowering,
          prepareManaged: subject.prepareManaged,
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      expect(subject.loadGraphData).not.toHaveBeenCalled();
      expect(subject.graphToPrompt).not.toHaveBeenCalled();
      expect(subject.prepareManaged).not.toHaveBeenCalled();
      expect(subject.queuePrompt).not.toHaveBeenCalled();
    },
  );

  it("refuses a compiled AuditOverride that drifts from the prepared authority", async () => {
    const subject = environment(
      compiledPreparedPrompt({ prompt_text: "a stale canonical prompt" }),
    );
    await expect(
      createAppModeController(subject.app, subject.api, {
        loadProfile: loadAvailableProfile,
        loadTemplate: loadSyntheticTemplate,
      }).start(inputs, {
        replaceExisting: true,
        preparedCanonicalPrompt: lowering,
        prepareManaged: subject.prepareManaged,
      }),
    ).rejects.toMatchObject({ code: "compile_failed" });
    expect(subject.graphToPrompt).toHaveBeenCalledOnce();
    expect(subject.prepareManaged).not.toHaveBeenCalled();
    expect(subject.queuePrompt).not.toHaveBeenCalled();
  });

  it("refuses a host rewrite of the owned AuditOverride prompt before queue", async () => {
    const subject = environment(compiledPreparedPrompt(), (candidate) => {
      const audit = candidate.nodes?.find(
        (node) => node.type === "comfyui_h3_context.H3Context.AuditOverride",
      );
      if (Array.isArray(audit?.widgets_values))
        audit.widgets_values[3] = "host-rewritten canonical prompt";
    });
    await expect(
      createAppModeController(subject.app, subject.api, {
        loadProfile: loadAvailableProfile,
        loadTemplate: loadSyntheticTemplate,
      }).start(inputs, {
        replaceExisting: true,
        preparedCanonicalPrompt: lowering,
        prepareManaged: subject.prepareManaged,
      }),
    ).rejects.toMatchObject({ code: "stale_graph" });
    expect(subject.graphToPrompt).toHaveBeenCalledOnce();
    expect(subject.prepareManaged).toHaveBeenCalledOnce();
    expect(subject.onQueueFailed).toHaveBeenCalledWith("not_invoked");
    expect(subject.queuePrompt).not.toHaveBeenCalled();
  });
});
