// App Mode route resolution: the three ways a run obtains one validated candidate workflow
// and its owned reference -- rebinding the existing canvas, materializing the pinned template,
// or connecting the context pipeline into a user canvas. Nothing here calls the host or writes
// the canvas; the controller owns the transaction around these resolutions ( split).
import { classifyHostMappingReadiness } from "./hostSeamContract";
import { readImageCropCapability } from "./imageCropCapability";
import { validateImageCrops } from "./imageCropContract";
import {
  applyPreparedSequenceCrops,
  resolvePreparedSequenceSpliceMedia,
} from "./preparedSequenceMedia";
import { applySequenceClosingGuide } from "./sequenceFrameMaterialization";
import {
  applySequenceContinuation,
  continuationShapeAdmitted,
} from "./sequenceContinuationMaterialization";
import { applyCanvasParameters } from "./sequenceTemplateCanvas";
import { readReplacedCanvas } from "./generationCanvas";
import { sizeUnsetCanvas } from "./canvasSizeWrite";
import { frameSourceScale } from "./sequenceGeometry";
import { SequenceMediaBindingError } from "./sequenceMediaBindings";
import { sequenceMediaAppModeError } from "./appModeError";
import {
  applyCustomAssets,
  applyCustomAssetsToCanvas,
  CustomAssetError,
  readHostAssetChoices,
} from "./customAssetResolution";
import { writeModelPatches } from "./templateModelPatches";
import {
  AUTOMATIC_MODEL_FILES,
  customSlotsFor,
  type ModelFileChoices,
} from "./modelFileSettings";
import {
  OfficialAssetResolutionError,
  readOfficialAssetInventoryFromNodeDefinitions,
  resolveOfficialAssets,
  type OfficialAssetResolution,
} from "./officialAssetResolution";
import {
  observeOwnedGraph,
  type OwnedGraphObservation,
  type OwnedGraphReference,
  type OwnedGraphScope,
} from "./ownedGraphIdentity";
import {
  bypassLightningLora,
  resolveFastGeneration,
  type FastGenerationOutcome,
} from "./templateAcceleration";
import { FRAME_BINDINGS } from "./templateGraphTopology";
import {
  MODE_TEMPLATE,
  rebindExistingContextAuthoring,
  spliceContextPipeline,
  TASK_MODE_FAMILY,
  TemplateSpliceError,
  type SpliceMediaIds,
  type SpliceResult,
} from "./templateMaterialization";
import {
  anchorMissingReason,
  AppModeError,
  appModeArtifactPrefix,
  graphFingerprint,
  MILLISECONDS_PER_SECOND,
  record,
  snapshotGraph,
  TEMPLATE_UNAVAILABLE_REASON,
  throwIfCancelled,
  type AppModeAdmission,
  type AppModeApp,
  type AppModeCompiledPrompt,
  type AppModeDetachedGraphFactory,
  type AppModeInputs,
  type AppModeStartOptions,
  type ExistingCompiledAdmission,
} from "./appModeContract";
import {
  resolveSpliceMedia,
  type AppModeTemplateLoader,
} from "./appModeTemplateSources";
import { existingOwnedReference } from "./canvasOwnedWrite";
import { probeGraphConstructor, probeGraphToPrompt } from "./hostSeams";
import { writeSegmentSeed } from "./segmentSeed";

export type ResolvedRouteCandidate = Readonly<{
  candidateWorkflow: unknown;
  ownedReference: OwnedGraphReference;
  expectedOwnedGraph: OwnedGraphObservation;
  expectedGraphFingerprint: string;
}>;

export type ResolvedExistingRoute = ResolvedRouteCandidate &
  Readonly<{ existingSubject: ExistingCompiledAdmission }>;

export type ResolvedMaterializeRoute = ResolvedRouteCandidate &
  Readonly<{
    materializedMedia: SpliceMediaIds;
    assetResolution: OfficialAssetResolution | undefined;
    /** What the run got from the template's Lightning switch; undefined when none was asked for. */
    fastGeneration: FastGenerationOutcome | undefined;
  }>;

