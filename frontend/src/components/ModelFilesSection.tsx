// The "Models" group of the Settings page: for every file a generation loads, the official one
// ("Automatic") or one entry of the host's own loader list.
import { Fragment } from "react";

import {
  GENERATION_STEPS_MAX,
  GENERATION_STEPS_MIN,
  loraStepFamily,
} from "../host/generationSteps";
import type { ModeFamily } from "../host/templateGraphTopology";
import type { ModelFileLists } from "../host/customAssetResolution";
import {
  CUSTOM_LORA_DEFAULT_STEPS,
  H3_MODEL_FILES_SETTING_ID,
  isLightningLoraSlot,
  type ModelFileChoice,
  type ModelFileSettingSnapshot,
} from "../host/modelFileSettings";
import type { MaterializationAssetRole } from "../host/officialAssetResolution";
import type { Locale } from "../i18n/catalog";

export type ModelFilesBinding = Readonly<{
  snapshot: ModelFileSettingSnapshot;
  /** A thunk, so the host's node definitions are scanned only while this page is shown. */
  lists(): ModelFileLists;
  onWrite(
    slot: MaterializationAssetRole,
    choice: ModelFileChoice,
  ): void | Promise<boolean>;
}>;

export const modelFilesCopy = {
  en: {
    title: "Models",
    hint: "Automatic uses the official file that ComfyUI has. To use your own model or LoRA, choose it from ComfyUI's list.",
    familyImage: "Text and frame modes",
    familyReference: "Reference mode",
    familyShared: "All modes",
    videoModel: "Video model",
    referenceModel: "Reference video model",
    lora: "Lightning LoRA",
    textEncoder: "Text encoder",
    videoVae: "Video VAE",
    audioVae: "Audio VAE",
    automatic: "Automatic (official names)",
    loraSteps: "Steps for this LoRA",
    loraStepsHint:
      "Use the step count this LoRA was made for. It is often part of the file name.",
    loraOffNote: "Fast generation is off, so this LoRA is not used.",
    notFoundOption: "{name} (not found)",
    missingModel:
      "ComfyUI no longer lists this file. Choose another file or Automatic before you generate.",
    missingLora:
      "ComfyUI no longer lists this file, so runs use normal mode. Choose another file or Automatic.",
    listUnavailable:
      "ComfyUI's file list could not be read, so the choices cannot be changed now.",
    pending: "Saving the model choice.",
    failed: "The model choice was not committed.",
    unavailable: "The supported settings storage is unavailable.",
  },
  "zh-TW": {
    title: "模型",
    hint: "「自動」會使用 ComfyUI 裡的官方檔案。要用自己的模型或 LoRA，從 ComfyUI 的清單選擇。",
    familyImage: "文字與首尾幀模式",
    familyReference: "參考模式",
    familyShared: "所有模式共用",
    videoModel: "影片模型",
    referenceModel: "參考影片模型",
    lora: "Lightning LoRA",
    textEncoder: "文字編碼器",
    videoVae: "影片 VAE",
    audioVae: "音訊 VAE",
    automatic: "自動（官方檔名）",
    loraSteps: "此 LoRA 的步數",
    loraStepsHint: "填這個 LoRA 設計的步數，通常寫在檔名裡。",
    loraOffNote: "快速生成已關閉，不會使用這個 LoRA。",
    notFoundOption: "{name}（找不到）",
    missingModel:
      "ComfyUI 的清單裡已經沒有這個檔案。請改選其他檔案或「自動」，才能生成。",
    missingLora:
      "ComfyUI 的清單裡已經沒有這個檔案，生成會改用一般模式。請改選其他檔案或「自動」。",
    listUnavailable: "無法讀取 ComfyUI 的檔案清單，目前不能變更選擇。",
    pending: "正在儲存模型選擇。",
    failed: "模型選擇未完成寫入。",
    unavailable: "受支援的設定儲存目前不可用。",
  },
  "zh-CN": {
    title: "模型",
    hint: "“自动”会使用 ComfyUI 里的官方文件。要用自己的模型或 LoRA，从 ComfyUI 的列表中选择。",
    familyImage: "文字与首尾帧模式",
    familyReference: "参考模式",
    familyShared: "所有模式共用",
    videoModel: "视频模型",
    referenceModel: "参考视频模型",
    lora: "Lightning LoRA",
    textEncoder: "文本编码器",
    videoVae: "视频 VAE",
    audioVae: "音频 VAE",
    automatic: "自动（官方文件名）",
    loraSteps: "此 LoRA 的步数",
    loraStepsHint: "填这个 LoRA 设计的步数，通常写在文件名里。",
    loraOffNote: "快速生成已关闭，不会使用这个 LoRA。",
    notFoundOption: "{name}（找不到）",
    missingModel:
      "ComfyUI 的列表里已经没有这个文件。请改选其他文件或“自动”，才能生成。",
    missingLora:
      "ComfyUI 的列表里已经没有这个文件，生成会改用普通模式。请改选其他文件或“自动”。",
    listUnavailable: "无法读取 ComfyUI 的文件列表，目前不能更改选择。",
    pending: "正在保存模型选择。",
    failed: "模型选择未完成写入。",
    unavailable: "受支持的设置存储当前不可用。",
  },
} as const;

