// Contract harness for a managed visual Ref2VA sequence: the real production child resolver, the
// real App Mode controller and the real serial runner, over a synthetic fetch, a synthetic host
// canvas and the shared authority engine. It queues nothing real and reads no host media; the
// page only exposes closed counters, so a failing run can attach them without any content.
import {
  AppModeError,
  createAppModeController,
  type AppModeInputs,
} from "../src/host/appMode";
import {
  ManagedSequenceClientError,
  decodeManagedSequenceMutationResult,
} from "../src/host/managedSequenceClient";
import { canonicalStringFingerprint } from "../src/contracts/canonicalFingerprint";
import { createProductionManagedChildResolver } from "../src/host/productionManagedChildResolver";
import type { OwnedGraphReference } from "../src/host/ownedGraphIdentity";
import {
  ManagedSerialSequenceRunnerError,
  type ManagedSerialSequenceStartIntent,
} from "../src/host/managedSequenceRunnerContract";
import {
  withLightningStructure,
  withTurboLoader,
} from "../tests/support/fastGenerationTemplateFixture";
import { loadAvailableProfile } from "../tests/support/generationProfileFixture";
import {
  installedInventory,
  nodeDefinitions,
} from "../tests/support/officialAssetInventoryFixture";
import {
  compileWorkflowForRead,
  readQueuedLightning,
  type QueuedLightning,
} from "../tests/support/queuedPromptLightning";
import { fixtureBackedAppModeHost } from "../tests/support/hostSeamTestDouble";
import {
  acceptedQueueResponse,
  syntheticPromptUuid,
} from "../tests/support/queuePromptTestDouble";
import { compileSequenceWorkflow } from "../tests/support/sequenceCompileFixture";
import { syntheticTemplate, type Json } from "../tests/support/templateFixture";
import {
  hermeticCompile,
  visualChildMedia,
} from "../tests/support/visualReferenceChildFixture";
import {
  VISUAL_BINDING_SET_SCHEMA,
  VISUAL_SETS,
  fp,
  visualPreparedContextWire,
  type VisualKind,
} from "../tests/support/visualReferenceFixtures";
import { InputGeometryClientError } from "../src/host/inputGeometry";
import { createManagedSequenceHarnessEngine } from "./managedSequence";

const search = new URLSearchParams(location.search);
const kinds = (search.get("set") ?? "").split(",") as VisualKind[];
if (
  !VISUAL_SETS.some(
    (set) => set.length === kinds.length && set.every((k, i) => k === kinds[i]),
  )
)
  throw new Error("an admitted visual reference set is required");
const cropped = search.get("crop") === "true";
//  (gates A4 and A6). `fast=lightning&steps=N` authorizes the sequence as lightning at N steps and
// gives each child's template the Lightning structure and a direct turbo loader, so the real route can
// honour it; `template=plain` leaves the structure out and `template=no_turbo` leaves the LoRA out of the
// host's inventory, so the same authorization cannot be honoured and the child is refused. Without
// `fast` the page authorizes the standard path, exactly as it did before the setting existed.
const fast = search.get("fast") === "lightning";
const fastSteps = Number(search.get("steps") ?? 6);
const fastTemplate = search.get("template");
const PROMPT = "A blue sphere turns slowly.";
const retained = visualChildMedia(kinds, cropped).prepared.bindings;
const activeWorkflow = {};
let visible: Json = {
  nodes: [
    {
      id: 1,
      type: "H3ContextRequest",
      mode: 0,
      widgets_values: ["synthetic"],
      inputs: [],
      outputs: [],
    },
    {
      id: 2,
      type: "MiniMaxH3ReferenceToVideo",
      mode: 0,
      inputs: [],
      outputs: [],
    },
  ],
  links: [],
  groups: [],
  config: {},
  extra: {},
  version: 0.4,
};
let owned: OwnedGraphReference = {
  nodeIds: ["1", "2"],
  linkIds: [],
  anchorNodeId: "2",
  authoredWidgetNodeIds: ["1"],
};
let queues = 0,
  writes = 0,
  observations = 0,
  imageObservations = 0,
  videoObservations = 0,
  reads = 0,
  starts = 0;