export type MaterializeRouteOptions = Readonly<{
  canvasOnly?: boolean;
  signal: AbortSignal | undefined;
  artifactScope: AppModeStartOptions["artifactScope"];
  loadTemplate: AppModeTemplateLoader;
  readNodeDefinitions: () => unknown;
  nodeDefinitionReadinessReached: () => boolean;
  admitted: AppModeAdmission;
  preparedCanonicalPrompt: AppModeStartOptions["preparedCanonicalPrompt"];
  preparedSequenceMedia?: AppModeStartOptions["preparedSequenceMedia"];
  preparedContinuation?: AppModeStartOptions["preparedContinuation"];
  segmentSeedIndex?: AppModeStartOptions["segmentSeedIndex"];
  canvasParameters?: AppModeStartOptions["canvasParameters"];
  fastGeneration?: AppModeStartOptions["fastGeneration"];
  modelFiles?: AppModeStartOptions["modelFiles"];
}>;

/** The turbo LoRA slot of each mode family, as the asset resolution reports it. */
const TURBO_SLOT = Object.freeze({
  image_to_video: "image_turbo_lora",
  reference_to_video: "reference_turbo_lora",
} as const);

export function createHostDetachedGraph(
  app: AppModeApp,
  serialized: unknown,
): unknown {
  const constructor = probeGraphConstructor(app);
  if (constructor.status !== "ready")
    throw new AppModeError(
      "incompatible_seam",
      "the detached host graph constructor is unavailable",
    );
  try {
    // CRITICAL: construct from the live host graph class. Importing a second LiteGraph runtime
    // splits node registries and Pinia-scoped graph stores from the graph ComfyUI compiles.
    return new constructor.value(serialized);
  } catch {
    throw new AppModeError(
      "incompatible_seam",
      "the detached host graph constructor rejected the candidate safely",
    );
  }
}

// CRITICAL (, frontend 1.51.9): a definitions-carrying candidate must be compiled from
// the loaded root canvas. A detached compile loses the anchor prompt binding on that host.
export async function compileLoadedCandidate(
  app: AppModeApp,
): Promise<AppModeCompiledPrompt> {
  try {
    const compile = probeGraphToPrompt(app);
    if (compile.status !== "ready") throw new Error(compile.reason);
    return await Promise.resolve(compile.value());
  } catch {
    throw new AppModeError(
      "compile_failed",
      "the host could not compile the loaded H3 graph",
      undefined,
      "loaded_compile",
    );
  }
}

// IMPORTANT (, B-M1605-EXIST-01): only candidates with neither subgraph definitions nor a
// root graph id use this execution identity; see candidateRequiresHostLoadBeforeCompile.
export async function compileDetachedCandidate(
  app: AppModeApp,
  createDetachedGraph: AppModeDetachedGraphFactory,
  serialized: unknown,
): Promise<AppModeCompiledPrompt> {
  let detached: unknown;
  try {
    detached = createDetachedGraph(snapshotGraph(serialized));
  } catch (error) {
    if (error instanceof AppModeError) throw error;
    throw new AppModeError(
      "incompatible_seam",
      "the detached host graph constructor rejected the candidate safely",
    );
  }
  try {
    const compile = probeGraphToPrompt(app);
    if (compile.status !== "ready") throw new Error(compile.reason);
    return await Promise.resolve(compile.value(detached));
  } catch {
    throw new AppModeError(
      "compile_failed",
      "the host could not compile the detached H3 graph",
    );
  }
}

const customAssetRefused = (error: CustomAssetError): AppModeError =>
  new AppModeError("invalid_request", "a chosen model file cannot be used", {
    kind: "custom_asset_refused",
    cause: error.code,
    slot: error.slot,
  });

/** What a route over the user's own canvas needs to honour the files they chose. */
export type CanvasRouteAssets = Readonly<{
  modelFiles: ModelFileChoices | undefined;
  readNodeDefinitions: () => unknown;
  nodeDefinitionReadinessReached: () => boolean;
  /** The served templates a canvas route judges the user's size against. */
  loadTemplate: AppModeTemplateLoader;
}>;

/**
 * The chosen files, written into the user's graph before the candidate is fingerprinted. The host
 * registry is read only when a file is chosen, so an all-automatic run reads what it always did.
 */
