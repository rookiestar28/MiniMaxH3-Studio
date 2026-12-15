import {
  H3_FAST_GENERATION_SETTING_ID,
  H3_NORMAL_STEPS_SETTING_ID,
} from "../host/fastGenerationSettings";
import {
  GENERATION_STEPS_MAX,
  GENERATION_STEPS_MIN,
  type GenerationStepsChange,
  type GenerationStepsSnapshot,
} from "../host/generationSteps";
import type { LanguageSettingSnapshot } from "../host/languageSettings";
import type {
  ProviderIntent,
  ProviderIntentPayload,
  ProviderIntentResult,
  ProviderSettingsProjection,
} from "../contracts/providerSettingsCodec";
import { ProviderSettingsSection } from "./ProviderSettingsSection";
import {
  ModelFilesSection,
  modelFilesCopy,
  type ModelFilesBinding,
} from "./ModelFilesSection";
import type { Locale } from "../i18n/catalog";
import {
  H3_LANGUAGE_SETTING_ID,
  type LocalePreference,
} from "../i18n/localeStore";
import type { SidebarRetention } from "../state/sidebarRetention";
import type { MediaToolsBinding } from "../state/mediaRuntimeState";
import { MediaToolsCard } from "./MediaToolsCard";
import { WorkspaceStateSection } from "./WorkspaceStateSection";
import type { WorkspaceStateBinding } from "../lifecycle/workspaceStateSession";
import type { RetainedAssetsBinding } from "../lifecycle/retainedAssetsSession";
import { RetainedAssetsSection } from "./RetainedAssetsSection";
import { PerceptionHostStatus } from "./PerceptionHostStatus";
import type { PerceptionHostBinding } from "../state/perceptionHostState";

const copy = {
  en: {
    title: "Settings",
    description:
      "Presentation preferences use the supported ComfyUI setting store and do not alter prompts or workflows.",
    language: "Language",
    auto: "Automatic (ComfyUI locale)",
    en: "English",
    "zh-TW": "正體中文",
    "zh-CN": "简体中文",
    pending: "Saving language preference.",
    invalid: "The stored language value is invalid.",
    unavailable: "The supported settings storage is unavailable.",
    failed: "The language preference was not committed.",
    fastGeneration: "Fast generation",
    fastGenerationHint:
      "Uses the template's Lightning LoRA to generate in fewer steps. When it is unavailable, a run uses normal mode.",
    fastSteps: "Normal-mode steps",
    fastPending: "Saving the fast generation setting.",
    fastFailed: "The fast generation setting was not committed.",
  },
  "zh-TW": {
    title: "設定",
    description:
      "顯示偏好使用受支援的 ComfyUI 設定儲存，不會修改提示詞或工作流程。",
    language: "語言",
    auto: "自動（ComfyUI 語系）",
    en: "English",
    "zh-TW": "正體中文",
    "zh-CN": "简体中文",
    pending: "正在儲存語言偏好。",
    invalid: "已儲存的語言值無效。",
    unavailable: "受支援的設定儲存目前不可用。",
    failed: "語言偏好未完成寫入。",
    fastGeneration: "快速生成",
    fastGenerationHint:
      "使用模板的 Lightning LoRA，以較少步數生成；無法使用時，該次執行改用一般模式。",
    fastSteps: "一般模式步數",
    fastPending: "正在儲存快速生成設定。",
    fastFailed: "快速生成設定未完成寫入。",
  },
  "zh-CN": {
    title: "设置",
    description:
      "显示偏好使用受支持的 ComfyUI 设置存储，不会修改提示词或工作流。",
    language: "语言",
    auto: "自动（ComfyUI 语言）",
    en: "English",
    "zh-TW": "正體中文",
    "zh-CN": "简体中文",
    pending: "正在保存语言偏好。",
    invalid: "已保存的语言值无效。",
    unavailable: "受支持的设置存储当前不可用。",
    failed: "语言偏好未完成写入。",
    fastGeneration: "快速生成",
    fastGenerationHint:
      "使用模板的 Lightning LoRA，以较少步数生成；无法使用时，该次运行改用普通模式。",
    fastSteps: "普通模式步数",
    fastPending: "正在保存快速生成设置。",
    fastFailed: "快速生成设置未完成写入。",
  },
} as const;