const changedKinds = new Set<VisualKind>();
/** Kinds whose source the host can no longer read: the observer fails as the real client does. */
const goneKinds = new Set<VisualKind>();
let lastFailure: string | null = null;
type BridgeStage = "parent" | "resolver" | "controller" | "runner" | "bridge";
let stage: BridgeStage = "bridge";
let failureStage: BridgeStage | null = null;
let failureName: string | null = null;
function recordFailure(error: unknown) {
  lastFailure =
    error instanceof AppModeError ||
    error instanceof ManagedSequenceClientError ||
    error instanceof ManagedSerialSequenceRunnerError
      ? error.code
      : "unexpected";
  const name = error instanceof Error ? error.name : "other";
  failureName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "other";
  failureStage = stage;
}
const observedReceiptHandles: string[] = [];
const childModes: string[] = [];
const bindCounts: number[] = [];
/** Per queued child: node-class counts of the compiled prompt and whether any audio input shows. */
const queuedClasses: Record<string, number>[] = [];
const queuedAudio: boolean[] = [];
/** Per queued child, what the compiled canvas shows on the guider path and in the scheduler (fast runs only). */
const queuedLightning: QueuedLightning[] = [];

const host = fixtureBackedAppModeHost(
  {
    extensionManager: {
      workflow: { activeWorkflow, openWorkflows: [activeWorkflow] },
    },
    loadApiJson: async () => undefined,
    loadGraphData: async (value: unknown) => {
      visible = structuredClone(value) as Json;
      writes += 1;
    },
    graphToPrompt: async (value?: unknown) => {
      const workflow = (value ?? visible) as Json;
      // The shared sequence double lowers the request, audit and duration nodes the prepared route
      // compares; the visual double adds the loader and crop widgets it does not know.
      const compiled = compileSequenceWorkflow(workflow, false);
      const media = hermeticCompile(workflow);
      for (const [id, node] of Object.entries(
        media.output as Record<string, { inputs: Record<string, unknown> }>,
      ))
        Object.assign(
          (
            compiled.output as Record<
              string,
              { inputs: Record<string, unknown> }
            >
          )[id]!.inputs,
          node.inputs,
        );
      return compiled;
    },
    graph: { serialize: () => visible },
  },
  {
    queuePrompt: async (_batch: number, prompt: unknown) => {
      queues += 1;
      const classes: Record<string, number> = {};
      // The queue payload is the compiled `output` plus the `workflow`; count only the former.
      for (const node of Object.values(
        (prompt as { output: Record<string, { class_type: string }> }).output,
      ))
        classes[node.class_type] = (classes[node.class_type] ?? 0) + 1;
      queuedClasses.push(classes);
      queuedAudio.push(
        /LoadAudio|ref_audios|ref_video_audios/.test(JSON.stringify(prompt)),
      );
      if (fast)
        queuedLightning.push(
          readQueuedLightning(compileWorkflowForRead(visible)),
        );
      return acceptedQueueResponse(200 + queues);
    },
  },
);

async function loadTemplate(name: string) {
  const template = syntheticTemplate(name);
  // GUARD: a spliced Reference to Video anchor carries its prompt as the FIRST widget value,
  // because the splice makes the prompt port a widget input, but the shared synthetic anchor omits
  // that slot. Without this prepend every later widget reads one place early and the controller
  // refuses the compiled prompt at its compatibility stage. Do not simplify it away, and do not
  // edit the shared synthetic template instead: other suites depend on its shape.
  for (const node of template.nodes as Json[])
    if (node.type === "MiniMaxH3ReferenceToVideo")
      node.widgets_values = ["", ...(node.widgets_values as unknown[])];
  if (!fast || fastTemplate === "plain") return template;
  return withLightningStructure(
    withTurboLoader(template, "reference_to_video"),
    "reference_to_video",
  );
}
// The host's ready node definitions: the crop node when a crop is asked for, and the official loaders'
// inventory when the run is a fast one, so the route's asset resolution can find the turbo LoRA.
const readyDefinitions = fast
  ? nodeDefinitions(
      installedInventory(
        "reference_to_video",
        fastTemplate === "no_turbo" ? ["reference_turbo_lora"] : [],
      ).inventory,
    )
  : {};