function withChosenFiles(
  workflow: unknown,
  inputs: AppModeInputs,
  assets: CanvasRouteAssets,
): unknown {
  const choices = assets.modelFiles ?? AUTOMATIC_MODEL_FILES;
  const family = TASK_MODE_FAMILY[inputs.task_mode];
  if (family === undefined || customSlotsFor(choices, family).length === 0)
    return workflow;
  try {
    return applyCustomAssetsToCanvas({
      workflow,
      family,
      choices,
      nodeDefinitions: assets.nodeDefinitionReadinessReached()
        ? assets.readNodeDefinitions()
        : undefined,
    });
  } catch (error) {
    if (error instanceof CustomAssetError) throw customAssetRefused(error);
    throw error;
  }
}

/**
 * Existing route: bind the Sidebar request to the one shared Context authoring seam of the
 * visible H3 graph. The rebound workflow is the candidate; its owned reference is the
 * previously written one when this workflow was materialized by this session.
 */
export async function resolveExistingRoute(
  serialized: unknown,
  inputs: AppModeInputs,
  signal: AbortSignal | undefined,
  priorOwnedReference: OwnedGraphReference | undefined,
  assets: CanvasRouteAssets,
): Promise<ResolvedExistingRoute> {
  let rebound;
  try {
    throwIfCancelled(signal);
    rebound = rebindExistingContextAuthoring(record(serialized) ?? {}, {
      taskMode: inputs.task_mode,
      userIntent: inputs.user_intent,
      durationSeconds: inputs.duration_milliseconds / MILLISECONDS_PER_SECOND,
    });
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted)
      throw new AppModeError(
        "cancelled",
        "App Mode was cancelled before the canvas was changed",
      );
    throw new AppModeError(
      "incompatible_graph",
      "the Sidebar request could not be bound to one shared Context authoring seam",
    );
  }
  const existingSubject: ExistingCompiledAdmission = Object.freeze({
    requestNodeId: rebound.requestNodeId,
    durationSourceNodeId: rebound.durationSourceNodeId,
    visibleAnchorNodeId: rebound.anchorNodeId,
    anchorNodeId: rebound.compiledAnchorNodeId,
    anchorNodeType: rebound.anchorNodeType,
    productShellNodeId: rebound.productShellNodeId,
  });
  const ownedReference = priorOwnedReference ?? existingOwnedReference(rebound);
  const workflow = await sizeUnsetCanvas(
    withChosenFiles(rebound.workflow, inputs, assets),
    inputs.task_mode,
    rebound.anchorNodeId,
    assets.loadTemplate,
  );
  let candidateWorkflow: unknown;
  let expectedGraphFingerprint: string;
  let expectedOwnedGraph: OwnedGraphObservation;
  try {
    throwIfCancelled(signal);
    candidateWorkflow = workflow;
    expectedGraphFingerprint = graphFingerprint(candidateWorkflow);
    expectedOwnedGraph = observeOwnedGraph(candidateWorkflow, ownedReference);
    throwIfCancelled(signal);
  } catch (error) {
    if (error instanceof AppModeError) {
      if (error.code === "stale_graph") throw error;
      if (error.code === "incompatible_seam") throw error;
    }
    if (signal?.aborted)
      throw new AppModeError(
        "cancelled",
        "App Mode was cancelled without accepting the Sidebar update",
      );
    throw new AppModeError(
      "incompatible_graph",
      "the bounded existing-graph candidate could not be validated safely",
    );
  }
  return Object.freeze({
    candidateWorkflow,
    ownedReference,
    expectedOwnedGraph,
    expectedGraphFingerprint,
    existingSubject,
  });
}

/**
 * Materialize route: the pinned official template is the workflow. Official assets are
 * resolved against the host inventory and the context pipeline is spliced in before any
 * canvas write, so every refusal here leaves the canvas untouched.
 */