/** The group step counts, shown with each Lightning LoRA row and written from there. */
export type LoraStepsBinding = Readonly<{
  values: Readonly<Record<ModeFamily, number>>;
  disabled: boolean;
  onWrite(family: ModeFamily, value: number): void | Promise<boolean>;
}>;

type RowLabel =
  | "videoModel"
  | "referenceModel"
  | "lora"
  | "textEncoder"
  | "videoVae"
  | "audioVae";

const GROUPS: readonly Readonly<{
  heading: "familyImage" | "familyReference" | "familyShared";
  rows: readonly (readonly [MaterializationAssetRole, RowLabel])[];
}>[] = [
  {
    heading: "familyImage",
    rows: [
      ["video_unet", "videoModel"],
      ["image_turbo_lora", "lora"],
    ],
  },
  {
    heading: "familyReference",
    rows: [
      ["reference_unet", "referenceModel"],
      ["reference_turbo_lora", "lora"],
    ],
  },
  {
    heading: "familyShared",
    rows: [
      ["text_encoder", "textEncoder"],
      ["video_vae", "videoVae"],
      ["audio_vae", "audioVae"],
    ],
  },
];

const STEP_CHOICES = Array.from(
  { length: GENERATION_STEPS_MAX - GENERATION_STEPS_MIN + 1 },
  (_, index) => GENERATION_STEPS_MIN + index,
);