const controller = createAppModeController(host.app, host.api, {
  loadProfile: loadAvailableProfile,
  loadTemplate,
  readNodeDefinitions: () =>
    cropped || fast
      ? {
          ...readyDefinitions,
          ...(cropped
            ? {
                ImageCropV2: {
                  nodeData: {
                    name: "ImageCropV2",
                    input: {
                      required: {
                        image: ["IMAGE"],
                        crop_region: ["BOUNDING_BOX"],
                      },
                    },
                    output: ["IMAGE"],
                  },
                },
              }
            : {}),
        }
      : undefined,
  nodeDefinitionReadinessReached: () => cropped || fast,
});
const resolver = createProductionManagedChildResolver({
  app: host.app,
  currentOwnedGraphReference: () => owned,
  referenceRoute: "other",
  fetchApi: async (_route, options) => {
    reads += 1;
    const request = JSON.parse(String(options?.body)) as {
      payload: Record<string, unknown>;
    };
    const payload = request.payload;
    const index = payload.segment_id === "segment.1" ? 0 : 1;
    // Every child of a visual sequence carries the complete retained set, never a subset.
    return new Response(
      JSON.stringify(
        visualPreparedContextWire(kinds, {
          parent_sequence_id: payload.parent_sequence_id,
          parent_revision: payload.expected_revision,
          authorization_fingerprint: payload.authorization_fingerprint,
          segment_id: payload.segment_id,
          eligible_execution_fingerprint:
            payload.eligible_execution_fingerprint,
          materialization_receipt_fingerprint:
            payload.materialization_receipt_fingerprint,
          context_workspace_handle: payload.context_workspace_handle,
          // A backend echoes exactly what the parent was authorized with: the standard path unless this
          // page asked for a fast run.
          generation_acceleration: engine.snapshot().authorizedAcceleration,
          context_report_id: `report.${index + 1}`,
          canonical_prompt: PROMPT,
          canonical_prompt_fingerprint: canonicalStringFingerprint(PROMPT),
          media_bindings: {
            schema: VISUAL_BINDING_SET_SCHEMA,
            entries: retained.entries,
          },
        }),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  },
});
const rowFor = (locator: string) =>
  retained.entries.find((row) => row.locator === locator)!;
const handle = () => "ig_" + String(observations).padStart(40, "0");
const engine = createManagedSequenceHarnessEngine({
  workflowAuthority: activeWorkflow,
  resolveChild: async (...args) => {
    stage = "resolver";
    return resolver(...args);
  },
  startChild: async (inputs: AppModeInputs, options) => {
    starts += 1;
    childModes.push(inputs.task_mode);
    stage = "controller";
    const prepare = options!.prepareManaged!;
    try {
      return await controller.start(inputs, {
        ...options,
        observeSourceIdentity: async (request) => {
          // A source the host cannot read yields no receipt, so it is not counted as one.
          if (goneKinds.has("image"))
            throw new InputGeometryClientError("input_unavailable", 404);
          observations += 1;
          imageObservations += 1;
          const entry = rowFor(request.locator);
          observedReceiptHandles.push(handle());
          return {
            ...entry.source_identity,
            receipt_handle: handle(),
            source_fingerprint: changedKinds.has("image")
              ? fp("f")
              : entry.source_identity.source_fingerprint,
          } as never;
        },
        observeVideoSourceIdentity: async (request) => {
          if (goneKinds.has("video"))
            throw new InputGeometryClientError("input_unavailable", 404);
          observations += 1;
          videoObservations += 1;
          const entry = rowFor(request.locator);
          observedReceiptHandles.push(handle());
          return {
            ...entry.source_identity,
            receipt_handle: handle(),
            source_fingerprint: changedKinds.has("video")
              ? fp("e")
              : entry.source_identity.source_fingerprint,
          } as never;
        },
        prepareManaged: async (preflight) => {
          bindCounts.push(observations);
          stage = "parent";
          const authority = await prepare(preflight);
          stage = "controller";
          return {
            ...authority,
            bindCanvasIdentity(identity) {
              owned = identity.ownedReference;
              authority.bindCanvasIdentity?.(identity);
            },
          };
        },
      });
    } catch (error) {
      recordFailure(error);
      throw error;
    }
  },
});
// IMPORTANT: the shared authority engine emits T2VA V1 by default. A visual fixture must publish
// its actual global V2 mode; relabelling the Start intent alone is correctly refused.
const sendParent = engine.parentClient.send;
Object.assign(engine.parentClient, {
  send: async (...args: Parameters<typeof sendParent>) => {
    stage = "parent";
    const result = await sendParent(...args);
    const failure =
      args[1] === "fail_prepared_child" ? args[2].failure_code : null;
    if (
      failure !== null &&
      failure !== undefined &&
      failure !== "sequence_media_changed" &&
      failure !== "sequence_media_unavailable"
    )
      throw new Error("invalid synthetic visual failure");
    stage = "runner";
    const execution = result.execution;
    const child = result.childAuthority;
    return decodeManagedSequenceMutationResult(
      {
        schema: "h3.context.managed_sequence_result.v2",
        parent_sequence_id: result.parentSequenceId,
        authorization_fingerprint: result.authorizationFingerprint,
        read_authority_fingerprint: result.readAuthorityFingerprint,
        state: result.state,
        revision: result.revision,
        execution:
          execution === null
            ? null
            : {
                schema: "h3.context.eligible_segment_execution.v1",
                parent_sequence_id: execution.parentSequenceId,
                parent_authorization_fingerprint:
                  execution.parentAuthorizationFingerprint,
                segment_id: execution.segmentId,
                slot_revision: execution.slotRevision,
                attempt_epoch: execution.attemptEpoch,
                materialization_receipt_fingerprint:
                  execution.materializationReceiptFingerprint,
                predecessor_terminal_fingerprint:
                  execution.predecessorTerminalFingerprint,
                request_id: execution.requestId,
                job_count: execution.jobCount,
              },
        execution_fingerprint: execution?.fingerprint ?? null,
        child_authority:
          child === null
            ? null
            : {
                schema: child.schema,
                run_handle: child.runHandle,
                state_fingerprint: child.stateFingerprint,
                job_id: child.jobId,
                transaction_id: child.transactionId,
              },
        context_workspace_handle: result.contextWorkspaceHandle,
        parent_expires_at_epoch_ms: result.parentExpiresAtEpochMs,
        replayed: result.replayed,
        sequence_task_mode: "ref2va",
        failure_code: failure ?? null,
      },
      "ref2va",
    );
  },
});
const intent: ManagedSerialSequenceStartIntent = {
  ...engine.startIntent,
  authorization: {
    ...engine.startIntent.authorization,
    // A Ref2VA sequence runs on the reference group.
    generation_acceleration: {
      reference_to_video: fast
        ? { mode: "lightning" as const, steps: fastSteps }
        : { mode: "standard" as const, steps: 20 },
    },
  },
  sequenceTaskMode: "ref2va",
  mediaBindings: retained,
};
const status = document.querySelector("#status")!;
function settled(operation: Promise<unknown>) {
  return operation.then(
    () => {
      status.textContent = engine.runner().snapshot().parentState ?? "idle";
    },
    (error) => {
      if (lastFailure === null) recordFailure(error);
      status.textContent = "failed";
    },
  );
}
document.querySelector("#generate")!.addEventListener("click", () => {
  stage = "runner";
  void settled(engine.runner().start(intent));
});
document.querySelector("#terminal")!.addEventListener("click", () => {
  stage = "runner";
  void settled(engine.sendTerminalPair(syntheticPromptUuid(200 + queues)));
});
document.querySelector("#change-image")!.addEventListener("click", () => {
  changedKinds.add("image");
});
document.querySelector("#change-video")!.addEventListener("click", () => {
  changedKinds.add("video");
});
document.querySelector("#gone-image")!.addEventListener("click", () => {
  goneKinds.add("image");
});
document.querySelector("#gone-video")!.addEventListener("click", () => {
  goneKinds.add("video");
});
export function snapshot() {
  return {
    queues,
    writes,
    observations,
    imageObservations,
    videoObservations,
    reads,
    starts,
    lastFailure,
    failureStage,
    failureName,
    childModes: [...childModes],
    bindCounts: [...bindCounts],
    uniqueReceiptCount: new Set(observedReceiptHandles).size,
    queuedClasses: structuredClone(queuedClasses),
    queuedAudio: [...queuedAudio],
    queuedLightning: structuredClone(queuedLightning),
    authorizedAcceleration: engine.snapshot().authorizedAcceleration,
    actions: engine.snapshot().actions,
    runner: engine.runner().snapshot(),
  };
}
declare global {
  interface Window {
    h3VisualSequence: { snapshot: typeof snapshot };
  }
}
window.h3VisualSequence = { snapshot };
