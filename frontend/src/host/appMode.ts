import { qualifyAppMode } from "./appModeQualification";
import { compiledPromptAdmissionFailure } from "./compiledMetadata";
import { readImageCropCapability } from "./imageCropCapability";
import {
  createImageCropSources,
  type MeasureSourceImage,
} from "./imageCropSource";
import {
  hasChosenCanvasMedia,
  validateCanvasPreparationInputs,
} from "./appModeCanvasPreparation";
export { qualifyAppMode } from "./appModeQualification";

import { createAppModeCanvasSources } from "./appModeCanvasSources";
import { createFastGenerationFamilyProbe } from "./appModeFastGenerationFamily";
import { createReferenceRouteProbe } from "./appModeReferenceRoute";
import { createAppModeModelFiles } from "./appModeModelFiles";
import { H3_SHELL_MANIFEST, inspectH3GraphAdmission } from "./graphAdapter";
import { readQueueMetadataCompatibleGraph } from "./graphSerialization";
import { createPreparedSequenceGraphGuard } from "./preparedSequenceGraph";
import { observeManagedAppModeSources } from "./appModeSourceObservation";
import { ManagedSerialSequenceRunnerError } from "./managedSequenceRunnerContract";
import { SequenceMediaBindingError } from "./sequenceMediaBindings";
import { sequenceMediaAppModeError } from "./appModeError";
import {
  observeOwnedGraph,
  type OwnedGraphObservation,
  type OwnedGraphReference,
} from "./ownedGraphIdentity";
import {
  probeGraphToPrompt,
  readVisibleGraph,
  serializeGraph,
} from "./hostSeams";
import {
  cloneQueueEnvelope,
  invokeQueue,
  observeQueueSeam,
  probeQueueCallable,
} from "./queueSeam";
import {
  MODE_TEMPLATE,
  rebindExistingContextAuthoring,
  spliceContextPipeline,
  type SpliceMediaIds,
  TASK_MODE_FAMILY,
  TemplateSpliceError,
} from "./templateMaterialization";
import {
  ADMISSION_MESSAGES,
  admissionBlocksQueue,
  admissionBlocksRoute,
  ADMITTED,
  candidateRequiresHostLoadBeforeCompile,
  generationAdmissionRefusalReason,
} from "./appModeAdmission";
import { compiledPromptMatchesVisibleGraph } from "./appModeCensus";
import {
  anchorMissingReason,
  APP_MODE_TASK_MODES,
  type AppModeAdmission,
  type AppModeApi,
  type AppModeApp,
  appModeArtifactPrefix,
  type AppModeCapability,
  type AppModeCompiledPrompt,
  type AppModeDetachedGraphFactory,
  AppModeError,
  type AppModeInputs,
  type AppModeProfileLoader,
  type ProductionCanonicalLowering,
  type AppModeStartOptions,
  type AppModeStartResult,
  type AppModeCanvasResult,
  type CompiledPromptRoute,
  contentFreeBootstrapWorkflow,
  type ExistingCompiledAdmission,
  fingerprint,
  graphFingerprint,
  graphNodes,
  isSafeCompiledPromptEnvelope,
  type ManagedAppModeQueueAuthority,
  type ManagedAppModeQueueFailureDisposition,
  MILLISECONDS_PER_SECOND,
  normalizeAppModeCompiledPrompt,
  record,
  snapshotGraph,
  TEMPLATE_UNAVAILABLE_REASON,
  throwIfCancelled,
  validateConnectInputs,
  validateExistingInputs,
  validatePreparedMaterializationInputs,
  validatePreparedCanonicalStart,
} from "./appModeContract";
import {
  compiledPromptMatchesOfficialAssetResolution,
  compiledPromptMatchesRequestedRoute,
  isCompatibleExistingPrompt,
  resolveOpaqueSources,
} from "./appModeExistingRoute";
import {
  buildManagedAppModePreparation,
  projectManagedExecutionPrompt,
  recordManagedExecutionIdentity,
} from "./appModeManagedPreparation";
import {
  continuationPromptAdmitted,
  writeContinuationHandles,
} from "./sequenceContinuationPrompt";
import {
  type AppModeTemplateLoader,
  createDefaultTemplateLoader,
} from "./appModeTemplateSources";
import {
  assertGraphWriteAuthority,
  assertPendingGraphWriteAuthority,
  captureGraphWriteAuthority,
  ownedAuthorityAfterPartialBootstrap,
  ownedAuthorityBeforeWrite,
  probeGraphWriter,
  readActiveWorkflow,
  restoreGraph,
  type OwnedGraphConfigure,
  type OwnedGraphWriteAuthority,
  writeValidatedGraph,
} from "./canvasOwnedWrite";
import {
  resolveConnectRoute,
  compileDetachedCandidate,
  compileLoadedCandidate,
  createHostDetachedGraph,
  resolveExistingRoute,
  resolveMaterializeRoute,
} from "./appModeRoutes";

