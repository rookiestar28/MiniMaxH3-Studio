import { ReferenceSourcePicker } from "./ReferenceSourcePicker";
import { ImageCropDialog, type ImageCropBinding } from "./ImageCropDialog";
import { ImageCropAction, type ImageCropRowActions } from "./ImageCropAction";
import type { ImageCrops } from "../host/imageCropContract";
import {
  frameSourceGuidance,
  requiredFrameSourceBlocker,
  PreparedSourceGuidance,
} from "./CanvasSourceGuidance";
import { referenceCapacity } from "../host/referenceSelection";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createHostThemeController } from "../host/hostTheme";

import type {
  AppModeAdmission,
  AppModeCapability,
  AppModeImageSource,
  AppModeInputs,
  AppModeMediaSource,
  AppModeStartOptions,
  AppModeTaskMode,
  ReferenceVideoSoundtrack,
} from "../host/appMode";
import {
  admissionBlocksRoute,
  APP_MODE_MODE_CAPABILITIES,
} from "../host/appMode";
import {
  APP_MODE_MAX_DURATION_SECONDS,
  APP_MODE_MIN_DURATION_SECONDS,
  isCanonicalDurationResolution,
  type DurationResolution,
} from "../host/durationResolutionClient";
import type { CanvasAdmission } from "../host/templateMaterialization";
import type { Locale } from "../i18n/catalog";
import {
  SUPPORTED_LOCALES,
  appModeRefusalCopy,
  pageCopy,
  sidebarCatalog,
  sidebarCopy,
} from "../i18n/catalog";
import type { PageId, PageRegistrySnapshot } from "../navigation/pageRegistry";
import type {
  TransactionIntent,
  TransactionTransparencyProjection,
} from "../contracts/transactionTransparencyCodec";
import {
  SIDEBAR_EDITOR_UI_CONTRACT_V3,
  type ProductionFunctionId,
} from "../contracts/sidebarEditorUiContract";
import { UNSCOPED, type SidebarRetention } from "../state/sidebarRetention";
import type { MediaToolsBinding } from "../state/mediaRuntimeState";
import type { WorkspaceStateBinding } from "../lifecycle/workspaceStateSession";
import type { RetainedAssetsBinding } from "../lifecycle/retainedAssetsSession";
import type { PerceptionHostBinding } from "../state/perceptionHostState";
import type { SidebarWorkspaceState } from "../state/sidebarWorkspace";
import type { SemanticProposalReviewState } from "../state/semanticProposalReview";
import {
  hasExistingGraphAuthority,
  type ShellWorkingPhase,
  type ShellState,
} from "../state/shellState";
import type { ModelFilesBinding } from "./ModelFilesSection";
import {
  GENERATION_STEPS_MAX,
  GENERATION_STEPS_MIN,
  isGenerationSteps,
  NORMAL_STEPS_DEFAULT,
  type GenerationStepsChange,
  type GenerationStepsSnapshot,
  type GenerationStepsView,
} from "../host/generationSteps";
import { TASK_MODE_FAMILY } from "../host/templateGraphTopology";
import {
  fastGenerationNoticeToShow,
  fastGenerationStatusLine,
  type FastGenerationOutcome,
} from "../host/templateAcceleration";
import type { MaterializationAssetRole } from "../host/officialAssetResolution";
import type { GenerationTurboLoraStatus } from "../contracts/generationProfileCodec";
import { plainReason } from "./plainReasons";
import type { LanguageSettingSnapshot } from "../host/languageSettings";
import type {
  ProviderIntent,
  ProviderIntentPayload,
  ProviderIntentResult,
  ProviderSettingsProjection,
} from "../contracts/providerSettingsCodec";
import type {
  AssistedContextShortfall,
  AssistedFailureId,
  AssistedPromptProposalProjection,
} from "../contracts/assistedPromptProposalCodec";
import type { ProductionProposalRow } from "../host/productionProposalDispatcher";
import type { ProductionMediaPreviewState } from "../host/productionMediaPreview";
import type { ProductionFilmDownloadState } from "../host/productionFilmDownload";
import type {
  NleFunctionRequest,
  NleImportState,
  NleSurfaceState,
} from "../state/nleWorkspaceState";
import { NleLauncher } from "./nle/NleLauncher";
import type { NleWorkspaceBinding } from "./nle/nleWorkspaceBinding";
import type { AuthoringPreviewOpener } from "../host/authoringFrameCoordinator";
import type { BuildProvenanceProjection } from "../host/buildProvenanceClient";
import {
  H3_CONTEXT_BUILD_METADATA,
  H3_CONTEXT_VERSION,
} from "../buildMetadata";
import {
  SidebarStages,
  StageName,
  type SidebarStagesDraft,
  type WorkspaceActionRequest,
} from "./SidebarStages";
import type {
  AuthoringIntent,
  AuthoringViewState,
} from "../state/authoringViewState";
import { NleProjectSummary } from "./nle/NleProjectSummary";
import type { ProjectFileBinding } from "../lifecycle/projectFileSession";
import {
  ProductionWorkbench,
  type ProductionGenerationControl,
  type ProductionIntent,
  type ProductionViewState,
} from "./ProductionWorkbench";
import { SettingsPage } from "./SettingsPage";
import type { LocalePreference } from "../i18n/localeStore";
import { Notice } from "./TextSurfaces";
import { TransactionTransparencyPanel } from "./TransactionTransparencyPanel";
import {
  SemanticProposalReview,
  type SemanticProposalReviewRequest,
} from "./SemanticProposalReview";
import { useRetainedSlot } from "./useRetainedSlot";

function workingPhaseMessage(
  text: ReturnType<typeof sidebarCopy>,
  phase: ShellWorkingPhase,
): string {
  if (phase === "preparing_context") return text.workingPreparingContext;
  if (phase === "generating") return text.workingGenerating;
  if (phase === "verifying_output") return text.workingVerifyingOutput;
  return text.working;
}

const stageIds = ["intent", "media", "understand", "audit", "execute"] as const;
type StageId = (typeof stageIds)[number];

export type AppModeDraft = {
  userIntent: string;
  // App Mode authors only the product's integer-second control. Exact
  // milliseconds and frame count arrive together from the backend resolver.
  requestedSeconds: number;
  taskMode: AppModeTaskMode;
  firstFrameSource: string;
  lastFrameSource: string;
  referenceImages: string[];
  referenceVideos: string[];
  referenceAudios: string[];
  /**
   * whether a selected reference video submits its own soundtrack.
   *
   * `included` is the default because it is the graph every accepted ref2va
   * route already produced. The control that changes it appears only once a
   * reference video is selected, because the state is a claim about that video.
   */
  referenceVideoSoundtrack: ReferenceVideoSoundtrack;
  imageCrops?: ImageCrops;
  activeStage: StageId;
};

/**
 *  AC-18. The intent field is seeded rather than left empty, and the seed
 * used to be a hardcoded English sentence that rendered as editable content in
 * every locale. The seeds now come from the catalog, and an intent still equal
 * to one of them is untouched by the user, so it follows the active locale.
 * Anything the user has typed is content and is never rewritten.
 */
const APP_MODE_INTENT_SEEDS: ReadonlySet<string> = new Set(
  SUPPORTED_LOCALES.map((locale) => sidebarCatalog[locale].intentSeed),
);

export function isSeededUserIntent(userIntent: string): boolean {
  return APP_MODE_INTENT_SEEDS.has(userIntent);
}

export function seededUserIntent(userIntent: string, locale: unknown): string {
  return APP_MODE_INTENT_SEEDS.has(userIntent)
    ? sidebarCopy(locale).intentSeed
    : userIntent;
}

export const initialAppModeDraft: AppModeDraft = {
  userIntent: sidebarCatalog.en.intentSeed,
  requestedSeconds: 5,
  taskMode: "t2va",
  firstFrameSource: "",
  lastFrameSource: "",
  referenceImages: [],
  referenceVideos: [],
  referenceAudios: [],
  referenceVideoSoundtrack: "included",
  activeStage: "intent",
};

export type AppModeDurationResolutionState =
  | Readonly<{ status: "resolving"; requestedSeconds: number }>
  | Readonly<{ status: "resolved"; resolution: DurationResolution }>
  | Readonly<{ status: "refused"; requestedSeconds: number }>;

/**
 * what the status line needs. The shell supplies the stored setting, the host's Lightning
 * LoRA status for the selected mode (`undefined` while no profile has been read) and what the last
 * run got. This component only states it: the line and its notice never disable Start or Execute.
 */
export type AppModeFastGenerationView = Readonly<{
  enabled: boolean;
  steps: number;
  turboLora?: GenerationTurboLoraStatus;
  run?: FastGenerationOutcome;
}> &
  // The step counts and their write; absent, the shell offers no step settings.
  Partial<GenerationStepsView>;

type AppModeView = {
  imageCrop?: ImageCropBinding;
  capability: AppModeCapability;
  fastGeneration?: AppModeFastGenerationView;
  imageSources?: AppModeImageSource[];
  mediaSources?: AppModeMediaSource[];
  busy?: boolean;
  error?: string;
  existingGraph?: boolean;
  // the shell owns transport/race settlement and supplies only a pairing
  // resolved by Python `core.length`; this component never derives the lattice.
  durationResolution?: AppModeDurationResolutionState;
  onResolveDuration?: (requestedSeconds: number) => void;
  onRetryDuration?: () => void;
  //  D1/D2: whether the backend says this host can generate the selected
  // task mode. The shell renders it and blocks on it; it never derives it, and
  // `undefined` means the answer has not arrived rather than that it is yes --
  // App Mode's own gate refuses the queue either way.
  admission?: AppModeAdmission;
  // Chosen model files the host no longer lists. A run with one is refused, so it is said before.
  unlistedModelFiles?: readonly MaterializationAssetRole[];
  //  D13: which native H3 anchors the visible canvas offers. Reported by
  // the controller's census; the surface only decides whether to offer the route
  // and, when there is more than one anchor, to require a designation.
  connect?: CanvasAdmission;
  productionDestination?: Readonly<{
    kind: "project" | "new" | "unavailable";
    ordinal: number;
    segmentCount: number;
    /** The destination is the workspace shown on this page. */
    shown?: boolean;
  }>;
  onNewProject?: () => void;
  onStart: (
    inputs: AppModeInputs,
    options?: AppModeStartOptions,
  ) => void | Promise<void>;
  onCancel?: () => void;
};

