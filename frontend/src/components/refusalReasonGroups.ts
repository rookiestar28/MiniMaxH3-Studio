// The copy groups of a refused editor request ( D6): each code of the refusal vocabulary
// belongs to exactly one group and each group has one sentence per locale, so a code can never
// exist without a sentence. `other` keeps the existing fallback sentence of each locale.

export type RefusalGroup =
  "media" | "large" | "busy" | "stale" | "gone" | "other";

export const REFUSAL_GROUP_CODES: Readonly<
  Record<RefusalGroup, readonly string[]>
> = {
  media: [
    "facts_bounds",
    "invalid_facts",
    "kind_duration",
    "kind_mismatch",
    "missing_duration",
    "output_unsupported",
    "preview_source_unsupported",
    "reference_codec_unsupported",
    "reference_colour_unsupported",
    "reference_container_unsupported",
    "reference_conversion_failed",
    "source_facts_mismatch",
    "source_unsupported",
    "timed_duration",
    "video_facts_invalid",
    "video_facts_unavailable",
    "video_facts_unsupported",
  ],
  large: [
    "capacity",
    "capacity_aggregate",
    "capacity_audio_total",
    "capacity_image",
    "capacity_paired_audio",
    "capacity_standalone_audio",
    "capacity_video",
    "image_capacity",
    "invalid_capacity",
    "preview_source_too_long",
    "reference_copy_too_large",
    "reference_too_long",
    "resource_limit",
    "source_count_exceeded",
  ],
  busy: [
    "adapter_unavailable",
    "cancelled",
    "image_copy_busy",
    "preview_deadline",
    "reference_conversion_required",
    "source_cancelled",
    "source_capture_busy",
    "source_timeout",
    "source_unavailable",
    "timed_out",
    "timeline_initialization_busy",
    "workspace_busy",
  ],
  stale: [
    "accepted_authority_mismatch",
    "associated_editor_mismatch",
    "authoring_profile_mismatch",
    "authoring_stale",
    "availability_producer_conflict",
    "destination_mismatch",
    "generation_mismatch",
    "initialization_currentness_conflict",
    "initialization_revision_conflict",
    "lineage_mismatch",
    "preview_authority_mismatch",
    "preview_stale",
    "production_owner_mismatch",
    "production_stale",
    "receipt_released",
    "registry_mismatch",
    "source_mismatch",
    "source_not_bound",
    "source_not_found",
    "source_replaced",
    "source_stale",
    "stale_availability",
    "stale_revision",
    "timeline_history_profile_mismatch",
    "timeline_request_mismatch",
    "unknown_audio",
    "unknown_source",
    "unknown_video",
  ],
  gone: [
    "associated_editor_gone",
    "authoring_gone",
    "context_unavailable",
    "production_gone",
    "store_closed",
    "timeline_history_unavailable",
    "workspace_capacity",
    "workspace_gone",
    "workspace_unavailable",
  ],
  other: [
    "artifact_not_ready",
    "audio_already_bound",
    "audio_editing_deferred",
    "authoring_seed_unavailable",
    "dirty_recovery_protected",
    "duplicate_fact",
    "duplicate_source",
    "font_glyph_unsupported",
    "font_manifest_changed",
    "generation_exhausted",
    "image_runtime_unavailable",
    "initialization_projection_invalid",
    "initialization_unavailable",
    "integer_bounds",
    "internal_invariant",
    "invalid_availability",
    "invalid_command",
    "invalid_fingerprint",
    "invalid_identifier",
    "invalid_integer",
    "invalid_intent",
    "invalid_kind",
    "invalid_receipt",
    "invalid_state",
    "legacy_prefix_bounds",
    "output_unknown",
    "preview_clip_unknown",
    "preview_request_invalid",
    "production_request_invalid",
    "refusal_unclassified",
    "relation_incomplete",
    "render_snapshot_unavailable",
    "render_sources_unavailable",
    "reorder_bounds",
    "request_invalid",
    "request_replay_mismatch",
    "revision_bounds",
    "soundtrack_already_included",
    "source_deadline_invalid",
    "source_id_invalid",
    "source_origin_unregistered",
    "source_release_failed",
    "timeline_history_already_bound",
    "timeline_snapshot_invalid",
    "unsupported_profile",
  ],
};

export type RefusalGroupCopy = Readonly<Record<RefusalGroup, string>>;

export const REFUSAL_GROUP_COPY: Readonly<
  Record<"en" | "zh-TW" | "zh-CN", RefusalGroupCopy>
> = {
  en: {
    media:
      "The editor cannot use one of the videos or images, so nothing was changed. Choose another file or convert it to a common format, then try again.",
    large:
      "That is more than the editor accepts, such as a file that is too long or too many files, so nothing was changed. Remove some files or use shorter ones, then try again.",
    busy: "The editor was busy or took too long, so nothing was changed. Try again in a moment.",
    stale:
      "The project changed since the editor last loaded it, so nothing was changed. Choose Refresh workspace and try again.",
    gone: "This editor session is closed or full, so nothing was changed. Reopen the editor to start a new one.",
    other:
      "The editor request did not complete. The last confirmed timeline is shown.",
  },
  "zh-TW": {
    media:
      "編輯器無法使用其中一個影片或圖片，因此沒有任何內容被更改。請改用其他檔案或先轉成常見格式，再試一次。",
    large:
      "這超出編輯器可接受的範圍，例如檔案太長或檔案太多，因此沒有任何內容被更改。請移除部分檔案或改用較短的檔案，再試一次。",
    busy: "編輯器忙碌中或花費的時間過長，因此沒有任何內容被更改。請稍候再試一次。",
    stale:
      "專案在編輯器上次載入後已變更，因此沒有任何內容被更改。請按「重新整理工作區」後再試一次。",
    gone: "此編輯器工作階段已關閉或已滿，因此沒有任何內容被更改。請重新開啟編輯器以開始新的工作階段。",
    other: "編輯器請求未完成。畫面顯示最後確認的時間軸。",
  },
  "zh-CN": {
    media:
      "编辑器无法使用其中一个视频或图片，因此没有任何内容被更改。请改用其他文件或先转换为常见格式，再试一次。",
    large:
      "这超出了编辑器可接受的范围，例如文件过长或文件过多，因此没有任何内容被更改。请移除部分文件或改用较短的文件，再试一次。",
    busy: "编辑器正忙或耗时过长，因此没有任何内容被更改。请稍候再试一次。",
    stale:
      "项目在编辑器上次加载后已变更，因此没有任何内容被更改。请点“刷新工作区”后再试一次。",
    gone: "此编辑器会话已关闭或已满，因此没有任何内容被更改。请重新打开编辑器以开始新的会话。",
    other: "编辑器请求未完成。当前显示的是最后确认的时间线。",
  },
};

// Every code of a group except `other` gets its group sentence; a code outside every group, and
// every `other` code, falls back to the table's own fallback sentence.
export function refusalGroupSentences(
  copy: RefusalGroupCopy,
): Record<string, string> {
  const sentences: Record<string, string> = {};
  for (const group of Object.keys(REFUSAL_GROUP_CODES) as RefusalGroup[]) {
    if (group === "other") continue;
    for (const code of REFUSAL_GROUP_CODES[group])
      sentences[code] = copy[group];
  }
  return sentences;
}