export {
  admissionBlocksQueue,
  admissionBlocksRoute,
  admitGenerationProfile,
  candidateRequiresHostLoadBeforeCompile,
} from "./appModeAdmission";
export {
  compiledPromptMatchesVisibleGraph,
  listAppModeImageSources,
  listAppModeMediaSources,
} from "./appModeCensus";
export {
  APP_MODE_ARTIFACT_PREFIX_ROOT,
  APP_MODE_DEFAULT_LENGTH,
  APP_MODE_MAX_DURATION_MILLISECONDS,
  APP_MODE_MAX_DURATION_SECONDS,
  APP_MODE_MAX_FRAME_COUNT,
  APP_MODE_MIN_FRAME_COUNT,
  APP_MODE_MODE_CAPABILITIES,
  APP_MODE_TASK_MODES,
  APP_MODE_WORKFLOW_ID,
  AppModeError,
  PREPARED_GRAPH_OBSERVATION_SCHEMA,
  PRODUCTION_CANONICAL_LOWERING_SCHEMA,
  appModeArtifactPrefix,
  fingerprint,
  graphFingerprint,
  graphProjectionIdentity,
  graphStructureFingerprint,
  normalizeAppModeCompiledPrompt,
  referenceVideoSoundtrackOf,
  validateConnectInputs,
  validateExistingInputs,
  validateInputs,
} from "./appModeContract";
export type {
  AppModeAdmission,
  AppModeAdmissionReason,
  AppModeApi,
  AppModeApp,
  AppModeCapability,
  AppModeCompiledPrompt,
  AppModeDetachedGraphFactory,
  AppModeImageSource,
  AppModeInputs,
  AppModeMediaKind,
  AppModeMediaSource,
  AppModeProfileLoader,
  AppModeRefusalReason,
  AppModeStartOptions,
  AppModeStartResult,
  AppModeCanvasResult,
  AppModeTaskMode,
  ExistingCompiledAdmission,
  ManagedAppModeCanvasIdentity,
  ManagedAppModeExecutionProjector,
  ManagedAppModePreflight,
  ManagedAppModePreparation,
  ManagedAppModeQueueAuthority,
  ManagedAppModeQueueFailureDisposition,
  PreparedGraphObservation,
  ProductionCanonicalLowering,
} from "./appModeContract";
export {
  compiledPromptMatchesOfficialAssetResolution,
  compiledPromptMatchesRequestedRoute,
  isCompatibleExistingPrompt,
} from "./appModeExistingRoute";
export {
  buildManagedAppModePreparation,
  buildManagedSourceIdentityRequest,
} from "./appModeManagedPreparation";
export { APP_MODE_MAX_TEMPLATE_BYTES } from "./appModeTemplateSources";
export type { AppModeTemplateLoader } from "./appModeTemplateSources";
export type { OwnedGraphConfigure } from "./canvasOwnedWrite";

import type { FastGenerationOutcome } from "./templateAcceleration";
export type { ReferenceVideoSoundtrack } from "./templateMaterialization";
export { OFFICIAL_LENGTH_EXPRESSION } from "./templateMaterialization";