export async function resolveMaterializeRoute(
  serialized: unknown,
  inputs: AppModeInputs,
  options: MaterializeRouteOptions,
): Promise<ResolvedMaterializeRoute> {
  const signal = options.signal;
  //  D11 option (b): the pinned official template *is* the workflow.
  // The H3 context pipeline is spliced into its prompt input; the sampler,
  // decode and sink chain arrive from the template unmodified, which is
  // what makes the materialized graph directly generation-capable instead
  // of the conditioning-only graph this item replaces.
  validateImageCrops(inputs, options.canvasOnly === true);
  // The request contract used to be enforced by the API-prompt builder.
  // The builder is gone, so the route enforces it directly -- before the
  // template is fetched, and therefore before anything is loaded.
  const sequence = options.preparedSequenceMedia;
  const media =
    sequence === undefined
      ? resolveSpliceMedia(serialized, inputs, options.canvasOnly === true)
      : resolvePreparedSequenceSpliceMedia(inputs, sequence);
  const templateName = MODE_TEMPLATE[inputs.task_mode];
  if (media === undefined || templateName === undefined)
    throw new AppModeError(
      "incompatible_graph",
      "a selected host-owned media source is not a visible supported loader output",
    );
  let spliced: SpliceResult;
  let ownedReference: OwnedGraphReference;
  let assetResolution: OfficialAssetResolution | undefined;
  let fastGeneration: FastGenerationOutcome | undefined;
  let canvasSized = false;
  try {
    throwIfCancelled(signal);
    const template = await Promise.resolve(options.loadTemplate(templateName));
    throwIfCancelled(signal);
    let materializationTemplate = record(template) ?? {};
    // a placed graph keeps what the user set on the tab it replaces. A sequence child runs
    // the values stored on its authorization and never reads the tab.
    const canvas =
      options.canvasParameters ??
      (sequence === undefined
        ? await readReplacedCanvas(
            serialized,
            inputs.task_mode,
            materializationTemplate,
            options.loadTemplate,
          )
        : undefined);
    throwIfCancelled(signal);
    const spliceCanvas =
      sequence === undefined ? canvas : sequence.canvasParameters;
    const sizedByImage =
      sequence === undefined
        ? (FRAME_BINDINGS[inputs.task_mode]?.length ?? 0) > 0
        : sequence.sequenceTaskMode !== "ref2va";
    canvasSized = sizedByImage && frameSourceScale(spliceCanvas) === null;
    if (canvas !== undefined)
      // CRITICAL: the user's values and the default size are written into the template every child
      // materializes, before the splice, so every segment of one video runs the same settings and
      // size. A frame sequence sizes every segment from one image, so its selector is written only
      // where the user chose an aspect. A child left to its template's own values would deliver a
      // middle segment of another size beside its neighbours.
      materializationTemplate = applyCanvasParameters(
        materializationTemplate,
        TASK_MODE_FAMILY[inputs.task_mode]!,
        canvas,
        sizedByImage,
      );
    // . Resolve against the host's already-loaded combo arrays and
    // finish every serialized mutation before the first canvas write.
    // Connect/adopt never enter this block, so a later user choice cannot
    // be overwritten by the materialization ladder.
    const nodeDefinitions = options.readNodeDefinitions();
    const definitionsReady = options.nodeDefinitionReadinessReached();
    const nodeDefinitionReadiness = classifyHostMappingReadiness(
      nodeDefinitions,
      definitionsReady,
    );
    if (
      (inputs.image_crops !== undefined ||
        sequence?.bindings?.entries.some((row) => row.transform !== null)) &&
      !readImageCropCapability(nodeDefinitions, definitionsReady)
    )
      throw new AppModeError(
        "incompatible_seam",
        "the native crop node is unavailable",
        { kind: "image_crop_unavailable" },
      );
    const modelFiles = options.modelFiles ?? AUTOMATIC_MODEL_FILES;
    const modeFamily = TASK_MODE_FAMILY[inputs.task_mode];
    const chosenSlots =
      modeFamily === undefined ? [] : customSlotsFor(modelFiles, modeFamily);
    // A chosen file cannot be checked without the host's lists, and must not be dropped.
    if (chosenSlots.length > 0 && nodeDefinitionReadiness !== "ready")
      throw new CustomAssetError(
        "custom_asset_list_unreadable",
        chosenSlots[0]!,
      );
    if (nodeDefinitionReadiness === "ready") {
      const family = TASK_MODE_FAMILY[inputs.task_mode];
      if (family === undefined)
        throw new OfficialAssetResolutionError("missing_loader_seam");
      try {
        assetResolution = resolveOfficialAssets(
          materializationTemplate,
          family,
          readOfficialAssetInventoryFromNodeDefinitions(nodeDefinitions),
        );
        materializationTemplate = assetResolution.workflow;
      } catch (error) {
        // CRITICAL: model inventory is advisory. An unrecognized filename or
        // COMBO shape must leave the template available for native queue-time
        // validation; only the actual splice and host-readiness checks gate it.
        if (
          !(error instanceof OfficialAssetResolutionError) ||
          error.code === "invalid_manifest"
        )
          throw error;
      }
      // CRITICAL: after the advisory block and outside its catch (customAssetResolution.ts).
      if (chosenSlots.length > 0) {
        assetResolution = applyCustomAssets({
          template: materializationTemplate,
          family,
          choices: modelFiles,
          nodeDefinitions,
          advisory: assetResolution,
        });
        materializationTemplate = assetResolution.workflow;
      }
    } else if (nodeDefinitionReadiness === "present_not_ready") {
      // IMPORTANT: a registry observed before the host readiness point is
      // not evidence that the public collection is empty or unavailable.
      throw new OfficialAssetResolutionError("invalid_host_inventory");
    }
    if (options.fastGeneration !== undefined) {
      // CRITICAL: the one place the template's Lightning values are set, and it must stay
      // here. It acts on the template this route materializes (a frame parent's t2va child loads
      // t2v, not the parent's i2v authority) and sits outside the `ready` block above: that block
      // swallows asset-resolution errors, so a call inside it could be skipped silently and run a
      // child on full steps after its parent was authorized as lightning.
      // Only the template's own Boolean and the step value of the path taken are written, through
      // the instance's promoted widgets when they are linked (templateAcceleration.ts). Tempting
      // edits that break this: writing an inner subgraph node whose value is linked (the link
      // overrides it, so nothing changes); writing the scheduler or the switches; applying it on
      // the `existing` or connect route, where the canvas is the user's; and moving it into the
      // `ready` block. On those two routes only the files the user chose are written
      // (`withChosenFiles`; a chosen LoRA takes its own steps when the user's switch is on):
      // never this setting, never the switch, never an automatic slot. The clone is deliberate:
      // a loader may cache its parsed template, and an unreadable host skips the asset
      // resolver's own clone.
      const family = TASK_MODE_FAMILY[inputs.task_mode];
      const turboResolved =
        family !== undefined &&
        assetResolution !== undefined &&
        !assetResolution.unresolvedSlots.includes(TURBO_SLOT[family]);
      const writable = structuredClone(materializationTemplate);
      const resolution = resolveFastGeneration(
        writable,
        options.fastGeneration,
        turboResolved,
      );
      if (resolution.kind === "refused")
        throw new AppModeError(
          "fast_generation_child_mismatch",
          "the host no longer supports the fast generation this sequence was authorized with",
        );
      materializationTemplate = writable;
      fastGeneration = resolution.outcome;
    }
    // CRITICAL: the host validates every loader in a prompt, also one behind the unused side of a
    // switch, so a missing turbo file refuses the whole run (`value_not_in_list`) even on standard
    // steps. Bypassing that one loader is what lets the run start. It stays after the block above so
    // that an authorized child still refuses first, and it does not depend on a fast generation
    // request. No inventory (`assetResolution` undefined) means nothing was observed: keep the loader.
    if (
      modeFamily !== undefined &&
      assetResolution?.unresolvedSlots.includes(TURBO_SLOT[modeFamily])
    )
      materializationTemplate = bypassLightningLora(materializationTemplate);
    // CRITICAL: the canvas's model patches are written here and nowhere else: after fast generation
    // and the bypass above (a same-file LoRA is judged against the loader this run really has), and
    // before the splice (the owned-graph baseline must include them). A single generation carries
    // none, so its graphs stay byte-identical. Tempting edits that break this: moving it before
    // `resolveFastGeneration`, or into the `ready` block, whose catch swallows a refusal.
    if (
      spliceCanvas?.model_patches !== undefined &&
      spliceCanvas.model_patches.length > 0
    )
      materializationTemplate = writeModelPatches(materializationTemplate, {
        patches: spliceCanvas.model_patches,
        schedulerPatches: spliceCanvas.scheduler_patches ?? 0,
        hostLoras:
          nodeDefinitionReadiness === "ready"
            ? readHostAssetChoices(nodeDefinitions, "image_turbo_lora")
            : undefined,
      });
    spliced = spliceContextPipeline(materializationTemplate, {
      taskMode: inputs.task_mode,
      // A visual Ref2VA child is its own mode family; only a frame parent names a frame mode.
      ...(sequence === undefined || sequence.sequenceTaskMode === "ref2va"
        ? {}
        : { sequenceTaskMode: sequence.sequenceTaskMode }),
      ...(spliceCanvas === undefined ? {} : { canvasParameters: spliceCanvas }),
      userIntent: inputs.user_intent,
      durationSeconds: inputs.duration_milliseconds / MILLISECONDS_PER_SECOND,
      media,
      artifactPrefix: appModeArtifactPrefix(inputs, options.artifactScope),
      canonicalLowering:
        options.preparedCanonicalPrompt === undefined
          ? undefined
          : {
              baseReportFingerprint:
                options.preparedCanonicalPrompt.baseReportFingerprint,
              baseReportRevision:
                options.preparedCanonicalPrompt.baseReportRevision,
              overrideRevision:
                options.preparedCanonicalPrompt.overrideRevision,
              reason: options.preparedCanonicalPrompt.reason,
            },
    });
    // CRITICAL ( A1): written straight after the splice and before the join, so the join and
    // every later step see the segment's own seed. The write is the only seed the product makes.
    const seeded =
      options.segmentSeedIndex === undefined
        ? undefined
        : writeSegmentSeed(spliced.workflow, options.segmentSeedIndex);
    const continuation = options.preparedContinuation;
    const pinned = continuation?.join_policy === "continuation_v1";
    if (sequence !== undefined) {
      spliced = applyPreparedSequenceCrops(spliced, inputs, sequence);
      if (inputs.task_mode === "l2va" || inputs.task_mode === "fl2va")
        spliced = applySequenceClosingGuide(
          spliced,
          inputs.duration_milliseconds / MILLISECONDS_PER_SECOND,
        );
    }
    let continuationScope: OwnedGraphScope | undefined;
    let continuationRoot:
      | Readonly<{ nodeIds: readonly string[]; linkIds: readonly string[] }>
      | undefined;
    if (continuation !== undefined) {
      if (options.canvasOnly === true)
        throw new AppModeError(
          "invalid_request",
          "a continuous join is never prepared onto a canvas alone",
        );
      // The last splice step. A join is spliced only for a mode in the table and a local shape
      // of that mode; any other child with a join is refused before anything loads.
      // Without sequence media the plan is text-only: T2VA is its only mode.
      const globalMode = sequence?.sequenceTaskMode ?? "t2va";
      if (!continuationShapeAdmitted(globalMode, inputs.task_mode, pinned))
        throw new TemplateSpliceError("continuation_seam", "continuation_seam");
      const joined = applySequenceContinuation(spliced, continuation);
      spliced = joined.result;
      continuationScope = joined.scope;
      continuationRoot = joined.root;
    }
    const continuationRootNodes = new Set(continuationRoot?.nodeIds ?? []);
    const mediaNodes =
      sequence === undefined
        ? []
        : (spliced.workflow.nodes as Record<string, unknown>[])
            .filter(
              (node) =>
                [
                  "LoadImage",
                  "ImageCropV2",
                  "ImageScaleToTotalPixels",
                  "GetImageSize",
                  "MiniMaxH3AddGuide",
                  // A visual child also owns its video loaders and the components after them.
                  ...(sequence.sequenceTaskMode === "ref2va"
                    ? ["LoadVideo", "GetVideoComponents"]
                    : []),
                ].includes(String(node.type)) ||
                node.id === spliced.anchorNodeId,
            )
            // A root join's pin guide is the join's, never a media node.
            .filter((node) => !continuationRootNodes.has(String(node.id)));
    const mediaIds = new Set(mediaNodes.map((node) => String(node.id)));
    const mediaLinks =
      sequence === undefined
        ? []
        : (spliced.workflow.links as unknown[][]).filter(
            (edge) =>
              mediaIds.has(String(edge[1])) || mediaIds.has(String(edge[3])),
          );
    ownedReference = Object.freeze({
      nodeIds: Object.freeze([
        ...new Set([
          ...spliced.ownedNodeIds.map(String),
          ...mediaIds,
          ...(continuationRoot?.nodeIds ?? []),
        ]),
      ]),
      linkIds: Object.freeze([
        ...new Set([
          ...spliced.ownedLinkIds.map(String),
          ...mediaLinks.map((edge) => String(edge[0])),
          ...(continuationRoot?.linkIds ?? []),
        ]),
      ]),
      anchorNodeId: String(spliced.anchorNodeId),
      authoredWidgetNodeIds: Object.freeze([
        ...new Set([
          ...spliced.authoredWidgetNodeIds.map(String),
          // The product authors the segment's seed widget, as it does a media node's.
          ...(seeded === undefined ? [] : [seeded.nodeId]),
          ...mediaNodes
            .filter((node) => node.id !== spliced.anchorNodeId)
            .map((node) => String(node.id)),
        ]),
      ]),
      // F3: the join's nodes and links live in the instance's private definition, which the root
      // rows above never show; they are fenced there by identity.
      ...(continuationScope === undefined ? {} : { scope: continuationScope }),
    });
  } catch (error) {
    if (signal?.aborted)
      throw new AppModeError(
        "cancelled",
        "App Mode was cancelled before the canvas was replaced",
      );
    if (error instanceof AppModeError) throw error;
    if (error instanceof SequenceMediaBindingError)
      throw sequenceMediaAppModeError(
        error.category === "sequence_media_unavailable"
          ? error.category
          : "sequence_media_changed",
        error,
      );
    if (error instanceof CustomAssetError) throw customAssetRefused(error);
    // Nothing has been loaded yet, so there is nothing to roll back: a
    // template that cannot be read or spliced leaves the canvas untouched.
    if (
      error instanceof TemplateSpliceError &&
      error.code === "too_many_references"
    )
      throw new AppModeError(
        "reference_capacity_exceeded",
        "the reference selection exceeds the file or audio limits",
      );
    throw new AppModeError(
      "incompatible_seam",
      error instanceof TemplateSpliceError ||
        error instanceof OfficialAssetResolutionError
        ? "the pinned generation template no longer carries the expected splice point"
        : "the pinned generation template could not be read from the host",
      error instanceof OfficialAssetResolutionError
        ? undefined
        : TEMPLATE_UNAVAILABLE_REASON,
    );
  }
  // D5: a template whose sink prefix could not be written is a template
  // this build cannot attribute an artifact from, and it is refused rather
  // than queued under the shared default location.
  if (!spliced.artifactPrefixApplied)
    throw new AppModeError(
      "incompatible_seam",
      "the pinned generation template no longer carries the expected splice point",
      TEMPLATE_UNAVAILABLE_REASON,
    );
  // CRITICAL: replacement cannot be the probe for a malformed duration
  // seam. Refuse while the user's current canvas is still untouched.
  if (!spliced.durationApplied)
    throw new AppModeError(
      "incompatible_seam",
      "the pinned generation template no longer carries the expected duration source",
      TEMPLATE_UNAVAILABLE_REASON,
    );
  const materializedMedia: SpliceMediaIds = canvasSized
    ? { ...spliced.mediaNodeIds, canvasSized }
    : spliced.mediaNodeIds;
  let candidateWorkflow: unknown;
  let expectedGraphFingerprint: string;
  let expectedOwnedGraph: OwnedGraphObservation;
  try {
    throwIfCancelled(signal);
    candidateWorkflow = spliced.workflow;
    expectedGraphFingerprint = graphFingerprint(candidateWorkflow);
    expectedOwnedGraph = observeOwnedGraph(candidateWorkflow, ownedReference);
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted)
      throw new AppModeError(
        "cancelled",
        "App Mode was cancelled before the replacement graph was written",
      );
    throw new AppModeError(
      "compile_failed",
      "the qualified Base graph candidate has no stable identity",
      undefined,
      "materialized_identity",
    );
  }
  return Object.freeze({
    candidateWorkflow,
    ownedReference,
    expectedOwnedGraph,
    expectedGraphFingerprint,
    materializedMedia,
    assetResolution,
    fastGeneration,
  });
}