/**
 * State the refusal in the user's language, by model *role*.
 *
 * The projection never carries a filename and this never asks for one. The user
 * sees role-only advice. Model-name differences do not block submission;
 * ComfyUI reports actual model errors at queue time.
 */
function generationBlockerMessage(
  copy: ReturnType<typeof sidebarCopy>["generation"],
  admission: Extract<AppModeAdmission, { status: "refused" }>,
): string {
  if (
    admission.reason === "missing_asset" ||
    admission.reason === "asset_relocated"
  ) {
    const roles = admission.unsatisfiedSlots
      .map((slot) => copy.slots[slot])
      .join(copy.roleSeparator);
    const template =
      admission.reason === "asset_relocated"
        ? copy.assetRelocated
        : copy.missingAsset;
    return template.replace("{roles}", roles);
  }
  if (admission.reason === "template_drift") return copy.templateDrift;
  if (admission.reason === "unsupported_task_mode")
    return copy.unsupportedTaskMode;
  if (admission.reason === "profile_unavailable")
    return copy.profileUnavailable;
  return copy.unsupportedHost;
}

/** The canvas's media source nodes, each named by its node in the reader's language. */
function namedMediaSources(
  appMode: AppModeView | undefined,
  text: ReturnType<typeof sidebarCopy>,
) {
  return (appMode?.mediaSources ?? []).map((source) => ({
    ...source,
    label: text.sourceNodes[source.kind].replace("{id}", source.node_id),
  }));
}