export function ModelFilesSection({
  locale,
  binding,
  fastGenerationEnabled,
  steps,
}: {
  locale: Locale;
  binding: ModelFilesBinding;
  fastGenerationEnabled: boolean;
  steps?: LoraStepsBinding;
}) {
  const text = modelFilesCopy[locale];
  const { snapshot, onWrite } = binding;
  const lists = binding.lists();
  const disabled =
    snapshot.pending || snapshot.status === "setting_storage_unavailable";
  const status = snapshot.pending
    ? text.pending
    : snapshot.status === "setting_storage_unavailable"
      ? text.unavailable
      : snapshot.status === "write_failed"
        ? text.failed
        : undefined;
  const unreadable = GROUPS.some((group) =>
    group.rows.some(([slot]) => lists[slot] === undefined),
  );

  const row = (slot: MaterializationAssetRole, label: RowLabel) => {
    const choice = snapshot.choices[slot];
    const list = lists[slot];
    const lora = isLightningLoraSlot(slot);
    const chosen = choice.mode === "custom" ? choice.value : undefined;
    // The count stored with a chosen file from before the group counts. It is passed through
    // when the file changes and is no longer what this row's step field shows.
    const storedSteps =
      choice.mode === "custom" && choice.steps !== undefined
        ? choice.steps
        : CUSTOM_LORA_DEFAULT_STEPS;
    const family = loraStepFamily(slot);
    const missing =
      chosen !== undefined && list !== undefined && !list.includes(chosen);
    const id = `h3-model-${slot}`;
    return (
      // A fragment, not a wrapper: the rows of a group join only while they are siblings.
      <Fragment key={slot}>
        <div className="h3s-r" data-h3-model-slot={slot}>
          <label htmlFor={id}>{text[label]}</label>
          <select
            id={id}
            data-h3-focus-key={`settings-model-${slot}`}
            value={chosen ?? ""}
            disabled={
              disabled || list === undefined || (lora && steps?.disabled)
            }
            aria-invalid={missing || undefined}
            aria-describedby={missing ? `${id}-warning` : undefined}
            onChange={(event) => {
              const value = event.currentTarget.value;
              void onWrite(
                slot,
                value === ""
                  ? { mode: "automatic" }
                  : lora
                    ? { mode: "custom", value, steps: storedSteps }
                    : { mode: "custom", value },
              );
            }}
          >
            <option value="">{text.automatic}</option>
            {/* IMPORTANT: a stored file the list does not hold keeps its own option. Without it the
                select would show "Automatic" for a choice that is still custom. */}
            {chosen !== undefined && (list === undefined || missing) ? (
              <option value={chosen}>
                {missing
                  ? text.notFoundOption.replace("{name}", () => chosen)
                  : chosen}
              </option>
            ) : null}
            {list?.map((entry) => (
              <option key={entry} value={entry}>
                {entry}
              </option>
            ))}
          </select>
          {missing ? (
            <span id={`${id}-warning`} className="h3s-model-warn" role="status">
              {lora ? text.missingLora : text.missingModel}
            </span>
          ) : null}
          {lora && chosen !== undefined && !fastGenerationEnabled ? (
            <span className="h3ds">{text.loraOffNote}</span>
          ) : null}
        </div>
        {family !== undefined && steps !== undefined ? (
          <div className="h3s-r">
            <label htmlFor={`${id}-steps`}>{text.loraSteps}</label>
            <select
              id={`${id}-steps`}
              data-h3-focus-key={`settings-model-${slot}-steps`}
              value={String(steps.values[family])}
              disabled={disabled || steps.disabled}
              aria-describedby={`${id}-steps-hint`}
              onChange={(event) =>
                void steps.onWrite(family, Number(event.currentTarget.value))
              }
            >
              {STEP_CHOICES.map((value) => (
                <option key={value} value={String(value)}>
                  {value}
                </option>
              ))}
            </select>
            <span id={`${id}-steps-hint`} className="h3ds">
              {text.loraStepsHint}
            </span>
          </div>
        ) : null}
      </Fragment>
    );
  };

  return (
    <div
      className="h3s-models"
      role="group"
      aria-labelledby="h3-models-title"
      data-setting-id={H3_MODEL_FILES_SETTING_ID}
    >
      <h3 id="h3-models-title" className="h3ta">
        {text.title}
      </h3>
      <p className="h3ds">{text.hint}</p>
      {unreadable ? (
        <p role="status" aria-live="polite">
          {text.listUnavailable}
        </p>
      ) : null}
      {GROUPS.map((group) => (
        <div
          key={group.heading}
          role="group"
          aria-labelledby={`h3-models-${group.heading}`}
        >
          <h4 id={`h3-models-${group.heading}`}>{text[group.heading]}</h4>
          {group.rows.map(([slot, label]) => row(slot, label))}
        </div>
      ))}
      {status !== undefined ? (
        <p role="status" aria-live="polite">
          {status}
        </p>
      ) : null}
    </div>
  );
}