export function createAppModeController(
  app: AppModeApp,
  api: AppModeApi,
  options: {
    loadTemplate?: AppModeTemplateLoader;
    loadProfile?: AppModeProfileLoader;
    beginOwnedGraphConfigure?: OwnedGraphConfigure;
    readNodeDefinitions?: () => unknown;
    nodeDefinitionReadinessReached?: () => boolean;
    createDetachedGraph?: AppModeDetachedGraphFactory;
    measureSourceImage?: MeasureSourceImage;
  } = {},
) {
  // Capture the wrapper-detection baseline for observeQueueSeam.
  const constructionProbe = probeQueueCallable(api);
  const controllerQueueCallable: unknown =
    constructionProbe.status === "ready"
      ? constructionProbe.callable
      : undefined;
  const capability = (): AppModeCapability =>
    qualifyAppMode(app, api, options.createDetachedGraph);
  const beginOwnedConfigure = options.beginOwnedGraphConfigure;
  const createDetachedGraph =
    options.createDetachedGraph ??
    ((serialized: unknown) => createHostDetachedGraph(app, serialized));
  const loadTemplate = options.loadTemplate ?? createDefaultTemplateLoader(api);
  // The exact workflow object is the only durable in-session owner. Retaining
  // the write-time IDs here avoids rediscovering ownership from user topology.
  const ownedByWorkflow = new WeakMap<object, OwnedGraphReference>();
  const hostFiles = createAppModeModelFiles(api, options, loadTemplate);
  const { readNodeDefinitions, nodeDefinitionReadinessReached } = hostFiles;
  const { admission, turboLora } = hostFiles.views;
  const preparedCanvases = new WeakSet<object>();
  const cropSources = createImageCropSources({
    api,
    readGraph: () => readVisibleGraph(app),
    measureSourceImage: options.measureSourceImage,
  });
  return {
    cropSources,
    cropAvailable: () =>
      readImageCropCapability(
        readNodeDefinitions(),
        nodeDefinitionReadinessReached(),
      ),
    capability,
    ...hostFiles.views,
    fastGenerationFamily: createFastGenerationFamilyProbe({
      admission,
      turboLora,
      loadTemplate,
    }),
    referenceRoute: createReferenceRouteProbe({ loadTemplate, ...hostFiles }),
    hasPreparedCanvas: () => {
      const workflow = readActiveWorkflow(app);
      return (
        workflow !== undefined &&
        workflow !== null &&
        preparedCanvases.has(workflow)
      );
    },
    activeWorkflow: () => readActiveWorkflow(app),
    ...createAppModeCanvasSources(app, loadTemplate),
    start: (inputs: AppModeInputs, options: AppModeStartOptions = {}) =>
      execute(inputs, options, false),
    prepareCanvas: (inputs: AppModeInputs, options: AppModeStartOptions = {}) =>
      execute(inputs, options, true),
  };

  function execute(
    inputs: AppModeInputs,
    options: AppModeStartOptions,
    canvasOnly: false,
  ): Promise<AppModeStartResult>;
  function execute(
    inputs: AppModeInputs,
    options: AppModeStartOptions,
    canvasOnly: true,
  ): Promise<AppModeCanvasResult>;
  async function execute(
    inputs: AppModeInputs,
    options: AppModeStartOptions,
    canvasOnly: boolean,
  ): Promise<AppModeStartResult | AppModeCanvasResult> {
    const signal = options.signal;
    const prepareManaged = canvasOnly ? undefined : options.prepareManaged;
    if (!canvasOnly && options.prepareOnly === true)
      throw new AppModeError(
        "invalid_request",
        "canvas preparation must use prepareCanvas",
      );
    throwIfCancelled(signal);
    const qualified = capability();
    if (qualified.status !== "ready")
      throw new AppModeError("incompatible_seam", qualified.reason);
    const snapshot = serializeGraph(app);
    if (snapshot.status !== "ready")
      throw new AppModeError(
        "incompatible_seam",
        snapshot.reason === "graph_serialize_failed"
          ? "the host graph snapshot seam failed safely"
          : "the host graph snapshot seam is unavailable",
      );
    let serialized: unknown = snapshot.value;
    const connecting = options.connectExisting !== undefined;
    if (connecting || options.useExisting === true) {
      try {
        // CRITICAL: validate every existing-canvas workflow envelope before
        // snapshot/fingerprint cloning can invoke extension accessors.
        serialized = readQueueMetadataCompatibleGraph(serialized).graph;
      } catch {
        throw new AppModeError(
          "incompatible_graph",
          "the current canvas contains unsupported serialized queue metadata",
        );
      }
    }
    const beforeLoad = snapshotGraph(serialized);
    let beforeFingerprint: string;
    try {
      beforeFingerprint = graphFingerprint(serialized);
    } catch {
      throw new AppModeError(
        "incompatible_seam",
        "the host graph snapshot has no stable identity",
      );
    }
    const existingNodeCount = graphNodes(serialized).length;
    // Three routes, and exactly one of them per run. `connecting` and
    // `adopting` differ in what they do to the canvas but agree on what they
    // do *not* do: neither writes a template, so neither is held to the
    // template's admission or its artifact location.
    const chosen = [
      options.useExisting === true,
      options.replaceExisting === true,
      connecting,
    ].filter(Boolean).length;
    if (chosen > 1)
      throw new AppModeError(
        "invalid_request",
        "existing-graph binding, replacement and connect are mutually exclusive",
      );
    const adopting = options.useExisting === true || connecting;
    if (
      canvasOnly &&
      (adopting || options.preparedCanonicalPrompt !== undefined)
    )
      throw new AppModeError(
        "invalid_request",
        "canvas preparation requires a new or explicitly replaced template",
      );
    if (adopting && existingNodeCount === 0)
      throw new AppModeError(
        "incompatible_graph",
        "the current canvas is empty; start the canonical Base graph instead",
        anchorMissingReason(inputs.task_mode),
      );
    // CRITICAL: reject an un-restorable snapshot before inspecting or binding
    // an existing graph; every route needs a safe rollback boundary.
    if (beforeLoad === undefined)
      throw new AppModeError(
        "incompatible_seam",
        "the current canvas could not be snapshotted safely",
      );
    if (options.useExisting === true) {
      let inspection;
      try {
        inspection = inspectH3GraphAdmission(serialized, H3_SHELL_MANIFEST);
      } catch {
        throw new AppModeError(
          "incompatible_graph",
          "the current canvas is not a valid serialized H3 graph",
        );
      }
      // CRITICAL: existing-canvas admission recognizes the minimum native H3
      // core and one ProductShell correlation seam. Complete pipeline validity
      // belongs to the explicit host compilation below, not this census.
      if (
        inspection.status !== "ready" ||
        inspection.existingGraphCompatible !== true
      )
        throw new AppModeError(
          "incompatible_graph",
          "the current canvas has no recognized H3 core and ProductShell correlation seam",
          inspection.status === "missing" &&
            inspection.reason === "missing_native_h3_core"
            ? anchorMissingReason(inputs.task_mode)
            : undefined,
        );
    }
    // CRITICAL: never let a broad node-type check silently replace a user-edited graph.
    // Replacement is only legal after the UI has surfaced and the user has chosen it.
    if (existingNodeCount > 0 && !adopting && options.replaceExisting !== true)
      throw new AppModeError(
        "dirty_graph",
        "the current canvas contains an existing or unsaved graph; choose explicit replace or keep the current canvas",
      );
    // CRITICAL: every route may let host compilation mutate the graph;
    // require a verified snapshot/restore seam before any queue attempt.
    if (probeGraphWriter(app).status !== "ready")
      throw new AppModeError(
        "incompatible_seam",
        "the public graph restore seam is unavailable",
      );
    //  D1/D2: check the mode before profile admission, then admit before
    // any compile, fetch or write. Otherwise malformed input looks unsupported
    // and an unsupported host can reach expensive work or queue submission.
    if (!APP_MODE_TASK_MODES.includes(inputs.task_mode))
      throw new AppModeError(
        "invalid_request",
        "the requested App Mode route is unavailable",
      );
    if (connecting) validateConnectInputs(inputs);
    else if (options.useExisting === true) validateExistingInputs(inputs);
    else if (canvasOnly) validateCanvasPreparationInputs(inputs);
    else validatePreparedMaterializationInputs(inputs, options);
    validatePreparedCanonicalStart(inputs, options);
    if (connecting && prepareManaged !== undefined)
      throw new AppModeError(
        "invalid_request",
        "the connected-canvas route is not Production-managed",
      );
    if (
      !canvasOnly &&
      options.projectManagedExecution !== undefined &&
      prepareManaged === undefined
    )
      throw new AppModeError(
        "invalid_request",
        "a managed execution projection requires one managed transaction owner",
      );
    let admitted = ADMITTED;
    // IMPORTANT: Connect and useExisting both adopt user-owned generation
    // state. Official asset/default admission applies only to a graph this
    // repository will materialize; consulting it here would restrict user
    // model filenames and settings before ComfyUI can validate their graph.
    if (!connecting && options.useExisting !== true) {
      throwIfCancelled(signal);
      admitted = await admission(inputs.task_mode, { signal });
      throwIfCancelled(signal);
      if (admissionBlocksRoute(admitted, adopting))
        throw new AppModeError(
          "incompatible_seam",
          ADMISSION_MESSAGES[
            (admitted as Extract<AppModeAdmission, { status: "refused" }>)
              .reason
          ],
          generationAdmissionRefusalReason(admitted),
        );
    }
    const pendingConfigure = captureGraphWriteAuthority(
      app,
      beginOwnedConfigure,
    );
    const priorOwnedReference =
      pendingConfigure.workflow === null
        ? undefined
        : ownedByWorkflow.get(pendingConfigure.workflow);
    let ownedReference = priorOwnedReference;
    let expectedOwnedGraph: OwnedGraphObservation | undefined;
    let candidateWorkflow: unknown;
    let existingSubject: ExistingCompiledAdmission | undefined;
    let ownConfigure: OwnedGraphWriteAuthority | undefined;
    let canvasWritten = false;
    const restoreOwnedGraph = async () => {
      if (!canvasWritten || ownConfigure === undefined) return;
      const restoreAuthority = ownConfigure;
      // IMPORTANT: consume the rollback exactly once before awaiting the host.
      // Nested failure classifiers must not apply the original graph twice.
      canvasWritten = false;
      await restoreGraph(
        app,
        beforeLoad,
        restoreAuthority,
        priorOwnedReference,
      );
    };
    throwIfCancelled(signal);
    // Qualify chosen media before replacement: resolveSpliceMedia reads visible
    // widgets, while this pass proves the compiled node has the same identity
    // and a safe envelope.
    // IMPORTANT: preparation with no selection reads no current media. Key this
    // on canvasOnly, never materialize: managed starts on that route still queue.
    if (
      !adopting &&
      options.preparedSequenceMedia === undefined &&
      inputs.task_mode !== "t2va" &&
      (!canvasOnly || hasChosenCanvasMedia(inputs))
    ) {
      let sourceCompiled: AppModeCompiledPrompt;
      try {
        throwIfCancelled(signal);
        const compileSource = probeGraphToPrompt(app);
        if (compileSource.status !== "ready")
          throw new Error(compileSource.reason);
        sourceCompiled = await Promise.resolve(compileSource.value());
        throwIfCancelled(signal);
        if (!isSafeCompiledPromptEnvelope(sourceCompiled))
          throw new Error("source graph changed during qualification");
      } catch {
        await restoreOwnedGraph();
        throw new AppModeError(
          "incompatible_graph",
          "the selected host-owned image source could not be qualified",
        );
      }
      const resolved = resolveOpaqueSources(
        serialized,
        sourceCompiled,
        inputs,
        canvasOnly,
      );
      if (resolved === undefined)
        throw new AppModeError(
          "incompatible_graph",
          "a selected host-owned media source is not a visible supported loader output",
        );
    }
    let expectedGraphFingerprint = beforeFingerprint;
    let materializedMedia: SpliceMediaIds | undefined;
    let fastGenerationOutcome: FastGenerationOutcome | undefined;
    if (options.useExisting === true) {
      const resolved = await resolveExistingRoute(
        serialized,
        inputs,
        signal,
        priorOwnedReference,
        hostFiles.assets(options.modelFiles),
      );
      existingSubject = resolved.existingSubject;
      ownedReference = resolved.ownedReference;
      candidateWorkflow = resolved.candidateWorkflow;
      expectedGraphFingerprint = resolved.expectedGraphFingerprint;
      expectedOwnedGraph = resolved.expectedOwnedGraph;
      serialized = candidateWorkflow;
    }
    if (!adopting) {
      const resolved = await resolveMaterializeRoute(serialized, inputs, {
        signal,
        artifactScope: options.artifactScope,
        ...hostFiles.assets(options.modelFiles),
        admitted,
        preparedCanonicalPrompt: options.preparedCanonicalPrompt,
        canvasOnly,
        preparedSequenceMedia: options.preparedSequenceMedia,
        preparedContinuation: options.preparedContinuation,
        segmentSeedIndex: options.segmentSeedIndex,
        canvasParameters: options.canvasParameters,
        fastGeneration: options.fastGeneration,
      });
      fastGenerationOutcome = resolved.fastGeneration;
      ownedReference = resolved.ownedReference;
      materializedMedia = resolved.materializedMedia;
      candidateWorkflow = resolved.candidateWorkflow;
      expectedGraphFingerprint = resolved.expectedGraphFingerprint;
      expectedOwnedGraph = resolved.expectedOwnedGraph;
    }
    if (connecting) {
      const resolved = await resolveConnectRoute(
        serialized,
        inputs,
        signal,
        options.connectExisting?.anchorNodeId,
        hostFiles.assets(options.modelFiles),
      );
      ownedReference = resolved.ownedReference;
      candidateWorkflow = resolved.candidateWorkflow;
      expectedGraphFingerprint = resolved.expectedGraphFingerprint;
      expectedOwnedGraph = resolved.expectedOwnedGraph;
    }
    if (
      candidateWorkflow === undefined ||
      ownedReference === undefined ||
      expectedOwnedGraph === undefined
    ) {
      throw new AppModeError(
        "incompatible_seam",
        "the repository-owned graph identity is unavailable",
      );
    }
    await cropSources.validate(inputs);
    throwIfCancelled(signal);
    // CRITICAL (, B-M1605-EXIST-01): constructing or configuring an
    // LGraph from a candidate that carries subgraph definitions or the
    // visible workflow's root id publishes candidate widgets through the
    // host's shared graph and widget value stores. Route on those two
    // properties, write on the captured workflow, and root-compile that
    // write. Restoring an adopting/detached exception here
    // reintroduces stale Request intent/duration and can overwrite live edits.
    let hostLoad: OwnedGraphWriteAuthority | undefined;
    const readCandidateGraph = () =>
      hostLoad === undefined ? candidateWorkflow : readVisibleGraph(app);
    const assertSequenceGraph =
      options.preparedSequenceMedia === undefined
        ? undefined
        : createPreparedSequenceGraphGuard(
            candidateWorkflow,
            Number(ownedReference.anchorNodeId),
            materializedMedia!,
            inputs,
            options.preparedSequenceMedia,
            options.preparedContinuation?.join_policy === "continuation_v1",
          );
    if (candidateRequiresHostLoadBeforeCompile(candidateWorkflow)) {
      try {
        throwIfCancelled(signal);
        assertPendingGraphWriteAuthority(app, pendingConfigure);
        const currentBeforeWrite = readVisibleGraph(app);
        const canvasChanged =
          options.useExisting === true
            ? observeOwnedGraph(currentBeforeWrite, ownedReference)
                .fingerprint !==
              observeOwnedGraph(beforeLoad, ownedReference).fingerprint
            : graphFingerprint(currentBeforeWrite) !== beforeFingerprint;
        if (canvasChanged)
          throw new AppModeError(
            "stale_graph",
            "the canvas changed before the validated graph write",
          );
        ownConfigure = ownedAuthorityBeforeWrite(pendingConfigure);
        canvasWritten = ownConfigure !== undefined;
        hostLoad = await writeValidatedGraph(
          app,
          candidateWorkflow,
          pendingConfigure,
        );
        ownConfigure = hostLoad;
        canvasWritten = true;
        options.onHostLoadBeforeCompile?.();
        const written = readQueueMetadataCompatibleGraph(
          readVisibleGraph(app),
        ).graph;
        assertSequenceGraph?.(written, "root-write");
        if (
          observeOwnedGraph(written, ownedReference).fingerprint !==
          expectedOwnedGraph.fingerprint
        )
          throw new AppModeError(
            "stale_graph",
            "the host changed the repository-owned candidate during its one canvas write",
          );
        throwIfCancelled(signal);
      } catch (error) {
        if (ownConfigure === undefined) {
          ownConfigure = ownedAuthorityAfterPartialBootstrap(
            app,
            pendingConfigure,
          );
          canvasWritten = ownConfigure !== undefined;
        }
        await restoreOwnedGraph();
        if (signal?.aborted)
          throw new AppModeError(
            "cancelled",
            "App Mode was cancelled before candidate compilation completed",
          );
        if (error instanceof AppModeError) throw error;
        throw new AppModeError(
          "compile_failed",
          "the host rejected the validated graph transaction",
          undefined,
          "root_write",
        );
      }
    }
    let compiled: AppModeCompiledPrompt;
    try {
      throwIfCancelled(signal);
      compiled =
        hostLoad !== undefined
          ? await compileLoadedCandidate(app)
          : await compileDetachedCandidate(
              app,
              createDetachedGraph,
              candidateWorkflow,
            );
      throwIfCancelled(signal);
      assertSequenceGraph?.(readCandidateGraph(), "post-compile");
    } catch (error) {
      await restoreOwnedGraph();
      if (signal?.aborted)
        throw new AppModeError(
          "cancelled",
          "App Mode was cancelled before candidate compilation completed",
        );
      if (error instanceof AppModeError) throw error;
      throw new AppModeError(
        "compile_failed",
        "the host could not compile the H3 graph candidate",
        undefined,
        "post_compile_check",
      );
    }
    const compiledRoute: CompiledPromptRoute = connecting
      ? "connect"
      : options.useExisting === true
        ? "existing"
        : options.preparedCanonicalPrompt === undefined
          ? "materialize"
          : "prepared"; // IMPORTANT: first false wins; rechecking after rollback changes host reads.
    const compileAdmission = !isSafeCompiledPromptEnvelope(compiled)
      ? "envelope"
      : !isCompatibleExistingPrompt(
            compiled,
            compiledRoute,
            existingSubject,
            options.preparedSequenceMedia,
          )
        ? "compatibility"
        : !compiledPromptMatchesRequestedRoute(
              compiled,
              inputs,
              compiledRoute,
              materializedMedia,
              existingSubject,
              options.preparedCanonicalPrompt,
              canvasOnly,
              options.preparedSequenceMedia,
              options.preparedContinuation?.join_policy === "continuation_v1",
            )
          ? "requested_route"
          : !continuationPromptAdmitted(
                compiled,
                compiledRoute,
                inputs.task_mode,
                options.preparedContinuation,
                options.preparedSequenceMedia?.sequenceTaskMode ?? "t2va",
              )
            ? "continuation"
            : undefined;
    if (compileAdmission !== undefined) {
      await restoreOwnedGraph();
      const failure = compiledPromptAdmissionFailure(compiled, adopting);
      throw new AppModeError(
        failure.code,
        failure.message,
        undefined,
        failure.code === "compile_failed" ? "compiled_admission" : undefined,
        compileAdmission,
      );
    }
    if (
      options.useExisting === true &&
      !compiledPromptMatchesVisibleGraph(
        candidateWorkflow,
        compiled,
        existingSubject,
      )
    ) {
      await restoreOwnedGraph();
      throw new AppModeError(
        "incompatible_graph",
        "the compiled prompt is not bound to the visible H3 graph",
      );
    }
    compiled = normalizeAppModeCompiledPrompt(compiled);
    let completeManagedCompiled: AppModeCompiledPrompt | undefined;
    if (prepareManaged !== undefined) {
      // CRITICAL: the one managed model submission is also the ProductShell
      // bootstrap. Keep only its workflow metadata content-free, fresh and
      // mutable so co-installed queue wrappers cannot see the native canvas
      // or contaminate a retained preparation.
      completeManagedCompiled = {
        ...compiled,
        workflow: contentFreeBootstrapWorkflow(),
      };
      compiled = projectManagedExecutionPrompt(
        completeManagedCompiled,
        options.projectManagedExecution,
      );
    }
    let compiledPromptFingerprint: string;
    try {
      compiledPromptFingerprint = fingerprint(compiled);
      if (completeManagedCompiled !== undefined)
        recordManagedExecutionIdentity(
          "final_projection",
          compiledPromptFingerprint,
        );
    } catch {
      await restoreOwnedGraph();
      throw new AppModeError(
        "compile_failed",
        "host compilation returned no stable prompt identity",
        undefined,
        "compiled_fingerprint",
      );
    }
    // CRITICAL: compiled loader names are host-owned. Keep graph/prompt binding
    // checks above, but leave model-name validity to ComfyUI's queue response.
    const expectedIdentity = options.expectedIdentity;
    if (
      expectedIdentity !== undefined &&
      expectedIdentity.compiledPromptFingerprint !== compiledPromptFingerprint
    ) {
      await restoreOwnedGraph();
      throw new AppModeError("compile_failed", "identity mismatch");
    }
    let managedAuthority: ManagedAppModeQueueAuthority | undefined;
    if (prepareManaged !== undefined) {
      try {
        throwIfCancelled(signal);
        const managedRoute = options.useExisting
          ? "existing"
          : options.replaceExisting
            ? "replace"
            : "new";
        assertSequenceGraph?.(readCandidateGraph(), "source-observe");
        const { sourceIdentity, sequenceSources } =
          await observeManagedAppModeSources(
            inputs,
            options,
            managedRoute,
            serialized,
            completeManagedCompiled ?? compiled,
            materializedMedia,
            Number(ownedReference.anchorNodeId),
            readCandidateGraph,
          );
        assertSequenceGraph?.(readCandidateGraph(), "source-observe");
        const preparation = buildManagedAppModePreparation(
          completeManagedCompiled ?? compiled,
          inputs,
          managedRoute,
          expectedGraphFingerprint,
          expectedOwnedGraph,
          sourceIdentity,
          existingSubject,
          options.projectManagedExecution,
          sequenceSources,
          options.preparedContinuation,
        );
        recordManagedExecutionIdentity(
          "preflight_projection",
          preparation.observation.compiled_prompt_fingerprint,
        );
        managedAuthority = await prepareManaged(preparation);
        throwIfCancelled(signal);
        assertSequenceGraph?.(readCandidateGraph(), "managed-bind");
      } catch (error) {
        try {
          await managedAuthority?.onQueueFailed("not_invoked");
        } catch {
          // Preserve the preparation failure as the authoritative error.
        }
        await restoreOwnedGraph();
        if (signal?.aborted)
          throw new AppModeError(
            "cancelled",
            "App Mode was cancelled before managed preparation completed",
          );
        if (error instanceof AppModeError) throw error;
        // IMPORTANT: a committed media pause already owns the parent revision. Preserve
        // its bounded reason across AppMode, or the UI loses the corrective action.
        const mediaCode =
          error instanceof ManagedSerialSequenceRunnerError
            ? error.code
            : error instanceof SequenceMediaBindingError
              ? error.category
              : null;
        if (
          mediaCode === "sequence_media_changed" ||
          mediaCode === "sequence_media_unavailable"
        )
          throw sequenceMediaAppModeError(mediaCode, error);
        AppModeError.throwIfFilmStorageFull(error);
        throw new AppModeError(
          "queue_failed",
          "the managed Context preparation could not be completed",
        );
      }
      if (
        managedAuthority.expectedIdentity.compiledPromptFingerprint !==
        compiledPromptFingerprint
      ) {
        await managedAuthority.onQueueFailed("not_invoked");
        await restoreOwnedGraph();
        throw new AppModeError(
          "compile_failed",
          "the prepared sequence authority did not match the compiled prompt",
        );
      }
    }
    let committedAuthority: OwnedGraphWriteAuthority;
    try {
      throwIfCancelled(signal);
      if (hostLoad !== undefined) {
        // the candidate is already on the canvas; the same workflow
        // object must still own it.
        assertGraphWriteAuthority(app, hostLoad);
        committedAuthority = hostLoad;
      } else {
        // CRITICAL: detached compilation is asynchronous. Do not let its final
        // write overwrite a user/host canvas edit made after this run captured
        // replacement consent and workflow authority.
        assertPendingGraphWriteAuthority(app, pendingConfigure);
        const currentBeforeWrite = readVisibleGraph(app);
        const canvasChanged =
          options.useExisting === true
            ? observeOwnedGraph(currentBeforeWrite, ownedReference)
                .fingerprint !==
              observeOwnedGraph(beforeLoad, ownedReference).fingerprint
            : graphFingerprint(currentBeforeWrite) !== beforeFingerprint;
        if (canvasChanged)
          throw new AppModeError(
            "stale_graph",
            "the canvas changed before the validated graph write",
          );
        committedAuthority = await writeValidatedGraph(
          app,
          candidateWorkflow,
          pendingConfigure,
        );
        ownConfigure = committedAuthority;
        canvasWritten = true;
      }
      const written = readQueueMetadataCompatibleGraph(
        readVisibleGraph(app),
      ).graph;
      assertSequenceGraph?.(written, "root-write");
      const writtenOwned = observeOwnedGraph(written, ownedReference);
      if (writtenOwned.fingerprint !== expectedOwnedGraph.fingerprint)
        throw new AppModeError(
          "stale_graph",
          "the host changed the repository-owned candidate during its one canvas write",
        );
      // D12: the candidate compile identity is the execution gate. The host's
      // whole-graph serialization remains surroundings evidence only.
      expectedGraphFingerprint = graphFingerprint(candidateWorkflow);
      managedAuthority?.bindCanvasIdentity?.(
        Object.freeze({
          workflowAuthority: committedAuthority.workflow,
          ownedReference,
        }),
      );
      throwIfCancelled(signal);
    } catch (error) {
      try {
        await managedAuthority?.onQueueFailed("not_invoked");
      } catch {
        // Preserve the canvas transaction failure as the authoritative error.
      }
      await restoreOwnedGraph();
      if (signal?.aborted)
        throw new AppModeError(
          "cancelled",
          "App Mode was cancelled before queue submission",
        );
      if (error instanceof AppModeError) throw error;
      throw new AppModeError(
        "compile_failed",
        "the host rejected the validated graph transaction",
      );
    }
    // CRITICAL: preparing a canvas must finish before acquiring any host queue
    // ownership. Never install a bootstrap waiter or invent a prompt ID here.
    if (canvasOnly) {
      ownedByWorkflow.set(committedAuthority.workflow, ownedReference);
      preparedCanvases.add(committedAuthority.workflow);
      return {
        preparedOnly: true,
        transactionId: options.transactionId,
        graphFingerprint: expectedGraphFingerprint,
        compiledPromptFingerprint,
        ownedProjectionFingerprint: expectedOwnedGraph.fingerprint,
        ownedNodeIds: expectedOwnedGraph.nodeIds,
        ownedLinkIds: expectedOwnedGraph.linkIds,
        route: options.replaceExisting === true ? "replace" : "new",
        ...(fastGenerationOutcome === undefined
          ? {}
          : { fastGeneration: fastGenerationOutcome }),
      };
    }
    let queueState: "not_invoked" | "invoked" | "accepted" = "not_invoked";
    let knownFailure:
      | Extract<ManagedAppModeQueueFailureDisposition, "rejected" | "ambiguous">
      | undefined;
    try {
      throwIfCancelled(signal);
      assertSequenceGraph?.(readVisibleGraph(app), "pre-queue");
      const beforeQueueCompiled = fingerprint(compiled);
      if (beforeQueueCompiled !== compiledPromptFingerprint) {
        throw new AppModeError(
          "stale_graph",
          "the compiled prompt changed before queue submission",
        );
      }
      const beforeQueueOwned = observeOwnedGraph(
        readVisibleGraph(app),
        ownedReference,
      );
      if (beforeQueueOwned.fingerprint !== expectedOwnedGraph.fingerprint)
        throw new AppModeError(
          "stale_graph",
          "the repository-owned graph changed before queue submission",
        );
      // CRITICAL: an equal owned projection cannot transfer queue authority to another tab.
      assertGraphWriteAuthority(app, committedAuthority);
      const queueProbe = probeQueueCallable(api);
      if (queueProbe.status !== "ready")
        throw new AppModeError(
          "incompatible_seam",
          queueProbe.reason === "queue_callable_unreadable"
            ? "the host queue callable could not be read safely"
            : "the host queue callable is unavailable",
        );
      const queueObservation = observeQueueSeam(
        queueProbe.callable,
        controllerQueueCallable,
      );
      const queueEnvelope = cloneQueueEnvelope(compiled);
      if (
        queueEnvelope === undefined ||
        fingerprint(queueEnvelope) !== compiledPromptFingerprint
      )
        throw new AppModeError(
          "incompatible_seam",
          "the validated prompt could not be isolated for the host queue",
        );
      recordManagedExecutionIdentity(
        "queue_envelope",
        fingerprint(queueEnvelope),
      );
      // CRITICAL (F15): last write before the queue, on the private clone, after every fingerprint.
      writeContinuationHandles(queueEnvelope, options.preparedContinuation);
      try {
        options.onQueueSeamObserved?.(queueObservation);
      } catch {
        // Diagnostics are best-effort and cannot change queue authority.
      }
      // IMPORTANT: once the seam has been invoked, ComfyUI may already own host
      // work. A later local abort cannot truthfully cancel that submission or
      // restore the canvas as though it never happened; `onInvoked` records the
      // boundary before the call and the classification below honours it.
      const invocation = await invokeQueue(
        api,
        queueProbe.callable,
        queueEnvelope,
        {
          onInvoked: () => {
            queueState = "invoked";
          },
          onSubmitted: () => {
            ownedByWorkflow.set(committedAuthority.workflow, ownedReference);
            managedAuthority?.onQueueSubmitted();
            options.onQueueSubmitted?.();
          },
        },
      );
      if (invocation.status === "rejected") {
        knownFailure = "rejected";
        throw new AppModeError(
          "queue_failed",
          "ComfyUI rejected the graph before queue acceptance",
          {
            kind: "queue_rejected",
            classTypes: invocation.rejection.classTypes,
            errorTypes: invocation.rejection.errorTypes,
          },
        );
      }
      if (invocation.status === "failed") throw invocation.error;
      if (invocation.status === "invalid_response") {
        knownFailure = "ambiguous";
        throw new AppModeError(
          "queue_failed",
          "ComfyUI returned an invalid queue acknowledgement",
          { kind: "queue_response_invalid" },
        );
      }
      const queued = invocation.receipt;
      queueState = "accepted";
      preparedCanvases.delete(committedAuthority.workflow);
      const result: AppModeStartResult = {
        queueResult: queued,
        transactionId: options.transactionId,
        graphFingerprint: expectedGraphFingerprint,
        compiledPromptFingerprint,
        ownedProjectionFingerprint: expectedOwnedGraph.fingerprint,
        ownedNodeIds: expectedOwnedGraph.nodeIds,
        ownedLinkIds: expectedOwnedGraph.linkIds,
        queuePromptId: queued.prompt_id,
        route: connecting
          ? "connect"
          : options.useExisting === true
            ? "existing"
            : options.replaceExisting === true
              ? "replace"
              : "new",
        ...(fastGenerationOutcome === undefined
          ? {}
          : { fastGeneration: fastGenerationOutcome }),
      };
      await managedAuthority?.onQueueAccepted(result);
      return result;
    } catch (error) {
      // IMPORTANT: only execution terminals remain authoritative here.
      // Preserving any other typed callback error would hide ambiguous ownership.
      if (
        queueState === "accepted" &&
        error instanceof AppModeError &&
        (error.code === "execution_failed" ||
          error.code === "execution_interrupted")
      )
        throw error;
      const failureDisposition: ManagedAppModeQueueFailureDisposition =
        knownFailure ??
        (queueState === "not_invoked" ? "not_invoked" : "ambiguous");
      try {
        await managedAuthority?.onQueueFailed(failureDisposition);
      } catch {
        // The original queue boundary remains the authoritative failure.
      }
      if (signal?.aborted && queueState === "not_invoked") {
        await restoreOwnedGraph();
        throw new AppModeError(
          "cancelled",
          "App Mode was cancelled before queue submission",
        );
      }
      // CRITICAL: after ComfyUI returns a prompt id, the managed authority may
      // already have classified its terminal. Rewrapping that typed failure as
      // ownership ambiguity hides a real execution_failed/interrupted result.
      if (failureDisposition === "rejected") {
        // CRITICAL: a native model-name rejection leaves a newly generated
        // template on the canvas for user remediation. Restoring the prior
        // canvas would erase the loader the user must correct and retry.
        const modelNameRejected =
          !adopting &&
          error instanceof AppModeError &&
          error.reason?.kind === "queue_rejected" &&
          error.reason.errorTypes.includes("value_not_in_list") &&
          error.reason.classTypes.some((type) =>
            [
              "UNETLoader",
              "CLIPLoader",
              "VAELoader",
              "LoraLoaderModelOnly",
            ].includes(type),
          );
        if (!modelNameRejected) await restoreOwnedGraph();
        if (error instanceof AppModeError) throw error;
        throw new AppModeError(
          "queue_failed",
          "ComfyUI rejected the graph before queue acceptance",
        );
      }
      if (
        queueState !== "not_invoked" &&
        error instanceof AppModeError &&
        error.reason?.kind === "queue_response_invalid"
      )
        throw error;
      if (queueState !== "not_invoked")
        throw new AppModeError(
          "ambiguous_host_ownership",
          "ComfyUI may own the submitted generation; automatic retry is disabled",
        );
      if (readActiveWorkflow(app) !== ownConfigure?.workflow) {
        // A user/host workflow switch is authoritative; never restore into the foreign object.
        if (error instanceof AppModeError && error.code === "stale_graph")
          throw error;
        throw new AppModeError(
          "stale_graph",
          "the active host workflow changed before queue submission",
        );
      }
      await restoreOwnedGraph();
      if (error instanceof AppModeError) {
        if (error.code === "rollback_failed") throw error;
        if (error.code === "stale_graph") throw error;
        if (
          error.code === "sequence_media_changed" ||
          error.code === "sequence_media_unavailable"
        )
          throw error;
      }
      throw new AppModeError(
        "queue_failed",
        "the normal ComfyUI queue rejected the graph",
      );
    }
  }
}