function AppModeEntry({
  locale,
  appMode,
  state,
  onChooseNative,
  onCancel,
  onCancelEdit,
  onRetry,
  draft,
  onDraftChange,
}: {
  locale: Locale;
  appMode?: AppModeView;
  state: ShellState;
  onChooseNative?: () => void;
  onCancel?: () => void;
  onCancelEdit?: () => void;
  onRetry?: () => void;
  draft?: AppModeDraft;
  onDraftChange?: (draft: AppModeDraft) => void;
}) {
  const text = sidebarCopy(locale);
  const [localDraft, setLocalDraft] =
    useState<AppModeDraft>(initialAppModeDraft);
  // The designation is a per-decision choice, not part of the authored request,
  // so it is not in the draft the shell persists: it means nothing once the
  // canvas changes.
  const [designatedAnchor, setDesignatedAnchor] = useState<string>("");
  const [croppingSource, setCroppingSource] = useState<string>();
  // The step count being typed (null shows the stored one), and the write a run has to wait for.
  const [stepDraft, setStepDraft] = useState<string | null>(null);
  const [stepSaveFailed, setStepSaveFailed] = useState(false);
  const stepWrite = useRef<Promise<boolean> | null>(null);
  const submitAwaitsStep = useRef(false);
  const currentDraft = draft ?? localDraft;
  const updateDraft = (patch: Partial<AppModeDraft>): void => {
    const next = { ...currentDraft, ...patch };
    const selected = new Set(
      next.taskMode === "ref2va"
        ? next.referenceImages
        : [
            ...(next.taskMode === "i2va" || next.taskMode === "fl2va"
              ? [next.firstFrameSource]
              : []),
            ...(next.taskMode === "l2va" || next.taskMode === "fl2va"
              ? [next.lastFrameSource]
              : []),
          ],
    );
    const crops = Object.fromEntries(
      Object.entries(next.imageCrops ?? {}).filter(
        ([id]) => selected.has(id) && next.taskMode === currentDraft.taskMode,
      ),
    );
    for (const id of Object.keys(currentDraft.imageCrops ?? {})) {
      if (!(id in crops)) appMode?.imageCrop?.actions.apply(id, undefined);
    }
    if (Object.keys(crops).length) next.imageCrops = crops;
    else delete next.imageCrops;
    if (onDraftChange !== undefined) onDraftChange(next);
    else setLocalDraft(next);
  };
  const {
    userIntent,
    requestedSeconds,
    taskMode,
    firstFrameSource,
    lastFrameSource,
    referenceImages,
    referenceVideos,
    referenceAudios,
    referenceVideoSoundtrack,
    activeStage,
  } = currentDraft;
  const authoredIntent = seededUserIntent(userIntent, locale);
  const setUserIntent = (value: string) => updateDraft({ userIntent: value });
  const setDurationSeconds = (value: number) =>
    updateDraft({ requestedSeconds: value });
  const setTaskMode = (value: AppModeTaskMode) => {
    appMode?.imageCrop?.actions.clear();
    updateDraft({ taskMode: value });
  };
  const setFirstFrameSource = (value: string) =>
    updateDraft({ firstFrameSource: value });
  const setLastFrameSource = (value: string) =>
    updateDraft({ lastFrameSource: value });
  const setReferenceImages = (value: string[]) =>
    updateDraft({ referenceImages: value });
  const setReferenceVideos = (value: string[]) =>
    updateDraft({ referenceVideos: value });
  const setReferenceAudios = (value: string[]) =>
    updateDraft({ referenceAudios: value });
  const setReferenceVideoSoundtrack = (value: ReferenceVideoSoundtrack) =>
    updateDraft({ referenceVideoSoundtrack: value });
  const setActiveStage = (value: StageId) =>
    updateDraft({ activeStage: value });
  const capability = appMode?.capability ?? {
    status: "unavailable" as const,
    reason: "missing_load_api_json" as const,
  };
  const hostUnavailable =
    state.status === "host_unavailable" ? state : undefined;
  // IMPORTANT: a dropped socket keeps the panel busy. Treating it as idle would re-enable the
  // primary action and let a second prompt reach a host that already owns the first one.
  const busy =
    state.status === "working" ||
    hostUnavailable !== undefined ||
    appMode?.busy === true;
  /** The working phase that is still cancellable, seen through a host interruption. */
  const cancellablePhase =
    state.status === "working"
      ? state.phase
      : hostUnavailable?.prior.status === "working"
        ? hostUnavailable.prior.phase
        : undefined;
  const existingGraph = hasExistingGraphAuthority(state);
  const needsDecision =
    existingGraph &&
    state.status === "interactive" &&
    state.reason !== "native_preference" &&
    state.reason !== "canvas_ready" &&
    state.reason !== "cancelled" &&
    state.reason !== "pending_capability";
  const nativeActionHasEffect = !(
    state.status === "interactive" && state.reason === "native_preference"
  );
  const useExistingAction = existingGraph && !needsDecision;
  useEffect(() => {
    if (useExistingAction && currentDraft.imageCrops !== undefined) {
      appMode?.imageCrop?.actions.clear();
      updateDraft({ imageCrops: undefined });
      setCroppingSource(undefined);
    }
  }, [useExistingAction, currentDraft.imageCrops]);
  const referenceVerdict = referenceCapacity({
    images: referenceImages.length,
    videos: referenceVideos.length,
    audios: referenceAudios.length,
    soundtrack: referenceVideoSoundtrack,
  });
  const sourceSelectionBlocker =
    !useExistingAction &&
    taskMode === "fl2va" &&
    firstFrameSource !== "" &&
    lastFrameSource !== "" &&
    firstFrameSource === lastFrameSource
      ? text.sourceBlockers.distinctFrames
      : taskMode === "ref2va" &&
          !referenceVerdict.allowed &&
          (useExistingAction ||
            referenceImages.length +
              referenceVideos.length +
              referenceAudios.length >
              0)
        ? referenceVerdict.reason === "visual"
          ? text.sourceBlockers.reference
          : text.referenceActions.reasons[referenceVerdict.reason!]
        : null;
  const sourceGuidance = frameSourceGuidance(
    taskMode,
    appMode?.imageSources?.length ?? 0,
    text.sourceGuidance,
  );
  const executeSourceBlocker = useExistingAction
    ? null
    : requiredFrameSourceBlocker(
        taskMode,
        firstFrameSource,
        lastFrameSource,
        text.sourceBlockers,
      );
  const editingDisabled = busy || capability.status !== "ready";
  const cropSubmitBlocker: Readonly<{
    kind: "crop_requires_preparation";
    message: string;
  }> | null =
    Object.keys(currentDraft.imageCrops ?? {}).length > 0
      ? {
          kind: "crop_requires_preparation",
          message: text.crop.prepareRequired,
        }
      : null;
  const executeBlocker = cropSubmitBlocker?.message ?? executeSourceBlocker;
  const cropReason = useExistingAction
    ? text.crop.useExisting
    : appMode?.imageCrop?.available !== true
      ? text.crop.unavailable
      : busy
        ? text.working
        : capability.status !== "ready" &&
            state.status === "interactive" &&
            state.reason === "pending_capability"
          ? text.pending
          : capability.status !== "ready"
            ? text.crop.unavailable
            : undefined;
  const cropActions: ImageCropRowActions = {
    crops: currentDraft.imageCrops ?? {},
    label: text.crop.action,
    reason: cropReason,
    open: setCroppingSource,
  };
  const resolutionState = appMode?.durationResolution;
  const resolutionRequestedSeconds =
    resolutionState?.status === "resolved"
      ? resolutionState.resolution.requested_seconds
      : resolutionState?.requestedSeconds;
  useEffect(() => {
    if (
      Number.isInteger(requestedSeconds) &&
      requestedSeconds >= APP_MODE_MIN_DURATION_SECONDS &&
      requestedSeconds <= APP_MODE_MAX_DURATION_SECONDS &&
      resolutionRequestedSeconds !== requestedSeconds
    )
      appMode?.onResolveDuration?.(requestedSeconds);
  }, [
    appMode?.onResolveDuration,
    requestedSeconds,
    resolutionRequestedSeconds,
  ]);
  const durationResolution =
    resolutionState?.status === "resolved" &&
    resolutionState.resolution.requested_seconds === requestedSeconds
      ? resolutionState.resolution
      : undefined;
  const intentInvalid =
    authoredIntent.trim().length === 0 || authoredIntent.length > 4096;
  const authoredDurationInvalid =
    !Number.isInteger(requestedSeconds) ||
    requestedSeconds < APP_MODE_MIN_DURATION_SECONDS ||
    requestedSeconds > APP_MODE_MAX_DURATION_SECONDS;
  const derivedFrameInvalid =
    durationResolution !== undefined &&
    !isCanonicalDurationResolution(durationResolution);
  const lengthUnconfirmed =
    durationResolution === undefined ||
    authoredDurationInvalid ||
    derivedFrameInvalid;
  // Weight-name observations remain visible advice, independently of structural
  // admission. ComfyUI validates model names only after the user submits.
  const admission = appMode?.admission;
  const generationBlocked =
    !existingGraph &&
    admission !== undefined &&
    admissionBlocksRoute(admission, false);
  const generationNotice =
    !existingGraph &&
    admission !== undefined &&
    admission.status === "refused" &&
    (generationBlocked ||
      admission.reason === "missing_asset" ||
      admission.reason === "asset_relocated")
      ? generationBlockerMessage(text.generation, admission)
      : null;
  const modelFileNotice =
    existingGraph || (appMode?.unlistedModelFiles?.length ?? 0) === 0
      ? null
      : appMode!
          .unlistedModelFiles!.map((slot) =>
            appModeRefusalCopy(locale, {
              kind: "custom_asset_refused",
              cause: "custom_asset_not_listed",
              slot,
            }),
          )
          .join(" ");
  // . The fast-generation status line and its notice. It is information beside the action and
  // is not an input to `submitDisabled` or to any other gate: a missing LoRA, a template without
  // the switch or an unread profile all still let the run start, with full steps where fast
  // generation cannot be had. Keep it that way, or a notice becomes a refusal.
  const fastGenerationView = appMode?.fastGeneration;
  const fastGenerationLine =
    fastGenerationView === undefined
      ? null
      : fastGenerationStatusLine(
          {
            fastGeneration: fastGenerationView.enabled,
            normalSteps: fastGenerationView.normalSteps ?? NORMAL_STEPS_DEFAULT,
            // A view without step settings has one count for every group.
            lightningSteps: fastGenerationView.lightningSteps ?? {
              image_to_video: fastGenerationView.steps,
              reference_to_video: fastGenerationView.steps,
            },
          },
          TASK_MODE_FAMILY[taskMode]!,
          fastGenerationView.turboLora,
        );
  const fastGenerationNotice =
    fastGenerationView === undefined || fastGenerationLine === null
      ? null
      : fastGenerationNoticeToShow(fastGenerationLine, fastGenerationView.run);
  const fastGenerationStatus =
    fastGenerationLine === null ? null : (
      <>
        <p
          className="h3-text"
          data-h3-fast-generation={fastGenerationLine.kind}
          role="status"
        >
          {text.fastGeneration[fastGenerationLine.kind].replace(
            "{steps}",
            String(fastGenerationLine.steps),
          )}
        </p>
        {fastGenerationNotice === null ? null : (
          <p
            className="h3-text"
            data-h3-fast-generation-notice={fastGenerationNotice}
            role="status"
          >
            {plainReason(locale, "fastGenerationNotice", fastGenerationNotice)}
          </p>
        )}
      </>
    );
  const submitDisabled =
    editingDisabled ||
    sourceSelectionBlocker !== null ||
    lengthUnconfirmed ||
    generationBlocked;
  //  D13. The connect route is offered exactly where replace and keep are
  // offered today: a canvas the adapter did not admit, which is where a
  // user-loaded template or a community workflow lands. Tier C reports no anchor
  // and the route is simply absent, which is the fail-closed answer.
  // The step input and the line above come from one result, so they cannot name different counts. A view
  // without the write carries no step settings.
  const stepView =
    fastGenerationView?.writeSteps === undefined
      ? undefined
      : (fastGenerationView as typeof fastGenerationView & GenerationStepsView);
  const storedSteps =
    fastGenerationLine === null ? "" : String(fastGenerationLine.steps);
  const commitSteps = () => {
    if (stepDraft === null || stepView === undefined) return;
    const value = /^\d+$/.test(stepDraft) ? Number(stepDraft) : undefined;
    const family = TASK_MODE_FAMILY[taskMode];
    if (
      !isGenerationSteps(value) ||
      String(value) === storedSteps ||
      family === undefined
    ) {
      setStepDraft(null);
      return;
    }
    const settle = (saved: boolean): boolean => {
      stepWrite.current = null;
      setStepDraft(null);
      setStepSaveFailed(!saved);
      return saved;
    };
    setStepSaveFailed(false);
    stepWrite.current = stepView
      .writeSteps(
        fastGenerationLine?.kind === "on"
          ? { lightningSteps: { family, value } }
          : { normalSteps: value },
      )
      .then(settle, () => settle(false));
  };
  const canvasNotice = (
    <p className="h3-hint">
      {text.canvasSteps} {text.canvasStepsHow}
    </p>
  );
  const connectAdmission = appMode?.connect;
  const connectAnchors = connectAdmission?.anchors ?? [];
  const connectOffered =
    needsDecision &&
    connectAdmission !== undefined &&
    connectAdmission.tier !== "unavailable";
  const connectNeedsDesignation = connectAdmission?.tier === "designate";
  const connectAnchorId = connectNeedsDesignation
    ? designatedAnchor
    : String(connectAnchors[0]?.nodeId ?? "");
  const connectAnchor = connectAnchors.find(
    (anchor) => String(anchor.nodeId) === connectAnchorId,
  );
  const connectBlocker = busy
    ? text.connect.blockers.busy
    : cropSubmitBlocker !== null
      ? cropSubmitBlocker.message
      : capability.status !== "ready"
        ? text.connect.blockers.capability
        : intentInvalid
          ? text.connect.blockers.intent
          : lengthUnconfirmed
            ? text.connect.blockers.duration
            : connectAnchor === undefined
              ? text.connect.blockers.designation
              : connectAnchor.taskMode !== taskMode
                ? text.connect.blockers.mode
                : null;
  const connectDisabled = connectBlocker !== null;
  const refusalMessage =
    (state.status === "interactive" || state.status === "error") &&
    state.refusalReason !== undefined
      ? appModeRefusalCopy(locale, state.refusalReason)
      : undefined;
  const stateMessage =
    state.status === "working"
      ? workingPhaseMessage(text, state.phase)
      : state.status === "host_unavailable"
        ? state.phase === "reconnecting"
          ? text.hostReconnecting
          : text.hostLost
        : state.status === "projected"
          ? text.projected
          : state.status === "editing_setup"
            ? text.editingSetup
            : state.status === "error"
              ? text.error
              : state.reason === "dirty_graph"
                ? text.dirty
                : state.reason === "ambiguous_graph"
                  ? text.ambiguous
                  : state.reason === "malformed_graph"
                    ? text.malformed
                    : state.reason === "incompatible_graph"
                      ? (refusalMessage ?? text.incompatible)
                      : state.reason === "cancelled"
                        ? text.cancelled
                        : state.reason === "canvas_ready"
                          ? text.canvasReady
                          : state.reason === "native_preference"
                            ? text.nativePreference
                            : state.reason === "pending_capability"
                              ? text.pending
                              : existingGraph
                                ? text.existing
                                : text.interactive;

  const submit = (options?: AppModeStartOptions) => {
    const connecting = options?.connectExisting !== undefined;
    // IMPORTANT: draft crops must never be silently omitted. Only canvas preparation
    // applies them; block every other submit route, including connect and stale actions.
    if (
      cropSubmitBlocker !== null &&
      (options?.prepareOnly !== true ||
        options?.useExisting === true ||
        connecting)
    )
      return;
    if (
      (connecting
        ? connectDisabled
        : submitDisabled ||
          (options?.prepareOnly !== true &&
            options?.useExisting !== true &&
            executeSourceBlocker !== null)) ||
      appMode === undefined
    )
      return;
    if (durationResolution === undefined) return;
    // CRITICAL: a run reads the stored settings at the click, and the write of a count typed just before is
    // still in flight then. Without this wait the run silently takes the old count. A failed write starts
    // nothing: the field has already gone back to the stored value the next submit will use.
    const pendingStep = stepWrite.current;
    if (pendingStep !== null) {
      if (submitAwaitsStep.current) return;
      submitAwaitsStep.current = true;
      void pendingStep.then((saved) => {
        submitAwaitsStep.current = false;
        if (saved) sendStart(options);
      });
      return;
    }
    sendStart(options);
  };

  const sendStart = (options?: AppModeStartOptions) => {
    const connecting = options?.connectExisting !== undefined;
    if (appMode === undefined || durationResolution === undefined) return;
    const inputs: AppModeInputs = {
      task_mode: taskMode,
      user_intent: authoredIntent,
      duration_milliseconds: requestedSeconds * 1000,
      frame_count: durationResolution.frame_count,
    };
    if (!connecting) {
      const usingExisting = options?.useExisting === true;
      if (
        options?.prepareOnly === true &&
        !usingExisting &&
        currentDraft.imageCrops !== undefined
      )
        inputs.image_crops = currentDraft.imageCrops;
      if (
        (taskMode === "i2va" || taskMode === "fl2va") &&
        (options?.prepareOnly !== true || firstFrameSource !== "") &&
        (!usingExisting || firstFrameSource !== "")
      )
        inputs.first_frame_source = firstFrameSource;
      if (
        (taskMode === "l2va" || taskMode === "fl2va") &&
        (options?.prepareOnly !== true || lastFrameSource !== "") &&
        (!usingExisting || lastFrameSource !== "")
      )
        inputs.last_frame_source = lastFrameSource;
      if (taskMode === "ref2va") {
        if (referenceImages.length > 0)
          inputs.reference_image_sources = referenceImages;
        if (referenceVideos.length > 0)
          inputs.reference_video_sources = referenceVideos;
        if (referenceAudios.length > 0)
          inputs.reference_audio_sources = referenceAudios;
        // The state is only meaningful with a video to own it, and App Mode
        // refuses it otherwise, so it travels exactly when it can be honoured.
        if (referenceVideos.length > 0)
          inputs.reference_video_soundtrack = referenceVideoSoundtrack;
      }
    }
    void appMode.onStart(inputs, options);
  };

  // The host names a source by its node; the node word is the reader's language.
  const imageSources = (appMode?.imageSources ?? []).map((source) => ({
    ...source,
    label: text.sourceNodes.image.replace("{id}", source.node_id),
  }));
  const mediaSources = namedMediaSources(appMode, text);
  const renderStagePanel = () => {
    if (activeStage === "intent") {
      return (
        <form
          className="h3-app-mode-form h3-form-rows"
          onSubmit={(event) => {
            event.preventDefault();
            submit(
              needsDecision
                ? { replaceExisting: true, prepareOnly: true }
                : existingGraph
                  ? { useExisting: true }
                  : { prepareOnly: true },
            );
          }}
        >
          <header className="h3-app-mode-task-header">
            <strong>{text.task}</strong>
            <span>{text.stages[0]}</span>
          </header>
          <label className="h3-field-row">
            <span>{text.taskMode}</span>
            <select
              data-h3-focus-key="app-task-mode"
              aria-label={text.taskMode}
              value={taskMode}
              disabled={editingDisabled}
              onChange={(event) =>
                setTaskMode(event.target.value as AppModeTaskMode)
              }
            >
              {APP_MODE_MODE_CAPABILITIES.filter(
                (mode) => mode.enabled && mode.surface_qualified,
              ).map((mode) => (
                <option key={mode.task_mode} value={mode.task_mode}>
                  {text.taskModes[mode.task_mode]}
                </option>
              ))}
            </select>
          </label>
          {taskMode === "i2va" || taskMode === "fl2va" ? (
            <div className="h3-frame-source">
              <label className="h3-field-row">
                <span>{text.firstFrameSource}</span>
                <select
                  data-h3-focus-key="app-first-frame"
                  aria-label={text.firstFrameSource}
                  value={firstFrameSource}
                  disabled={editingDisabled}
                  aria-describedby={
                    sourceGuidance === undefined
                      ? undefined
                      : "h3-app-mode-source-guidance"
                  }
                  onChange={(event) => setFirstFrameSource(event.target.value)}
                >
                  <option value="">{text.chooseImageSource}</option>
                  {imageSources.map((source) => (
                    <option key={source.node_id} value={source.node_id}>
                      {source.label}
                    </option>
                  ))}
                </select>
              </label>
              <ImageCropAction
                id={firstFrameSource}
                actions={{
                  ...cropActions,
                  reason:
                    firstFrameSource === "" ? text.crop.choose : cropReason,
                }}
              />
            </div>
          ) : null}
          {taskMode === "l2va" || taskMode === "fl2va" ? (
            <div className="h3-frame-source">
              <label className="h3-field-row">
                <span>{text.lastFrameSource}</span>
                <select
                  data-h3-focus-key="app-last-frame"
                  aria-label={text.lastFrameSource}
                  value={lastFrameSource}
                  disabled={editingDisabled}
                  aria-describedby={
                    sourceGuidance === undefined
                      ? undefined
                      : "h3-app-mode-source-guidance"
                  }
                  onChange={(event) => setLastFrameSource(event.target.value)}
                >
                  <option value="">{text.chooseImageSource}</option>
                  {imageSources.map((source) => (
                    <option key={source.node_id} value={source.node_id}>
                      {source.label}
                    </option>
                  ))}
                </select>
              </label>
              <ImageCropAction
                id={lastFrameSource}
                actions={{
                  ...cropActions,
                  reason:
                    lastFrameSource === "" ? text.crop.choose : cropReason,
                }}
              />
            </div>
          ) : null}
          {taskMode === "ref2va" ? (
            <ReferenceSourcePicker
              imageCrop={cropActions}
              images={referenceImages}
              videos={referenceVideos}
              audios={referenceAudios}
              soundtrack={referenceVideoSoundtrack}
              sources={mediaSources}
              disabled={editingDisabled}
              text={text}
              onSources={(kind, values) =>
                ({
                  image: setReferenceImages,
                  video: setReferenceVideos,
                  audio: setReferenceAudios,
                })[kind](values)
              }
              onSoundtrack={setReferenceVideoSoundtrack}
            />
          ) : null}
          {sourceGuidance === undefined ? null : (
            <p
              id="h3-app-mode-source-guidance"
              className="h3-hint h3-reference-guidance"
            >
              {sourceGuidance}
            </p>
          )}
          <>
            <label className="h3-field-row" data-h3-row="stack">
              <span>{text.intent}</span>
              <textarea
                data-h3-focus-key="app-intent"
                value={authoredIntent}
                onChange={(event) => setUserIntent(event.target.value)}
                placeholder={text.intentPlaceholder}
                maxLength={4096}
                disabled={editingDisabled}
                required
              />
            </label>
            <div className="h3-duration-row">
              <label className="h3-field-row">
                <span>{text.durationSeconds}</span>
                <input
                  data-h3-focus-key="app-duration-seconds"
                  type="number"
                  min={APP_MODE_MIN_DURATION_SECONDS}
                  max={APP_MODE_MAX_DURATION_SECONDS}
                  step={1}
                  value={requestedSeconds}
                  onChange={(event) =>
                    setDurationSeconds(Number(event.target.value))
                  }
                  disabled={editingDisabled}
                />
              </label>
              {lengthUnconfirmed ? null : (
                <p className="h3-readout-value">
                  {text.durationDelivered
                    .replace(
                      "{value}",
                      String(
                        Math.round(
                          durationResolution.effective_milliseconds / 1000,
                        ),
                      ),
                    )
                    .replace(
                      "{frames}",
                      String(durationResolution.frame_count),
                    )}
                </p>
              )}
              {stepView === undefined || useExistingAction ? null : (
                <label className="h3-field-row">
                  <span>
                    {fastGenerationLine?.kind === "on"
                      ? text.stepsAccelerated
                      : text.stepsNormal}
                  </span>
                  <input
                    data-h3-focus-key="app-generation-steps"
                    type="number"
                    min={GENERATION_STEPS_MIN}
                    max={GENERATION_STEPS_MAX}
                    step={1}
                    value={stepDraft ?? storedSteps}
                    readOnly={!stepView.available}
                    disabled={editingDisabled || stepView.pending}
                    onChange={(event) => setStepDraft(event.target.value)}
                    onBlur={commitSteps}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      // IMPORTANT: inside a form, Enter submits. Here it only commits the count; without
                      // preventDefault it would also start a preparation.
                      event.preventDefault();
                      commitSteps();
                    }}
                  />
                </label>
              )}
            </div>
            {stepView === undefined ? null : (
              <>
                {useExistingAction ? canvasNotice : null}
                {stepSaveFailed || !stepView.available ? (
                  <p className="h3-hint" role="status">
                    {text.stepsSaveFailed}
                  </p>
                ) : null}
              </>
            )}
            {lengthUnconfirmed ? (
              <div>
                <Notice
                  tone={
                    resolutionState?.status === "resolving" &&
                    resolutionState.requestedSeconds === requestedSeconds
                      ? "info"
                      : "warn"
                  }
                  className="h3-app-mode-blocker"
                  id="h3-app-mode-length-blocker"
                  role="status"
                  aria-live="polite"
                >
                  {resolutionState?.status === "resolving" &&
                  resolutionState.requestedSeconds === requestedSeconds
                    ? text.durationResolving
                    : resolutionState?.status === "refused" &&
                        resolutionState.requestedSeconds === requestedSeconds
                      ? text.durationRefused
                      : text.durationUnconfirmed}
                </Notice>
                {resolutionState?.status === "refused" &&
                resolutionState.requestedSeconds === requestedSeconds &&
                appMode?.onRetryDuration !== undefined ? (
                  <button
                    type="button"
                    onClick={appMode.onRetryDuration}
                    disabled={editingDisabled}
                  >
                    {text.durationRetry}
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
          {needsDecision ? (
            <p className="h3-text h3-app-mode-existing">{stateMessage}</p>
          ) : existingGraph ? (
            <p className="h3-text h3-app-mode-existing">{text.existing}</p>
          ) : null}
          <PreparedSourceGuidance state={state} text={text} />
          {sourceSelectionBlocker !== null ? (
            <Notice
              tone="danger"
              id="h3-app-mode-source-blocker"
              className="h3-app-mode-source-blocker"
              role="status"
              aria-live="polite"
            >
              {sourceSelectionBlocker}
            </Notice>
          ) : null}
          {connectOffered ? (
            <section className="h3-app-mode-connect">
              {connectNeedsDesignation ? (
                <label className="h3-field-row">
                  <span>{text.connect.designate}</span>
                  <select
                    data-h3-focus-key="app-connect-anchor"
                    aria-label={text.connect.designate}
                    value={designatedAnchor}
                    disabled={editingDisabled}
                    onChange={(event) =>
                      setDesignatedAnchor(event.target.value)
                    }
                  >
                    <option value="">{text.connect.choose}</option>
                    {connectAnchors.map((anchor) => (
                      <option key={anchor.nodeId} value={String(anchor.nodeId)}>
                        {`#${anchor.nodeId} ${anchor.anchorType} (${text.connect.derivedMode.replace("{mode}", anchor.taskMode)})`}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <p
                id="h3-app-mode-connect-boundary"
                className="h3-hint h3-app-mode-connect-guidance"
              >
                {text.connect.boundary}
              </p>
              {stepView === undefined ? null : canvasNotice}
              {connectBlocker !== null ? (
                <Notice
                  tone="danger"
                  id="h3-app-mode-connect-blocker"
                  className="h3-app-mode-source-blocker"
                  role="status"
                  aria-live="polite"
                >
                  {connectBlocker}
                </Notice>
              ) : null}
              <div className="h3-button-row">
                <button
                  type="button"
                  data-h3-focus-key="app-connect"
                  disabled={connectDisabled}
                  aria-describedby={[
                    "h3-app-mode-connect-boundary",
                    connectBlocker === null
                      ? undefined
                      : "h3-app-mode-connect-blocker",
                  ]
                    .filter((id) => id !== undefined)
                    .join(" ")}
                  onClick={() =>
                    submit({
                      connectExisting: {
                        anchorNodeId: Number(connectAnchorId),
                      },
                    })
                  }
                >
                  {text.connect.action}
                </button>
              </div>
            </section>
          ) : null}
          <div
            className="h3-app-mode-actions"
            data-h3-action-scope={
              generationNotice === null ? undefined : "materialize"
            }
          >
            {/* . Scoped to the affordance it judges. Every reason this
                notice can carry -- a relocated or missing weight, a drifted
                template, an unqualified host or task mode -- is a verdict on
                materializing and queueing, not on connecting to the canvas the
                user already has. Rendered above the connect section it read as a
                verdict on both, and the copy had to end by disclaiming itself. */}
            {modelFileNotice !== null ? (
              <Notice
                tone="danger"
                className="h3-app-mode-source-blocker"
                data-h3-model-file-blocker=""
                role="status"
                aria-live="polite"
              >
                {modelFileNotice}
              </Notice>
            ) : null}
            {generationNotice !== null ? (
              <Notice
                tone="danger"
                id="h3-app-mode-generation-blocker"
                className="h3-app-mode-source-blocker"
                data-h3-generation-blocker={
                  admission?.status === "refused" ? admission.reason : undefined
                }
                role="status"
                aria-live="polite"
              >
                {generationNotice}
              </Notice>
            ) : null}
            {appMode?.productionDestination !== undefined ||
            fastGenerationStatus !== null ? (
              <div className="h3-app-mode-footer">
                <div className="h3-app-mode-footer-text">
                  {appMode?.productionDestination !== undefined ? (
                    <span className="h3-text" data-h3-production-destination>
                      {(appMode.productionDestination.kind === "project"
                        ? text.productionDestinationAdds.replace(
                            "{segments}",
                            String(appMode.productionDestination.segmentCount),
                          )
                        : appMode.productionDestination.kind === "new"
                          ? text.productionDestinationCreates
                          : text.productionDestinationUnavailable
                      ).replace(
                        "{project}",
                        String(appMode.productionDestination.ordinal),
                      )}
                    </span>
                  ) : null}
                  {fastGenerationStatus}
                </div>
                {appMode?.productionDestination !== undefined &&
                appMode.onNewProject !== undefined ? (
                  <button
                    type="button"
                    data-h3-focus-key="app-new-project"
                    onClick={appMode.onNewProject}
                  >
                    {text.newProject}
                  </button>
                ) : null}
              </div>
            ) : null}
            {/*  (plan 7.5): the actions share one row. (board 03): the native choice
                first and the primary action at the right; DOM order, so focus follows the eye. */}
            <div className="h3-button-row">
              {!needsDecision &&
              nativeActionHasEffect &&
              onChooseNative !== undefined ? (
                <button
                  type="button"
                  data-h3-focus-key="app-native-nodes"
                  onClick={onChooseNative}
                  disabled={busy}
                >
                  {text.useNativeNodes}
                </button>
              ) : null}
              {busy &&
              cancellablePhase !== undefined &&
              ["materializing", "compiling", "preparing_context"].includes(
                cancellablePhase,
              ) &&
              onCancel !== undefined ? (
                <button
                  type="button"
                  data-h3-focus-key="app-cancel"
                  onClick={onCancel}
                >
                  {text.cancel}
                </button>
              ) : null}
              {state.status === "editing_setup" &&
              onCancelEdit !== undefined ? (
                <button
                  type="button"
                  data-h3-focus-key="cancel-app-mode-edit"
                  onClick={onCancelEdit}
                >
                  {text.cancelEdit}
                </button>
              ) : null}
              <button
                type="submit"
                //  AC-06. In the canvas decision the safe option is the
                // primary and the irreversible one is a danger-toned ghost; the
                // shipped panel did the opposite. Only the visual role moves --
                // which button performs which action, and which one the form
                // submits, are unchanged.
                data-variant={needsDecision ? "danger" : "primary"}
                data-h3-focus-key="app-submit"
                disabled={submitDisabled}
                aria-describedby={
                  [
                    sourceSelectionBlocker === null
                      ? undefined
                      : "h3-app-mode-source-blocker",
                    generationNotice === null
                      ? undefined
                      : "h3-app-mode-generation-blocker",
                  ]
                    .filter((id) => id !== undefined)
                    .join(" ") || undefined
                }
              >
                {busy
                  ? state.status === "working"
                    ? workingPhaseMessage(text, state.phase)
                    : hostUnavailable !== undefined
                      ? text.hostReconnectingWork
                      : text.working
                  : needsDecision
                    ? text.replaceAppMode
                    : existingGraph
                      ? text.queueCurrentGraph
                      : text.startAppMode}
              </button>
              {needsDecision && onChooseNative !== undefined ? (
                <button
                  type="button"
                  data-variant="primary"
                  data-h3-focus-key="app-keep-canvas"
                  onClick={onChooseNative}
                >
                  {text.keepCurrentCanvas}
                </button>
              ) : null}
            </div>
          </div>
        </form>
      );
    }
    const stageBody: Record<Exclude<StageId, "intent">, string> = {
      media: text.mediaBody,
      understand: text.understandBody,
      audit: text.auditBody,
      execute: text.executeBody,
    };
    const actionLabels: Record<Exclude<StageId, "intent">, string> = {
      media: text.stageActionMedia,
      understand: text.stageActionUnderstand,
      audit: text.stageActionAudit,
      execute: text.stageActionExecute,
    };
    const action = () => {
      if (activeStage === "media") onChooseNative?.();
      else if (activeStage === "understand") setActiveStage("audit");
      else if (activeStage === "audit") setActiveStage("execute");
      // IMPORTANT: Execute must explicitly adopt an admitted existing canvas;
      // omitting the route makes the controller correctly refuse it as dirty_graph.
      else submit(useExistingAction ? { useExisting: true } : undefined);
    };
    return (
      <div className="h3-app-stage-panel-content">
        <p>
          <strong>{text.stagePurpose}:</strong> {stageBody[activeStage]}
        </p>
        {activeStage === "execute" ? fastGenerationStatus : null}
        <div className="h3-button-row">
          <button
            type="button"
            data-h3-focus-key="app-stage-action"
            onClick={action}
            aria-describedby={
              activeStage === "execute" && executeBlocker !== null
                ? "h3-execute-source-blocker"
                : undefined
            }
            disabled={
              activeStage === "execute"
                ? submitDisabled || executeBlocker !== null
                : editingDisabled
            }
          >
            {actionLabels[activeStage]}
          </button>
        </div>
        {activeStage === "execute" && executeBlocker !== null ? (
          <Notice
            tone="warn"
            id="h3-execute-source-blocker"
            role="status"
            data-crop-blocker={cropSubmitBlocker?.kind}
          >
            {executeBlocker}
          </Notice>
        ) : null}
      </div>
    );
  };

  return (
    <div
      className="h3-app-mode"
      data-app-mode-state={state.status}
      data-app-mode-phase={state.status === "working" ? state.phase : undefined}
    >
      {/*  (board 03): the same keys as the workspace's stage keys. */}
      <div
        className="h3-stage-tabs h3-app-mode-tabs"
        role="tablist"
        aria-label={text.stageNavigation}
      >
        {stageIds.map((stage, index) => (
          <button
            key={stage}
            type="button"
            role="tab"
            className={`h3-stage-tab h3-stage-tab--${stage}`}
            disabled={busy}
            aria-label={text.stages[index]}
            aria-selected={activeStage === stage}
            data-stage={stage}
            data-h3-focus-key={`app-stage-${stage}`}
            onClick={() => setActiveStage(stage)}
          >
            {/* Not a span: the host measure reads the name as the key's first span child. */}
            <b className="h3-stage-badge" aria-hidden="true">
              {index + 1}
            </b>
            <span>
              <StageName name={text.stages[index]} />
            </span>
          </button>
        ))}
      </div>
      <section
        className="h3-app-stage-panel"
        role="tabpanel"
        data-stage={activeStage}
        aria-label={text.stages[stageIds.indexOf(activeStage)]}
      >
        {renderStagePanel()}
      </section>
      {croppingSource !== undefined && appMode?.imageCrop !== undefined ? (
        <ImageCropDialog
          sourceId={croppingSource}
          initialCrop={currentDraft.imageCrops?.[croppingSource]}
          text={text.crop}
          acquireKeyboardGuard={appMode.imageCrop.acquireKeyboardGuard}
          actions={{
            ...appMode.imageCrop.actions,
            apply(id, crop) {
              appMode.imageCrop!.actions.apply(id, crop);
              const crops = { ...currentDraft.imageCrops };
              if (crop) crops[id] = crop;
              else delete crops[id];
              updateDraft({ imageCrops: crops });
            },
          }}
          onClose={() => setCroppingSource(undefined)}
        />
      ) : null}
      {capability.status !== "ready" ? (
        <p className="h3-hint h3-context-capability" role="status">
          {text.capability}
        </p>
      ) : null}
    </div>
  );
}

export type SidebarNleBinding = Readonly<{
  surface: NleSurfaceState;
  supported: boolean;
  onOpen(): void;
  /** create the Authoring workspace from Context; falls back to the plain intent. */
  onStartAuthoring?(): void;
  onFunctionChange(id: ProductionFunctionId): void;
  requestedFunction: NleFunctionRequest;
  planning?: Readonly<{
    state: NleWorkspaceBinding["state"];
    contextAvailable: boolean;
    contextTaskMode?: string;
    contextPromptText?: string;
    actions: NleWorkspaceBinding["actions"];
  }>;
  importAction: Readonly<{
    state: NleImportState;
    selectionState(segmentIds: readonly string[]): Readonly<{
      eligible: boolean;
      reason: string | null;
      busy: boolean;
    }>;
    onImport(segmentIds: readonly string[]): void;
    onRetry(): void;
    onOpen(): void;
    mediaTools?: MediaToolsBinding;
  }>;
}>;

export function H3Sidebar({
  state,
  workspaceState,
  appMode,
  onWorkspaceAction,
  onWorkspaceFailure,
  onChooseNative,
  onRetry,
  onRetryOutputVerification,
  onEditAppModeSetup,
  onCancelAppModeSetup,
  locale = "en",
  pageRegistry = { selected: "context", pages: [{ id: "context" }] },
  onSelectPage,
  productionState = { status: "absent" },
  productionAccumulationNotice,
  authoringState = { status: "absent" },
  contextWorkspaceHandle,
  onProductionIntent,
  onAuthoringIntent,
  generationControls,
  productionProposalRows,
  productionProposalCapacity,
  onProductionProposalRead,
  onProductionProposalClose,
  onProductionProposalAction,
  productionMediaPreview,
  onProductionMediaPreview,
  onProductionMediaPreviewClose,
  productionFilmDownload,
  onProductionFilmDownload,
  nle,
  providerSettings,
  assistedProposal,
  assistedBusy,
  assistedFailure,
  assistedShortfall,
  onProviderIntent,
  providerRejection,
  providerBusy,
  providerBusyIntent,
  onProviderCredentialClearerChange,
  languageSettings = {
    status: "setting_storage_unavailable",
    value: undefined,
    pending: false,
  },
  onLanguageWrite,
  fastGenerationSettings,
  onFastGenerationWrite,
  modelFilesBinding,
  appModeDraft,
  onAppModeDraftChange,
  workspaceDraft,
  onWorkspaceDraftChange,
  transactionTransparency,
  onTransactionIntent,
  semanticProposalReview,
  onSemanticProposalOpen,
  onSemanticProposalClose,
  onSemanticProposalAction,
  diagnostics,
  buildProvenance,
  retention,
  mediaTools,
  recoveryMetadata,
  retainedAssets,
  perceptionHost,
  projectFile,
}: {
  state: ShellState;
  workspaceState?: SidebarWorkspaceState;
  appMode?: AppModeView;
  onWorkspaceAction?: (request: WorkspaceActionRequest) => unknown;
  onWorkspaceFailure?: () => void;
  onChooseNative?: () => void;
  onRetry?: () => void;
  onRetryOutputVerification?: () => void;
  onEditAppModeSetup?: () => void;
  onCancelAppModeSetup?: () => void;
  locale?: Locale;
  pageRegistry?: PageRegistrySnapshot;
  onSelectPage?: (id: PageId) => void;
  productionState?: ProductionViewState;
  productionAccumulationNotice?: Readonly<{
    kind: "added";
    projectOrdinal: number;
    segmentOrdinal: number;
    viewUpdated: boolean;
  }>;
  authoringState?: AuthoringViewState;
  contextWorkspaceHandle?: string;
  onProductionIntent?: (intent: ProductionIntent) => void | Promise<void>;
  onAuthoringIntent?: (intent: AuthoringIntent) => void | Promise<void>;
  /** Unused since retired the compact editor; kept so hosts' bindings stay valid. */
  onAuthoringMediaPreview?: AuthoringPreviewOpener;
  generationControls?: readonly ProductionGenerationControl[];
  productionProposalRows?: readonly ProductionProposalRow[];
  productionProposalCapacity?: boolean;
  onProductionProposalRead?: (
    segmentIds: readonly string[],
  ) => void | Promise<void>;
  onProductionProposalClose?: (segmentId: string) => void;
  onProductionProposalAction?: (
    segmentId: string,
    request: SemanticProposalReviewRequest,
  ) => void | Promise<void>;
  productionMediaPreview?: ProductionMediaPreviewState;
  onProductionMediaPreview?: (outputHandle: string) => void | Promise<void>;
  onProductionMediaPreviewClose?: () => void;
  productionFilmDownload?: ProductionFilmDownloadState;
  onProductionFilmDownload?: (outputHandle: string) => void | Promise<void>;
  /** launcher, function-switch notification, one-shot function request and import action. */
  nle?: SidebarNleBinding;
  providerSettings?: ProviderSettingsProjection;
  assistedProposal?: AssistedPromptProposalProjection;
  assistedBusy?: boolean;
  assistedFailure?: AssistedFailureId;
  assistedShortfall?: AssistedContextShortfall;
  onProviderIntent?(
    intent: ProviderIntent,
    payload?: ProviderIntentPayload,
  ): void | Promise<ProviderIntentResult | void>;
  providerRejection?: string;
  providerBusy?: boolean;
  providerBusyIntent?: ProviderIntent;
  onProviderCredentialClearerChange?(clearer: (() => void) | undefined): void;
  languageSettings?: LanguageSettingSnapshot;
  onLanguageWrite?: (value: LocalePreference) => void | Promise<boolean>;
  /** the fast generation settings; absent means the Settings page shows no such row. */
  fastGenerationSettings?: GenerationStepsSnapshot;
  onFastGenerationWrite?: (
    change: GenerationStepsChange,
  ) => void | Promise<boolean>;
  /** The Settings page's Models group; absent means the page shows no such group. */
  modelFilesBinding?: ModelFilesBinding;
  appModeDraft?: AppModeDraft;
  onAppModeDraftChange?: (draft: AppModeDraft) => void;
  workspaceDraft?: SidebarStagesDraft;
  onWorkspaceDraftChange?: (draft: SidebarStagesDraft) => void;
  transactionTransparency?: TransactionTransparencyProjection;
  onTransactionIntent?: (intent: TransactionIntent) => void;
  semanticProposalReview?: SemanticProposalReviewState;
  onSemanticProposalOpen?: () => void;
  onSemanticProposalClose?: () => void;
  onSemanticProposalAction?: (
    request: SemanticProposalReviewRequest,
  ) => void | Promise<void>;
  diagnostics?: Readonly<{
    compose(): string;
    writeText?(text: string): Promise<void>;
    notify?(outcome: "copied" | "fallback"): void;
  }>;
  buildProvenance?: BuildProvenanceProjection;
  /** the session-owned retention store; absent when rendered on its own. */
  retention?: SidebarRetention;
  /** the shared Media tools status, setup job and continuation. */
  mediaTools?: MediaToolsBinding;
  recoveryMetadata?: WorkspaceStateBinding;
  retainedAssets?: RetainedAssetsBinding;
  perceptionHost?: PerceptionHostBinding;
  projectFile?: ProjectFileBinding;
}) {
  const text = sidebarCopy(locale);
  const pages = pageCopy(locale);
  const themeRoot = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (themeRoot.current !== null)
      return createHostThemeController(themeRoot.current);
  }, []);
  const [diagnosticsStatus, setDiagnosticsStatus] = useState<
    "copied" | "fallback" | undefined
  >();
  const [diagnosticsFallback, setDiagnosticsFallback] = useState<string>();
  const retainedFunction = useRetainedSlot(
    retention,
    "navigation.function",
    UNSCOPED,
  );
  const restoredFunction = retainedFunction.restored?.id;
  const initialFunction: ProductionFunctionId =
    restoredFunction !== undefined &&
    SIDEBAR_EDITOR_UI_CONTRACT_V3.productionFunctions.includes(restoredFunction)
      ? restoredFunction
      : SIDEBAR_EDITOR_UI_CONTRACT_V3.initialProductionFunction;
  const [directorSelection, setDirectorSelection] =
    useState<ProductionFunctionId>(initialFunction);
  const [directorFocus, setDirectorFocus] =
    useState<ProductionFunctionId>(initialFunction);
  // IMPORTANT: the one-shot function request lives in the session and survives this view. Keep
  // the generation already applied with the retained function, or every remount replays an old
  // import's switch to the clip editor over whatever the user chose afterwards.
  const appliedFunctionRequest = useRef(
    retainedFunction.restored?.requestGeneration ?? 0,
  );
  const directorTabs = useRef<
    Partial<Record<ProductionFunctionId, HTMLButtonElement | null>>
  >({});
  const workspaceProjection =
    workspaceState !== undefined && workspaceState.status !== "awaiting"
      ? workspaceState.projection
      : undefined;
  const stageWorkspace =
    state.status === "projected" &&
    workspaceProjection !== undefined &&
    onWorkspaceAction !== undefined
      ? { projection: workspaceProjection, onAction: onWorkspaceAction }
      : undefined;
  const refusalMessage =
    (state.status === "interactive" || state.status === "error") &&
    state.refusalReason !== undefined
      ? appModeRefusalCopy(locale, state.refusalReason)
      : undefined;
  const diagnosticsVisible =
    diagnostics !== undefined &&
    (state.status === "error" ||
      (state.status === "interactive" && state.reason === "cancelled"));
  const directorText = text.director;
  const activateDirectorFunction = (id: ProductionFunctionId): void => {
    setDirectorFocus(id);
    retainedFunction.write(UNSCOPED, {
      id,
      requestGeneration: appliedFunctionRequest.current,
    });
    const changed = directorSelection !== id;
    // CRITICAL: state updater callbacks must stay pure; React may run them during render.
    setDirectorSelection(id);
    // switching functions closes an expanded editor with `function_switch`.
    if (changed) nle?.onFunctionChange(id);
  };
  const requestedFunctionGeneration = nle?.requestedFunction.generation ?? 0;
  const requestedFunctionId = nle?.requestedFunction.id;
  useEffect(() => {
    if (
      requestedFunctionGeneration <= appliedFunctionRequest.current ||
      requestedFunctionId === undefined
    )
      return;
    appliedFunctionRequest.current = requestedFunctionGeneration;
    retainedFunction.write(UNSCOPED, {
      id: requestedFunctionId,
      requestGeneration: requestedFunctionGeneration,
    });
    setDirectorFocus(requestedFunctionId);
    setDirectorSelection(requestedFunctionId);
  }, [requestedFunctionGeneration, requestedFunctionId, retainedFunction]);
  const focusDirectorFunction = (id: ProductionFunctionId): void => {
    setDirectorFocus(id);
    directorTabs.current[id]?.focus();
  };
  const onDirectorKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    id: ProductionFunctionId,
  ): void => {
    const functions = SIDEBAR_EDITOR_UI_CONTRACT_V3.productionFunctions;
    const index = functions.indexOf(id);
    let destination: ProductionFunctionId | undefined;
    if (event.key === "ArrowRight")
      destination = functions[(index + 1) % functions.length];
    else if (event.key === "ArrowLeft")
      destination =
        functions[(index - 1 + functions.length) % functions.length];
    else if (event.key === "Home") destination = functions[0];
    else if (event.key === "End") destination = functions[functions.length - 1];
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activateDirectorFunction(id);
      return;
    }
    if (destination === undefined) return;
    event.preventDefault();
    focusDirectorFunction(destination);
  };
  useEffect(() => {
    if (diagnosticsVisible) return;
    setDiagnosticsStatus(undefined);
    setDiagnosticsFallback(undefined);
  }, [diagnosticsVisible]);
  const notifyDiagnostics = (outcome: "copied" | "fallback"): void => {
    try {
      diagnostics?.notify?.(outcome);
    } catch {
      // IMPORTANT: an optional host toast cannot change clipboard truth.
    }
  };
  const copyDiagnostics = async (): Promise<void> => {
    if (!diagnosticsVisible || diagnostics === undefined) return;
    const payload = diagnostics.compose();
    try {
      if (diagnostics.writeText === undefined) throw new Error("unavailable");
      await diagnostics.writeText(payload);
      setDiagnosticsFallback(undefined);
      setDiagnosticsStatus("copied");
      notifyDiagnostics("copied");
    } catch {
      setDiagnosticsFallback(payload);
      setDiagnosticsStatus("fallback");
      notifyDiagnostics("fallback");
    }
  };
  const statusText =
    state.status === "interactive"
      ? state.reason === "dirty_graph" ||
        state.reason === "ambiguous_graph" ||
        state.reason === "incompatible_graph" ||
        state.reason === "malformed_graph"
        ? (state.message ?? text.existing)
        : state.reason === "canvas_ready"
          ? text.canvasReady
          : state.reason === "native_preference"
            ? text.nativePreference
            : state.reason === "cancelled"
              ? text.cancelled
              : state.reason === "pending_capability"
                ? text.pending
                : text.interactive
      : state.status === "working"
        ? workingPhaseMessage(text, state.phase)
        : state.status === "host_unavailable"
          ? state.phase === "reconnecting"
            ? text.hostReconnecting
            : text.hostLost
          : state.status === "projected"
            ? text.projected
            : state.status === "editing_setup"
              ? text.editingSetup
              : text.error;
  // The chip is a live state indicator; detailed classified failures use the
  // dedicated alert region below so cancellation/interactive states never
  // become alarming announcements.
  const statusRole = "status" as const;
  const statusTone =
    state.status === "interactive" || state.status === "projected"
      ? "ok"
      : state.status === "error"
        ? "danger"
        : state.status === "host_unavailable"
          ? "warn"
          : "info";
  const setupReturnAvailable =
    state.status === "projected" &&
    state.graphFingerprint !== undefined &&
    onEditAppModeSetup !== undefined;
  const statusLabel = {
    interactive: text.statusInteractive,
    working: text.statusWorking,
    projected: text.statusProjected,
    editing_setup: text.statusEditing,
    error: text.statusError,
    host_unavailable: text.statusHostUnavailable,
  }[state.status];
  const errorMessage =
    state.status === "error" &&
    (state.source === "app_mode" ||
      state.source === "managed_app_mode" ||
      state.source === "seam")
      ? text.errorMessages[state.code]
      : state.status === "error"
        ? state.message
        : "";
  // The sources digest, not the commit: the record is written before the commit that carries it,
  // so its commit can never name the tree the bundle was built from. Showing the commit invited an
  // operator to check out a tree that does not contain the code they are running.
  const buildDigests =
    buildProvenance === undefined
      ? undefined
      : [
          `sources ${buildProvenance.sourceInputsSha256.slice(7, 19)}`,
          `bundle ${buildProvenance.bundleSha256.slice(7, 19)}`,
        ];
  return (
    <section
      className="h3c"
      ref={themeRoot}
      // the panel declares its own language. The CJK type variant keys
      // on `:lang(zh)`, and a screen reader needs the same signal to pick the
      // right voice -- without this attribute both would silently do nothing.
      lang={locale}
      data-shell-status={state.status}
      data-shell-reason={
        state.status === "interactive" ? (state.reason ?? "") : ""
      }
      data-host-availability={
        state.status === "host_unavailable" ? state.phase : undefined
      }
      data-shell-interrupted={
        state.status === "host_unavailable" ? state.priorStatus : undefined
      }
      aria-labelledby="h3-context-title"
    >
      {/*  (board 03): one row: dot, name, version, page switch, GitHub. The build digests stay
          in the document and in the version's tooltip; only a mismatch is drawn on the bar. */}
      <header className="h3-context-header">
        <div className="h3-context-heading">
          <span
            className="h3-context-state-dot"
            role="img"
            aria-label={`${text.statusAria}: ${statusLabel}`}
          />
          <h2 id="h3-context-title">MiniMax H3 Studio</h2>
        </div>
        <div className="h3-context-metadata" aria-label={text.metadataAria}>
          <span
            className="h3-context-version"
            title={buildDigests?.join(" · ")}
          >
            {H3_CONTEXT_VERSION}
          </span>
          {buildDigests !== undefined ? (
            <>
              <span className="h3-context-build-revision h3-visually-hidden">
                {buildDigests[0]}
              </span>
              <span className="h3-context-build-bundle h3-visually-hidden">
                {buildDigests[1]}
              </span>
              {!buildProvenance!.bundleMatchesRecord ? (
                <span
                  className="h3-context-build-mismatch"
                  role="img"
                  aria-label="Build provenance mismatch"
                >
                  !
                </span>
              ) : null}
            </>
          ) : null}
        </div>
        <nav className="h3n" aria-label={text.pageNavigation}>
          {pageRegistry.pages.map((page) => (
            <button
              key={page.id}
              type="button"
              aria-current={
                pageRegistry.selected === page.id ? "page" : undefined
              }
              data-h3-focus-key={`page-${page.id}`}
              data-page-id={page.id}
              data-h3-plain
              onClick={() => onSelectPage?.(page.id)}
            >
              {pages[page.id]}
            </button>
          ))}
        </nav>
        <a
          className="h3-context-github"
          href={H3_CONTEXT_BUILD_METADATA.repositoryUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={text.viewOnGithub}
          title={text.viewOnGithub}
        >
          GitHub
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M14 5h5v5M19 5l-8 8M11 7H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-4" />
          </svg>
        </a>
      </header>
      {pageRegistry.selected === "settings" ? (
        <SettingsPage
          locale={locale}
          snapshot={languageSettings}
          onWrite={onLanguageWrite ?? (() => undefined)}
          fastGeneration={fastGenerationSettings}
          onFastGenerationWrite={onFastGenerationWrite}
          modelFiles={modelFilesBinding}
          providerProjection={providerSettings}
          onProviderIntent={onProviderIntent}
          providerRejection={providerRejection}
          providerBusy={providerBusy}
          providerBusyIntent={providerBusyIntent}
          onProviderCredentialClearerChange={onProviderCredentialClearerChange}
          retention={retention}
          mediaTools={mediaTools}
          recoveryMetadata={recoveryMetadata}
          retainedAssets={retainedAssets}
          perceptionHost={perceptionHost}
        />
      ) : pageRegistry.selected === "production" ? (
        <div className="h3-director">
          <div
            className="h3-director-tabs"
            role="tablist"
            aria-label={directorText.navigation}
            data-h3-director-function-tabs={
              SIDEBAR_EDITOR_UI_CONTRACT_V3.selectors.tabs
            }
          >
            {SIDEBAR_EDITOR_UI_CONTRACT_V3.productionFunctions.map((id) => (
              <button
                key={id}
                ref={(element) => {
                  directorTabs.current[id] = element;
                }}
                id={`h3-director-tab-${id}`}
                type="button"
                role="tab"
                aria-controls={`h3-director-panel-${id}`}
                aria-selected={directorSelection === id}
                tabIndex={directorFocus === id ? 0 : -1}
                data-h3-director-function={id}
                data-h3-focus-key={`director-function-${id}`}
                data-h3-plain
                onClick={() => activateDirectorFunction(id)}
                onKeyDown={(event) => onDirectorKeyDown(event, id)}
              >
                {directorText[id]}
              </button>
            ))}
          </div>
          <section
            id={`h3-director-panel-${directorSelection}`}
            className="h3-director-panel"
            role="tabpanel"
            aria-labelledby={`h3-director-tab-${directorSelection}`}
            data-h3-director-panel={directorSelection}
          >
            {directorSelection === "production_workbench" ? (
              <ProductionWorkbench
                locale={locale}
                state={productionState}
                contextWorkspaceHandle={contextWorkspaceHandle}
                onIntent={onProductionIntent ?? (() => undefined)}
                generationControls={generationControls}
                proposalRows={productionProposalRows}
                proposalCapacity={productionProposalCapacity}
                onProposalRead={onProductionProposalRead}
                onProposalClose={onProductionProposalClose}
                onProposalAction={onProductionProposalAction}
                mediaPreview={productionMediaPreview}
                onMediaPreview={onProductionMediaPreview}
                onMediaPreviewClose={onProductionMediaPreviewClose}
                filmDownload={productionFilmDownload}
                onFilmDownload={onProductionFilmDownload}
                retainedAssets={retainedAssets}
                projectFile={projectFile}
                retention={retention}
                destination={appMode?.productionDestination}
                accumulationNotice={productionAccumulationNotice}
                onNewProject={appMode?.onNewProject}
                planning={nle?.planning}
                videoSources={namedMediaSources(appMode, text).filter(
                  (source) => source.kind === "video",
                )}
              />
            ) : (
              <>
                {/*  (one NLE): editing happens only in the full editor; this tab keeps the
                    launcher and a read-only summary with the workspace lifecycle actions. */}
                <NleProjectSummary
                  launcher={
                    nle !== undefined ? (
                      <NleLauncher
                        locale={locale}
                        surface={nle.surface}
                        supported={nle.supported}
                        onOpen={nle.onOpen}
                      />
                    ) : undefined
                  }
                  locale={locale}
                  authoring={authoringState}
                  projectFile={projectFile}
                  contextAvailable={
                    nle?.planning?.contextAvailable ??
                    contextWorkspaceHandle !== undefined
                  }
                  overlayOpen={
                    nle !== undefined &&
                    (nle.surface.status === "opening" ||
                      nle.surface.status === "expanded" ||
                      nle.surface.status === "closing")
                  }
                  onStart={() => {
                    if (nle?.onStartAuthoring !== undefined)
                      nle.onStartAuthoring();
                    else
                      void onAuthoringIntent?.({
                        action: "create_authoring_workspace",
                      });
                  }}
                  onIntent={(intent) => void onAuthoringIntent?.(intent)}
                />
              </>
            )}
          </section>
        </div>
      ) : pageRegistry.selected === "context" ? (
        <div className="h3-context-body">
          {/*  (boards 03 and 04): one status card: the state chip, its sentence, the actions on
              the state at the right, and the run record inside it. */}
          <section
            className="h3-status-card"
            data-status={state.status}
            aria-label={text.statusAria}
          >
            <div className="h3-status-head">
              <span
                className={`h3-nle-chip h3-context-status h3-context-status--${state.status}`}
                data-tone={statusTone}
                role={statusRole}
                aria-live="polite"
              >
                {statusLabel}
              </span>
              <p className="h3-text h3-status-sentence">{statusText}</p>
              {/* Availability is independent of the body branch below: a staged backend workspace
                  must not remove the setup-return action. */}
              {diagnosticsVisible || setupReturnAvailable ? (
                <div className="h3-status-actions">
                  {diagnosticsVisible ? (
                    <button
                      type="button"
                      className="h3-status-copy"
                      title={text.managedDiagnostics.tooltip}
                      onClick={() => void copyDiagnostics()}
                    >
                      {text.managedDiagnostics.action}
                    </button>
                  ) : null}
                  {setupReturnAvailable ? (
                    <button
                      type="button"
                      data-h3-focus-key="edit-app-mode-setup"
                      onClick={onEditAppModeSetup}
                    >
                      {text.editAppModeSetup}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            {state.status === "projected" &&
            !state.projection.native_queue_ready ? (
              <p
                className="h3-hint h3-status-note"
                data-native-readiness="unqualified"
              >
                {text.nativeInputUnqualified}
              </p>
            ) : null}
            {diagnosticsVisible ? (
              <div className="h3-context-diagnostics">
                {diagnosticsStatus !== undefined ? (
                  <p role="status">
                    {text.managedDiagnostics[diagnosticsStatus]}
                  </p>
                ) : null}
                {diagnosticsFallback !== undefined ? (
                  <label className="h3-field-row" data-h3-row="stack">
                    <span>{text.managedDiagnostics.fallbackLabel}</span>
                    <textarea
                      aria-label={text.managedDiagnostics.fallbackLabel}
                      readOnly
                      value={diagnosticsFallback}
                    />
                  </label>
                ) : null}
              </div>
            ) : null}
            {transactionTransparency !== undefined &&
            onTransactionIntent !== undefined ? (
              <TransactionTransparencyPanel
                projection={transactionTransparency}
                locale={locale}
                onAction={onTransactionIntent}
              />
            ) : null}
          </section>
          {workspaceState?.status === "error" && state.status !== "error" ? (
            <Notice tone="danger" className="h3-context-error" role="alert">
              <p>
                {text.actionFailed}: {workspaceState.reason}
              </p>
            </Notice>
          ) : null}
          {workspaceProjection?.lifecycle === "stale" ? (
            <Notice tone="warn" className="h3-context-workspace-notice">
              {text.workspaceStale}
            </Notice>
          ) : null}
          {pageRegistry.selected === "context" &&
          semanticProposalReview !== undefined &&
          onSemanticProposalOpen !== undefined &&
          onSemanticProposalClose !== undefined &&
          onSemanticProposalAction !== undefined ? (
            <SemanticProposalReview
              state={semanticProposalReview}
              locale={locale}
              onOpen={onSemanticProposalOpen}
              onClose={onSemanticProposalClose}
              onAction={onSemanticProposalAction}
            />
          ) : null}
          {state.status === "error" ? (
            // IMPORTANT: a host reader takes each message of this notice as a `p` and presses the
            // recovery button inside it; keep both inside `.h3-context-error`.
            <Notice tone="danger" className="h3-context-error" role="alert">
              <p>{errorMessage}</p>
              {refusalMessage !== undefined ? <p>{refusalMessage}</p> : null}
              <div className="h3-button-row">
                {state.recovery === "retry_output_verification" ? (
                  <>
                    <button
                      type="button"
                      data-h3-focus-key="error-recovery"
                      onClick={onRetryOutputVerification ?? (() => undefined)}
                    >
                      {text.retryOutputVerification}
                    </button>
                    {state.existingGraph === true ? (
                      <button type="button" onClick={onChooseNative}>
                        {text.useNativeNodes}
                      </button>
                    ) : null}
                  </>
                ) : state.recovery === "use_native" ? (
                  <button
                    type="button"
                    data-h3-focus-key="error-recovery"
                    onClick={onChooseNative}
                  >
                    {text.useNativeNodes}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      data-h3-focus-key="error-recovery"
                      onClick={onRetry ?? (() => undefined)}
                    >
                      {text.retry}
                    </button>
                    {onEditAppModeSetup !== undefined ? (
                      <>
                        {/* IMPORTANT: host journeys address both setup-return controls by this key;
                            dropping it hides ordinary Start recovery when Retry is also available. */}
                        <button
                          type="button"
                          data-h3-focus-key="edit-app-mode-setup"
                          onClick={onEditAppModeSetup}
                        >
                          {text.editAppModeSetup}
                        </button>
                      </>
                    ) : null}
                    {state.existingGraph === true ? (
                      <button type="button" onClick={onChooseNative}>
                        {text.useNativeNodes}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            </Notice>
          ) : stageWorkspace !== undefined ? (
            <SidebarStages
              projection={stageWorkspace.projection}
              locale={locale}
              busy={
                workspaceState?.status === "loading" ||
                workspaceState?.status === "error"
              }
              onAction={stageWorkspace.onAction}
              onClientFailure={onWorkspaceFailure ?? (() => undefined)}
              draft={workspaceDraft}
              onDraftChange={onWorkspaceDraftChange}
              assistedAuthorized={
                providerSettings?.assisted_authoring
                  .authorized_for_this_action === true
              }
              assistedProposal={assistedProposal}
              assistedBusy={assistedBusy}
              assistedFailure={assistedFailure}
              assistedShortfall={assistedShortfall}
            />
          ) : state.status === "projected" ? (
            <div
              className="h3-context-summary"
              aria-label={text.projectionSummary}
            >
              <p>{text.exportReady}</p>
              <dl>
                <div>
                  <dt>{text.task}</dt>
                  <dd>{state.projection.task_mode}</dd>
                </div>
                <div>
                  <dt>{text.profile}</dt>
                  <dd>{state.projection.profile}</dd>
                </div>
                <div>
                  <dt>{text.scope}</dt>
                  <dd>{state.projection.product_scope}</dd>
                </div>
                <div>
                  <dt>{text.bindings}</dt>
                  <dd>{state.projection.bindings.length}</dd>
                </div>
              </dl>
            </div>
          ) : state.status === "editing_setup" ? (
            <AppModeEntry
              locale={locale}
              appMode={appMode}
              state={state}
              onChooseNative={onChooseNative}
              onCancel={appMode?.onCancel}
              onCancelEdit={onCancelAppModeSetup}
              onRetry={onRetry}
              draft={appModeDraft}
              onDraftChange={onAppModeDraftChange}
            />
          ) : (
            <AppModeEntry
              locale={locale}
              appMode={appMode}
              state={state}
              onChooseNative={onChooseNative}
              onCancel={appMode?.onCancel}
              onRetry={onRetry}
              draft={appModeDraft}
              onDraftChange={onAppModeDraftChange}
            />
          )}
        </div>
      ) : null}
    </section>
  );
}
