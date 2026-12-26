// Every user-facing string of the generated transition, in the three shipped locales. One sentence
// stands for each state a run can be in: the run is shown outside its clip, so nothing else says
// where it stands.
import type { Locale } from "../../i18n/catalog";
import type {
  ClipTransitionEnding,
  ClipTransitionNotPlaced,
} from "../../state/clipTransitionState";

export type ClipTransitionRefusal =
  | "transition_track_locked"
  | "transition_clip_too_short"
  | "transition_clip_unsupported"
  | "transition_text_invalid"
  | "transition_source_limit"
  | "transition_timeline_full"
  | "transition_placement_unavailable"
  | "transition_host_unsupported"
  | "transition_output_refused"
  | "transition_superseded"
  | "transition_over"
  | "transition_stale";

type Copy = {
  heading: string;
  button: string;
  movement: string;
  whipPan: string;
  keepGoing: string;
  firstShows: string;
  secondShows: string;
  firstExample: string;
  secondExample: string;
  textLimit: string;
  cancel: string;
  placeIt: string;
  notes: {
    length: string;
    moves: string;
    removesTransition: string;
    removesFade: string;
    lockedTracks: string;
    size: string;
    softer: string;
    twoGenerations: string;
    oneVideo: string;
    givesUpOther: string;
  };
  states: {
    preparing: string;
    runningFirst: string;
    runningSecond: string;
    placing: string;
    placed: string;
    placedWeak: string;
    noRoom: string;
    notStarted: string;
  };
  // What became of keeping the video. Nothing is said when keeping is switched off.
  retained: { kept: string; full: string; unavailable: string };
  notPlaced: Record<ClipTransitionNotPlaced, string>;
  endings: Record<ClipTransitionEnding, string>;
  refusals: Record<ClipTransitionRefusal, string>;
};