/**
 * Connect route: the user canvas is the graph; the context pipeline is inserted and exactly
 * one native H3 anchor's `prompt` is rewired. Nothing else on the canvas is read or rewritten,
 * except the loaders of the files the user chose (`withChosenFiles`).
 */
export async function resolveConnectRoute(
  serialized: unknown,
  inputs: AppModeInputs,
  signal: AbortSignal | undefined,
  designatedAnchorId: number | undefined,
  assets: CanvasRouteAssets,
): Promise<ResolvedRouteCandidate> {
  //  D13. The canvas is the graph; this route inserts the context
  // pipeline into it and rewires exactly one native H3 anchor's `prompt`.
  // Everything else the user assembled is left alone, which is why the
  // splice runs in connect mode and why nothing here reads or rewrites a
  // media input or the artifact location. A loader is rewritten only for a
  // file the user chose; an automatic slot keeps the user's own.
  //
  // The splice is visible on purpose: substituting the prompt at compile
  // time would hide the effective prompt from the canvas, which section
  // 2.4 rejects outright.
  let spliced;
  let ownedReference: OwnedGraphReference;
  try {
    throwIfCancelled(signal);
    spliced = spliceContextPipeline(record(serialized) ?? {}, {
      taskMode: inputs.task_mode,
      userIntent: inputs.user_intent,
      durationSeconds: inputs.duration_milliseconds / MILLISECONDS_PER_SECOND,
      connect: true,
      designatedAnchorId,
    });
    ownedReference = Object.freeze({
      nodeIds: Object.freeze(spliced.ownedNodeIds.map(String)),
      linkIds: Object.freeze(spliced.ownedLinkIds.map(String)),
      anchorNodeId: String(spliced.anchorNodeId),
      authoredWidgetNodeIds: Object.freeze(
        spliced.authoredWidgetNodeIds.map(String),
      ),
    });
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted)
      throw new AppModeError(
        "cancelled",
        "App Mode was cancelled before the canvas was changed",
      );
    if (error instanceof AppModeError) throw error;
    // Nothing was written, so there is nothing to roll back. Each refusal
    // names what the user has to change rather than what this module
    // wanted, because the graph is theirs.
    const code =
      error instanceof TemplateSpliceError ? error.code : "malformed";
    throw new AppModeError(
      "incompatible_graph",
      code === "task_mode_mismatch"
        ? "the designated node targets a different task mode than the one selected"
        : code === "ambiguous_anchor"
          ? "the canvas carries several H3 generation nodes; designate the one to connect"
          : code === "unknown_anchor"
            ? "the designated node is not an H3 generation node on this canvas"
            : code === "already_connected"
              ? "this canvas already contains an H3 Context pipeline; queue the current H3 graph instead"
              : code === "no_anchor"
                ? "the canvas carries no H3 generation node the prompt could reach"
                : "the current canvas could not be connected safely",
      code === "no_anchor" || code === "unknown_anchor"
        ? anchorMissingReason(inputs.task_mode)
        : code === "connect_missing_first_frame"
          ? { kind: "connect_missing_first_frame" }
          : code === "connect_missing_last_frame"
            ? { kind: "connect_missing_last_frame" }
            : undefined,
    );
  }
  const workflow = await sizeUnsetCanvas(
    withChosenFiles(spliced.workflow, inputs, assets),
    inputs.task_mode,
    spliced.anchorNodeId,
    assets.loadTemplate,
  );
  let candidateWorkflow: unknown;
  let expectedGraphFingerprint: string;
  let expectedOwnedGraph: OwnedGraphObservation;
  try {
    throwIfCancelled(signal);
    candidateWorkflow = workflow;
    expectedGraphFingerprint = graphFingerprint(candidateWorkflow);
    expectedOwnedGraph = observeOwnedGraph(candidateWorkflow, ownedReference);
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted)
      throw new AppModeError(
        "cancelled",
        "App Mode was cancelled before the connected graph was written",
      );
    throw new AppModeError(
      "compile_failed",
      "the connected graph candidate has no stable identity",
    );
  }
  return Object.freeze({
    candidateWorkflow,
    ownedReference,
    expectedOwnedGraph,
    expectedGraphFingerprint,
  });
}