const NORMAL_STEP_CHOICES = Array.from(
  { length: GENERATION_STEPS_MAX - GENERATION_STEPS_MIN + 1 },
  (_, index) => GENERATION_STEPS_MIN + index,
);

export function SettingsPage({
  locale,
  snapshot,
  onWrite,
  providerProjection,
  onProviderIntent,
  providerRejection,
  providerBusy,
  providerBusyIntent,
  onProviderCredentialClearerChange,
  retention,
  mediaTools,
  recoveryMetadata,
  retainedAssets,
  perceptionHost,
  fastGeneration,
  onFastGenerationWrite,
  modelFiles,
}: {
  locale: Locale;
  snapshot: LanguageSettingSnapshot;
  onWrite(value: LocalePreference): void | Promise<boolean>;
  /** absent until the host settings seam answers; the control renders nothing without it. */
  fastGeneration?: GenerationStepsSnapshot;
  onFastGenerationWrite?(
    change: GenerationStepsChange,
  ): void | Promise<boolean>;
  /** The user's chosen model files; absent, the page shows no Models group. */
  modelFiles?: ModelFilesBinding;
  /** absent until the host seam answers; the section renders nothing. */
  providerProjection?: ProviderSettingsProjection;
  onProviderIntent?(
    intent: ProviderIntent,
    payload?: ProviderIntentPayload,
  ): void | Promise<ProviderIntentResult | void>;
  providerRejection?: string;
  providerBusy?: boolean;
  providerBusyIntent?: ProviderIntent;
  onProviderCredentialClearerChange?(clearer: (() => void) | undefined): void;
  /** section expansion only; nothing credential-bearing is retained. */
  retention?: SidebarRetention;
  /** the shared Media tools status and setup; absent when rendered on its own. */
  mediaTools?: MediaToolsBinding;
  recoveryMetadata?: WorkspaceStateBinding;
  retainedAssets?: RetainedAssetsBinding;
  perceptionHost?: PerceptionHostBinding;
}) {
  const text = copy[locale];
  const disabled =
    snapshot.pending || snapshot.status === "setting_storage_unavailable";
  const status = snapshot.pending
    ? text.pending
    : snapshot.status === "setting_value_invalid"
      ? text.invalid
      : snapshot.status === "setting_storage_unavailable"
        ? text.unavailable
        : snapshot.status === "write_failed"
          ? text.failed
          : undefined;
  const fastDisabled =
    fastGeneration === undefined ||
    fastGeneration.pending ||
    fastGeneration.status === "setting_storage_unavailable";
  const fastStatus =
    fastGeneration === undefined
      ? undefined
      : fastGeneration.pending
        ? text.fastPending
        : fastGeneration.status === "setting_storage_unavailable"
          ? text.unavailable
          : fastGeneration.status === "write_failed"
            ? text.fastFailed
            : undefined;
  return (
    <section className="h3s-p" aria-labelledby="h3-settings-title">
      <h2 id="h3-settings-title" className="h3ta">
        {text.title}
      </h2>
      <p className="h3ds">{text.description}</p>
      {/* Board 07: the page's own settings are one card of rows; their write states follow it. */}
      <div className="h3s-general">
        <div className="h3s-r" data-setting-id={H3_LANGUAGE_SETTING_ID}>
          <label htmlFor="h3-language-setting">{text.language}</label>
          <select
            id="h3-language-setting"
            data-h3-focus-key="settings-language"
            value={snapshot.value ?? ""}
            disabled={disabled}
            aria-invalid={
              snapshot.status === "setting_value_invalid" || undefined
            }
            onChange={(event) =>
              onWrite(event.currentTarget.value as LocalePreference)
            }
          >
            {snapshot.value === undefined ? <option value="">—</option> : null}
            {(["auto", "en", "zh-TW", "zh-CN"] as const).map((value) => (
              <option key={value} value={value}>
                {text[value]}
              </option>
            ))}
          </select>
        </div>
        {fastGeneration !== undefined ? (
          <>
            <div
              className="h3s-r h3s-setting"
              data-setting-id={H3_FAST_GENERATION_SETTING_ID}
            >
              <div className="h3s-setting-text">
                <label htmlFor="h3-fast-generation-setting">
                  {text.fastGeneration}
                </label>
                <span id="h3-fast-generation-hint" className="h3ds">
                  {text.fastGenerationHint}
                </span>
              </div>
              <input
                id="h3-fast-generation-setting"
                type="checkbox"
                role="switch"
                data-h3-focus-key="settings-fast-generation"
                checked={fastGeneration.enabled}
                disabled={fastDisabled}
                aria-describedby="h3-fast-generation-hint"
                onChange={() =>
                  onFastGenerationWrite?.({ enabled: !fastGeneration.enabled })
                }
              />
            </div>
            <div className="h3s-r" data-setting-id={H3_NORMAL_STEPS_SETTING_ID}>
              <label htmlFor="h3-normal-steps">{text.fastSteps}</label>
              <select
                id="h3-normal-steps"
                data-h3-focus-key="settings-normal-steps"
                value={String(fastGeneration.stepSettings.normalSteps)}
                disabled={fastDisabled}
                onChange={(event) =>
                  onFastGenerationWrite?.({
                    normalSteps: Number(event.currentTarget.value),
                  })
                }
              >
                {NORMAL_STEP_CHOICES.map((value) => (
                  <option key={value} value={String(value)}>
                    {value}
                  </option>
                ))}
              </select>
            </div>
          </>
        ) : null}
      </div>
      {status !== undefined ? (
        <p role="status" aria-live="polite">
          {status}
        </p>
      ) : null}
      {fastStatus !== undefined ? (
        <p role="status" aria-live="polite">
          {fastStatus}
        </p>
      ) : null}
      {modelFiles !== undefined ? (
        <ModelFilesSection
          locale={locale}
          binding={modelFiles}
          fastGenerationEnabled={fastGeneration?.enabled ?? true}
          steps={
            fastGeneration === undefined
              ? undefined
              : {
                  values: fastGeneration.stepSettings.lightningSteps,
                  disabled: fastDisabled,
                  onWrite: (family, value) =>
                    onFastGenerationWrite?.({
                      lightningSteps: { family, value },
                    }),
                }
          }
        />
      ) : null}
      {mediaTools !== undefined ? (
        <MediaToolsCard
          placement="settings"
          binding={mediaTools}
          locale={locale}
        />
      ) : null}
      {recoveryMetadata !== undefined ? (
        <WorkspaceStateSection locale={locale} binding={recoveryMetadata} />
      ) : null}
      {retainedAssets !== undefined ? (
        <RetainedAssetsSection locale={locale} binding={retainedAssets} />
      ) : null}
      {perceptionHost !== undefined ? (
        <PerceptionHostStatus locale={locale} binding={perceptionHost} />
      ) : null}
      {/* provider selection lives in this page. There is no second
          settings surface, and this section is the only place it appears. */}
      <ProviderSettingsSection
        locale={locale}
        projection={providerProjection}
        onIntent={onProviderIntent ?? (() => undefined)}
        rejection={providerRejection}
        busy={providerBusy}
        busyIntent={providerBusyIntent}
        onCredentialClearerChange={onProviderCredentialClearerChange}
        retention={retention}
      />
    </section>
  );
}