export const clipTransitionCopy: Record<Locale, Copy> = {
  en: {
    heading: "Generated transition",
    button: "Generate a transition",
    movement: "Movement",
    whipPan: "Whip pan",
    keepGoing: "Keep going",
    firstShows: "First clip shows",
    secondShows: "Second clip shows",
    firstExample: "For example: a woman walking along a beach",
    secondExample: "For example: a night market with red lanterns",
    textLimit: "One line, 3 to 120 characters, without < or >.",
    cancel: "Cancel",
    placeIt: "Place it",
    notes: {
      length: "The transition is 80 frames (3.33 seconds) long.",
      moves:
        "Everything after the cut moves 3.33 seconds later, on every unlocked track.",
      removesTransition: "The second clip's dissolve or wipe is removed.",
      removesFade: "The sound fade at this cut is removed.",
      lockedTracks:
        "Locked tracks have clips after this cut. They do not move.",
      size: "It is generated at {width} × {height}.",
      softer:
        "It is generated at {width} × {height} and enlarged, so it may look softer than the clips.",
      twoGenerations:
        "If the first try does not connect, it is generated a second time.",
      oneVideo: "It adds one video to the list.",
      givesUpOther:
        "Another transition is still running or waiting to be placed. Starting this one gives it up.",
    },
    states: {
      preparing: "Preparing the two clips…",
      runningFirst:
        "Waiting in the queue or generating. To stop it, use ComfyUI's queue.",
      runningSecond:
        "The first try did not connect. Trying once more. Stopping it in ComfyUI's queue places the first one.",
      placing: "Placing the transition…",
      placed: "The transition is on the timeline.",
      placedWeak:
        "The transition is on the timeline, but the move does not connect well. Undo removes it.",
      noRoom:
        "The transition is made, but the video list is full, so it cannot be placed in this project. Its file is in ComfyUI's output folder.",
      notStarted: "The new transition was not started.",
    },
    retained: {
      kept: "Kept with your verified media.",
      full: "Kept media is full, so this video was not kept.",
      unavailable: "This video could not be kept.",
    },
    notPlaced: {
      cut_changed:
        "The transition is made but not placed: the two clips changed while it was generated. The video is in the list.",
      timeline_full:
        "The transition is made but not placed: the timeline has no room for 80 more frames. The video is in the list.",
      placement_unavailable:
        "The transition is made but not placed: the clips after the cut cannot be moved here. The video is in the list.",
    },
    endings: {
      cancelled: "Cancelled. Nothing was generated.",
      queue_rejected: "ComfyUI refused the job. Nothing was generated.",
      submission_unknown:
        "It is not known whether ComfyUI took the job. Look at ComfyUI's queue before you try again.",
      generation_failed: "The generation failed or was stopped.",
      output_missing: "The generation ended without a video.",
      history_unavailable: "ComfyUI's history could not be read.",
      files_changed:
        "The model files changed before the job was queued. Try again.",
      files_missing:
        "A model file this transition needs was not found. Check Settings > Models.",
      unreachable: "The server did not answer. Try again.",
      prompt_refused: "The job for this transition could not be built.",
      superseded: "A newer transition replaced this one.",
      life_over: "This transition took too long and was given up.",
      refused: "The transition was refused.",
    },
    refusals: {
      transition_track_locked: "The track is locked.",
      transition_clip_too_short:
        "Each clip needs at least 39 frames (1.625 seconds) at the cut.",
      transition_clip_unsupported:
        "The two clips must look the same: same size, square pixels, normal speed, no rotation or crop, and the same position, opacity, blend and effect.",
      transition_text_invalid:
        "Describe each clip in one line of 3 to 120 characters, without < or >.",
      transition_source_limit:
        "There is no room for one more video in this project.",
      transition_timeline_full: "The timeline cannot take 80 more frames.",
      transition_placement_unavailable:
        "The clips after the cut cannot be moved here.",
      transition_host_unsupported:
        "This ComfyUI cannot pin both ends of a generation.",
      transition_output_refused: "The generated file was not accepted.",
      transition_superseded: "A newer transition replaced this one.",
      transition_over: "This transition has ended.",
      transition_stale: "This transition is no longer open.",
    },
  },
  "zh-TW": {
    heading: "生成轉場",
    button: "生成轉場",
    movement: "運鏡",
    whipPan: "甩鏡",
    keepGoing: "延續動作",
    firstShows: "第一個片段的畫面",
    secondShows: "第二個片段的畫面",
    firstExample: "例如：一位女子沿著海灘行走",
    secondExample: "例如：掛著紅燈籠的夜市",
    textLimit: "一行，3 到 120 個字元，不可含 < 或 >。",
    cancel: "取消",
    placeIt: "放上時間軸",
    notes: {
      length: "轉場長度為 80 個影格（3.33 秒）。",
      moves: "接點之後的內容，在每一條未鎖定的軌道上都會往後移 3.33 秒。",
      removesTransition: "第二個片段的交叉溶解或擦入轉場會被移除。",
      removesFade: "此接點的聲音淡入淡出會被移除。",
      lockedTracks: "鎖定的軌道在此接點之後有片段，它們不會移動。",
      size: "以 {width} × {height} 生成。",
      softer: "以 {width} × {height} 生成後放大，畫面可能比原片段柔和。",
      twoGenerations: "第一次銜接不上時，會再生成一次。",
      oneVideo: "影片清單會多一部影片。",
      givesUpOther: "另一個轉場仍在執行或等待放置。開始這一個會放棄它。",
    },
    states: {
      preparing: "正在準備兩個片段…",
      runningFirst: "排隊中或生成中。要停止請使用 ComfyUI 的佇列。",
      runningSecond:
        "第一次沒有銜接上，再試一次。若在 ComfyUI 的佇列中停止，會放上第一次的結果。",
      placing: "正在放置轉場…",
      placed: "轉場已放到時間軸上。",
      placedWeak: "轉場已放到時間軸上，但運鏡銜接得不好。可用復原移除。",
      noRoom:
        "轉場已生成，但影片清單已滿，因此無法放進這個專案。它的檔案在 ComfyUI 的 output 資料夾。",
      notStarted: "新的轉場沒有開始。",
    },
    retained: {
      kept: "已與你的已驗證媒體一起保留。",
      full: "保留媒體的空間已滿，這段影片沒有保留。",
      unavailable: "這段影片無法保留。",
    },
    notPlaced: {
      cut_changed:
        "轉場已生成但未放置：生成期間這兩個片段有了變動。影片已在清單中。",
      timeline_full:
        "轉場已生成但未放置：時間軸容不下再多 80 個影格。影片已在清單中。",
      placement_unavailable:
        "轉場已生成但未放置：此處無法移動接點之後的片段。影片已在清單中。",
    },
    endings: {
      cancelled: "已取消，沒有生成任何內容。",
      queue_rejected: "ComfyUI 拒絕了這個工作，沒有生成任何內容。",
      submission_unknown:
        "無法確定 ComfyUI 是否收到工作。重試前請先查看 ComfyUI 的佇列。",
      generation_failed: "生成失敗或已被停止。",
      output_missing: "生成結束了，但沒有影片。",
      history_unavailable: "無法讀取 ComfyUI 的歷史紀錄。",
      files_changed: "排入佇列前模型檔案有變動，請再試一次。",
      files_missing: "找不到這個轉場需要的模型檔。請檢查「設定 > 模型」。",
      unreachable: "伺服器沒有回應。請再試一次。",
      prompt_refused: "無法組出這個轉場的生成工作。",
      superseded: "較新的轉場已取代這一個。",
      life_over: "這個轉場耗時過長，已放棄。",
      refused: "轉場被拒絕。",
    },
    refusals: {
      transition_track_locked: "軌道已鎖定。",
      transition_clip_too_short:
        "接點兩側的片段各需至少 39 個影格（1.625 秒）。",
      transition_clip_unsupported:
        "兩個片段的外觀必須一致：尺寸相同、方形像素、正常速度、沒有旋轉或裁切，且位置、不透明度、混合與效果相同。",
      transition_text_invalid:
        "每個片段請用一行 3 到 120 個字元描述，不可含 < 或 >。",
      transition_source_limit: "這個專案無法再加入影片。",
      transition_timeline_full: "時間軸容不下再多 80 個影格。",
      transition_placement_unavailable: "此處無法移動接點之後的片段。",
      transition_host_unsupported: "這個 ComfyUI 無法固定生成的頭尾兩端。",
      transition_output_refused: "生成的檔案未被接受。",
      transition_superseded: "較新的轉場已取代這一個。",
      transition_over: "這個轉場已結束。",
      transition_stale: "這個轉場已經失效。",
    },
  },
  "zh-CN": {
    heading: "生成转场",
    button: "生成转场",
    movement: "运镜",
    whipPan: "甩镜",
    keepGoing: "延续动作",
    firstShows: "第一个片段的画面",
    secondShows: "第二个片段的画面",
    firstExample: "例如：一位女子沿着海滩行走",
    secondExample: "例如：挂着红灯笼的夜市",
    textLimit: "一行，3 到 120 个字符，不能含 < 或 >。",
    cancel: "取消",
    placeIt: "放到时间线",
    notes: {
      length: "转场时长为 80 帧（3.33 秒）。",
      moves: "接点之后的内容，在每条未锁定的轨道上都会后移 3.33 秒。",
      removesTransition: "第二个片段的交叉溶解或擦入转场会被移除。",
      removesFade: "此接点处的声音淡入淡出会被移除。",
      lockedTracks: "锁定的轨道在此接点之后有片段，它们不会移动。",
      size: "以 {width} × {height} 生成。",
      softer: "以 {width} × {height} 生成后放大，画面可能比原片段柔和。",
      twoGenerations: "第一次衔接不上时，会再生成一次。",
      oneVideo: "视频列表会增加一个视频。",
      givesUpOther: "另一个转场仍在运行或等待放置。开始这一个会放弃它。",
    },
    states: {
      preparing: "正在准备两个片段…",
      runningFirst: "排队中或生成中。要停止请使用 ComfyUI 的队列。",
      runningSecond:
        "第一次没有衔接上，再试一次。若在 ComfyUI 的队列中停止，会放上第一次的结果。",
      placing: "正在放置转场…",
      placed: "转场已放到时间线上。",
      placedWeak: "转场已放到时间线上，但运镜衔接得不好。可用撤销移除。",
      noRoom:
        "转场已生成，但视频列表已满，因此无法放进这个项目。它的文件在 ComfyUI 的 output 文件夹。",
      notStarted: "新的转场没有开始。",
    },
    retained: {
      kept: "已与你的已验证媒体一起保留。",
      full: "保留媒体的空间已满，这段视频没有保留。",
      unavailable: "这段视频无法保留。",
    },
    notPlaced: {
      cut_changed:
        "转场已生成但未放置：生成期间这两个片段发生了变化。视频已在列表中。",
      timeline_full:
        "转场已生成但未放置：时间线容不下再多 80 帧。视频已在列表中。",
      placement_unavailable:
        "转场已生成但未放置：此处无法移动接点之后的片段。视频已在列表中。",
    },
    endings: {
      cancelled: "已取消，没有生成任何内容。",
      queue_rejected: "ComfyUI 拒绝了这个任务，没有生成任何内容。",
      submission_unknown:
        "无法确定 ComfyUI 是否收到任务。重试前请先查看 ComfyUI 的队列。",
      generation_failed: "生成失败或已被停止。",
      output_missing: "生成结束了，但没有视频。",
      history_unavailable: "无法读取 ComfyUI 的历史记录。",
      files_changed: "排入队列前模型文件发生了变化，请再试一次。",
      files_missing: "找不到这个转场需要的模型文件。请检查“设置 > 模型”。",
      unreachable: "服务器没有响应。请再试一次。",
      prompt_refused: "无法构建这个转场的生成任务。",
      superseded: "较新的转场已取代这一个。",
      life_over: "这个转场耗时过长，已放弃。",
      refused: "转场被拒绝。",
    },
    refusals: {
      transition_track_locked: "轨道已锁定。",
      transition_clip_too_short: "接点两侧的片段各需至少 39 帧（1.625 秒）。",
      transition_clip_unsupported:
        "两个片段的外观必须一致：尺寸相同、方形像素、正常速度、没有旋转或裁切，且位置、不透明度、混合与效果相同。",
      transition_text_invalid:
        "每个片段请用一行 3 到 120 个字符描述，不能含 < 或 >。",
      transition_source_limit: "这个项目无法再加入视频。",
      transition_timeline_full: "时间线容不下再多 80 帧。",
      transition_placement_unavailable: "此处无法移动接点之后的片段。",
      transition_host_unsupported: "这个 ComfyUI 无法固定生成的首尾两端。",
      transition_output_refused: "生成的文件未被接受。",
      transition_superseded: "较新的转场已取代这一个。",
      transition_over: "这个转场已结束。",
      transition_stale: "这个转场已经失效。",
    },
  },
};
