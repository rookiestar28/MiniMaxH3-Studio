// Plain, localized wording for the machine codes the whole-video sequence, the clip editor and
// the Production import report. Codes stay on data attributes for diagnostics and tests.
//
// IMPORTANT (B-M1605-COPY-01): never interpolate a machine code, state token or internal
// identifier into visible copy. A code the tables below do not name falls back to its table's
// plain sentence rather than to the code: most of these fields are open-ended (HTTP statuses,
// contract rejection prefixes, client error codes), so a raw fallback would put engineering
// vocabulary in front of the user the first time a new code appears.

import type { Locale } from "../i18n/catalog";
import { sidebarCopy } from "../i18n/catalog";
import {
  REFUSAL_GROUP_COPY,
  refusalGroupSentences,
} from "./refusalReasonGroups";

type Table = Readonly<{
  fallback: string;
  codes: Readonly<Record<string, string>>;
}>;
type Tables = Readonly<{
  readiness: Table;
  recoveryStorage: Table;
  proposal: Table;
  planning: Table;
  sequence: Table;
  slot: Table;
  assemblyState: Table;
  assembly: Table;
  importRefusal: Table;
  editRejected: Table;
  editFailed: Table;
  sourceNotSelectable: Table;
  timelineBlocker: Table;
  queueBlocker: Table;
  previewUnavailable: Table;
  mediaRuntime: Table;
  taskMode: Table;
  trackKind: Table;
  fastGenerationNotice: Table;
}>;

// IMPORTANT: a tab that was never saved holds the only copy of the user's workflow, so no sentence
// after a longer video may tell the reader to close it without also naming the branch without a
// file. Dropping that branch makes a reader throw their work away.
// One sentence, where the page stops Start and readiness and where the server refuses them.
const PLAN_GENERATED = {
  en: "The film of this plan has been generated. To generate it again: if you still need this project, assemble or save it first. The tab you generated in now holds the last segment's workflow. If you have your own workflow as a file (saved, or downloaded with Export), close that tab without saving and open the file. Without a file, keep that tab open (it may hold the only copy of nodes you added), open a new workflow tab, choose Start H3 App Mode there, and set your prompt, length and media. Then run its Context and choose Prepare planning context; if that is refused, choose Create planned project.",
  "zh-TW":
    "這份計畫的影片已經生成完成。要再生成一次：如果還需要目前這個專案，請先組裝或儲存。用來生成的分頁現在是最後一個片段的工作流程。如果你自己的工作流程有存成檔案（已儲存，或用「匯出」下載過），請關閉該分頁且不要儲存，再開啟那個檔案。沒有檔案的話，請保留這個分頁（你加的節點可能只剩這裡有），另開一個新的工作流程分頁，在那裡選擇「啟動 H3 App Mode」，再放入你的提示詞、長度和素材。然後執行其中的 Context，選擇「準備規劃情境」；如果被拒，請選擇「建立規劃專案」。",
  "zh-CN":
    "这份计划的视频已经生成完成。要再生成一次：如果还需要当前这个项目，请先组装或保存。用来生成的标签页现在是最后一个片段的工作流。如果你自己的工作流有保存成文件（已保存，或用“导出”下载过），请关闭该标签页且不要保存，再打开那个文件。没有文件的话，请保留这个标签页（你添加的节点可能只剩这里有），另开一个新的工作流标签页，在那里选择“启动 H3 App Mode”，再放入你的提示词、长度和素材。然后运行其中的 Context，选择“准备规划上下文”；如果被拒，请选择“创建规划项目”。",
} as const;

const en: Tables = {
  recoveryStorage: {
    fallback:
      "ComfyUI's user folder needs a supported local filesystem for saved recovery and media.",
    codes: {
      filesystem_unqualified:
        "ComfyUI's user folder needs a supported local filesystem for saved recovery and media.",
      storage_unsafe:
        "ComfyUI's user folder must be writable, use a private location and be separate from its input, output and temp folders.",
    },
  },
  readiness: {
    fallback: "Readiness could not be confirmed. Check readiness again.",
    codes: {
      generation_authority_closed: PLAN_GENERATED.en,
      qualification_unavailable:
        "No current readiness result. Check readiness again.",
      qualification_busy:
        "Another readiness check is running. Try again in a moment.",
      qualification_clock: "The server clock could not be read. Try again.",
      qualification_expired: "The readiness check took too long. Try again.",
      workspace_unavailable:
        "The Production workspace is no longer available. Create it again and plan again.",
      workspace_gone:
        "The Production workspace is no longer available. Create it again and plan again.",
      stale_workspace:
        "The plan no longer matches the Production workspace. Prepare, propose and import the plan again.",
      stale_automatic_plan:
        "The plan no longer matches the Production workspace. Prepare, propose and import the plan again.",
      automatic_plan_unavailable:
        "No imported plan is attached. Import the plan again.",
      automatic_plan_segment_unavailable:
        "The plan no longer matches the Production workspace. Prepare, propose and import the plan again.",
      qualification_plan_unqualified:
        "The plan was made by an earlier version. Prepare, propose and import the plan again.",
      qualification_capability_changed:
        "The extension changed after the plan was imported. Import the plan again.",
      segment_context_materialization_mismatch:
        "The Context changed after the plan was imported. Prepare, propose and import the plan again.",
      segment_context_materialization_failed:
        "A segment's Context could not be rebuilt. Check the Context workspace, then prepare again.",
      workspace_busy:
        "Another Production action is running. Try again when it finishes.",
      qualification_assets_unresolved:
        "Required MiniMax H3 model files are not installed on this ComfyUI host.",
      qualification_host_unqualified:
        "This ComfyUI host does not provide every native MiniMax H3 workflow that sequence generation needs.",
      qualification_modes_incomplete:
        "This ComfyUI host does not provide every native MiniMax H3 workflow that sequence generation needs.",
      qualification_composition_unqualified:
        "This ComfyUI host does not provide every native MiniMax H3 workflow that sequence generation needs.",
      native_source_structure_unrecognized:
        "The MiniMax H3 nodes in this ComfyUI are a version this extension cannot use for longer videos. Update ComfyUI; if it is already up to date, update this extension when a newer version is available. A single clip in H3 App Mode still works.",
      qualification_compiler_unavailable:
        "This extension's files could not be read. Reinstall the extension.",
      qualification_host_bindings_unavailable:
        "Sequence generation supports Text to Video, Image to Video, Last Frame, First-Last Frame and Reference to Video with one reference image, one reference video or both. Sequences with reference audio are not available yet, and a reference video's soundtrack is not used. For a frame plan, update ComfyUI's native frame and guide support, then check readiness again.",
      qualification_segment_hard_constrained:
        "A segment of this plan carries input from the H3 Hard Constraint Producer node: a manual timing window, exact dialogue or visible text, required or forbidden content, or a keep or change note. Sequence generation cannot use these yet. Put the wording and timing into the shot rows instead, or remove that node's input, then check readiness again.",
      qualification_segment_intent_graph_subjects:
        "A segment of this plan carries subjects declared through the H3 Intent Graph Producer node. Sequence generation cannot use subjects declared that way yet. Remove that node's input, or describe the subjects in the shot rows instead, then check readiness again.",
      qualification_segment_prompt_too_long:
        "The shots of one segment of this plan have more text than sequence generation can take. A segment can carry up to 4,096 characters, including the labels H3 adds to each shot. Shorten the shot rows of the segment with the most text, then check readiness again.",
      qualification_changed:
        "The host, models or extension changed during the check. Check readiness again.",
    },
  },
  proposal: {
    fallback: "A segment cannot be generated as proposed.",
    codes: {
      hard_content_crosses_boundary:
        "A cut falls inside a shot that must stay whole: a hard boundary, exact dialogue or visible text. Change the target, the policy or the shot timing.",
      local_reference_unavailable:
        "A shot refers to media unavailable in its segment. Keep frame references in their first or last segment, or supply an ordinary reference image for appearance that continues across segments.",
      sequence_reference_capacity_exceeded:
        "Each Reference to Video segment supports at most 1 image and 1 video. First and last frames count as images in their own segments. Remove extra reference media or change the frame inputs, then plan again.",
      required_asset_missing:
        "A segment lacks the media its generation mode needs. Add the required media, such as an ordinary reference image for Reference to Video. For frame-only input, use Image to Video, First-Last Frame or Last Frame.",
      native_mapping_unavailable:
        "This host has no native generation mode for a segment.",
      managed_execution_qualification_pending:
        "Check readiness after importing the plan.",
      managed_execution_unsupported:
        "This host cannot run sequence generation.",
      continuation_head_not_quiet:
        "A segment would continue a shot within half a second of a line of dialogue or on-screen text, where a continuous join cannot keep the line whole. Switch that boundary to a cut, or change the shot timing, then plan again.",
      continuation_head_not_quiet_opening:
        "A line of dialogue or on-screen text starts within half a second of a continuous join. At the very start, right after your video, move it past the first half second, or plan without the video. At any other join, switch that boundary to a cut or change the shot timing. Then plan again.",
      fixed_segment_too_long_to_continue:
        "A segment that continues a shot can show at most 13 seconds, so a fixed 15-second length cannot be used inside a shot. Choose Automatic, or 5, 10 or 12 seconds, or set the joins to cuts, then plan again.",
      continuation_shot_change_too_late:
        "A segment that continues a shot changes shot too close to its end, where the shot change would fall outside the clip. Switch the boundary at the start of that segment to a cut, or move the shot change earlier, then plan again.",
    },
  },
  planning: {
    fallback: "Planning could not be completed. Try again.",
    codes: {
      planning_failed:
        "Planning could not be completed. Check the connection and the storyboard rows, then try again.",
      planning_refused_400:
        "The planning request was not accepted. Check the storyboard rows and try again.",
      planning_refused_403: "The ComfyUI server refused the planning request.",
      planning_refused_404:
        "The Context or Production workspace is no longer available. Reopen it and prepare again.",
      planning_refused_409:
        "The plan, Context or Production workspace changed. Prepare the planning context again.",
      planning_context_from_run:
        "The Context on this page comes from one segment of a generated video. That tab now holds the last segment's workflow. If you have your own workflow as a file (saved, or downloaded with Export), close that tab without saving and open the file. Without a file, keep that tab open, open a new workflow tab, choose Start H3 App Mode there, and set your prompt, length and media. Run that Context, then prepare again.",
      planning_requires_empty_project:
        "This project already has segments. Create a new project to import this plan without changing the existing project.",
      planning_refused_410:
        "The planning session expired. Prepare the planning context again.",
      planning_refused_413:
        "The storyboard is too large. Use fewer or shorter rows.",
      planning_refused_422:
        "The storyboard or proposal could not be accepted. Review the storyboard rows, or change the target or policy.",
      planning_source_unsupported:
        "This Context cannot be planned as a whole video. Use a clip length of 4 to 15 whole seconds, give every timing instruction both a start and an end, and write every shot after the first as “[Shot 2] At 00:05.000,”. Then run the Context again.",
      planning_storyboard_unavailable:
        "The generated storyboard describes one clip, so it cannot set the cuts for this target. Write the whole video as a storyboard script below, split it into shots, then use the reviewed rows.",
      reference_route_continuation_unavailable:
        "This ComfyUI cannot continue one segment from the last, so the film runs without a reference picture.",
      reference_route_still_node_missing:
        "This ComfyUI does not have the node that makes the reference picture, so the film runs without it. Update ComfyUI, then plan again.",
      reference_route_still_assets_missing:
        "A model file for the reference picture is missing, so the film runs without it. Check the image model files in Settings > Models, then plan again.",
      reference_route_r2v_template_missing:
        "The reference-video template, or the step count of the image template, could not be read, so the film runs without a reference picture.",
      reference_route_ref2va_model_missing:
        "A reference-video model file is missing, so the film runs without a reference picture. Check Settings > Models, then plan again.",
      reference_route_ref2va_lora_missing:
        "The reference-video Lightning LoRA is missing, so the film runs without a reference picture. Check Settings > Models or turn fast generation off, then plan again.",
      reference_route_reference_prompt_too_long:
        "The text is too long to add the reference picture, so the film runs without it. Shorten the text to use it.",
      reference_still_assets_changed:
        "The model files changed after this plan was made. Plan again, then import.",
      reference_still_queue_rejected:
        "ComfyUI did not accept the reference picture. Check the image model files, then try again.",
      reference_still_submission_unknown:
        "ComfyUI may have taken the reference picture but did not confirm it. Wait a moment, then try again.",
      reference_still_generation_failed:
        "The reference picture could not be generated. Check ComfyUI, then try again.",
      reference_still_output_missing:
        "ComfyUI finished the reference picture but its file was not found. Try again.",
      reference_still_history_unavailable:
        "ComfyUI could not report on the reference picture. Check the connection, then try again.",
      reference_still_prompt_refused:
        "The reference picture could not be prepared from the current model files. Check Settings > Models, then try again.",
      planning_whole_shot_too_long:
        "A shot that must stay whole, because it is a Hard boundary or holds exact dialogue, is longer than one segment can hold. Shorten that shot, or move the line into a shot of its own, then choose Propose segments again.",
      planning_refused_423:
        "Another Production action is running. Try again when it finishes.",
      opening_source_too_short:
        "The video is shorter than 1.7 seconds. Choose a longer one.",
      opening_source_colour_unsupported:
        "HDR and wide-gamut video cannot be continued. Choose a standard (SDR) video.",
      opening_source_mode:
        "This plan cannot start from a video. Use continuous joins in a Text to Video or Reference set film.",
      opening_source_unreadable:
        "This video could not be read. Try again, or choose another file.",
      reference_codec_unsupported:
        "The video's format is not supported. Use H.264 or VP9 pictures, with AAC, 16-bit PCM or Opus sound.",
      reference_container_unsupported:
        "The file is not a supported video. Use MP4, MOV, MKV or WebM.",
      media_tools_unavailable:
        "Media tools are not ready, so the video cannot be read. Check Media tools, then try again.",
      host_input_unavailable:
        "The ComfyUI input folder cannot be read. Check the server, then prepare again.",
      geometry_identity_unavailable:
        "The video could not be checked. Prepare again.",
      geometry_capacity:
        "The server is busy checking other files. Wait a moment, then prepare again.",
      geometry_receipt_stale: "The video check expired. Prepare again.",
      geometry_receipt_mismatch:
        "The video no longer matches its check. Prepare again.",
      input_unavailable:
        "The video could not be read. Check its Load Video node and file, then prepare again.",
      input_changed: "The video changed while it was read. Prepare again.",
      opening_video_changed:
        "The chosen node no longer holds that video. Choose the video again.",
      input_unsafe:
        "This file cannot be used. Put the video in ComfyUI's input folder.",
      input_too_large: "The video is larger than 512 MB. Choose a smaller one.",
      media_type_rejected: "The file is not a supported video.",
      planning_refused_429:
        "The server is busy with other planning requests. Wait, then try again.",
    },
  },
  sequence: {
    fallback:
      "The sequence stopped on an error. Check the canvas and the queue, then retry the segment.",
    codes: {
      generation_authority_closed: PLAN_GENERATED.en,
      qualification_continuation_unavailable:
        "This plan joins segments continuously, which this ComfyUI host cannot generate. In Production, choose Cuts only, then prepare, propose and import the plan again.",
      continuation_unavailable:
        "Continuous joins are not available on this ComfyUI server. In Production, choose Cuts only, then prepare, propose and import the plan again.",
      canvas_revalidation_unavailable:
        "The workflow tab this sequence writes to is not open. Return to it to resume; after a page reload, cancel the sequence and start again.",
      already_started:
        "A sequence is already running here. Retry its failed segment or cancel it first.",
      pointer_unavailable:
        "Browser storage is blocked, so the sequence could not be kept. Allow site storage and start again.",
      sequence_unavailable:
        "The sequence is no longer active. Reconnect, or start again.",
      canvas_sampling_unreadable:
        "The sampling nodes on the canvas could not be read ({node}), so nothing was generated. Use the template's sampler, scheduler and noise nodes, then generate again.",
      canvas_size_unreadable:
        "The size on the canvas could not be read ({node}), so nothing was generated. Set it with a resolution selector or with width and height values, then generate again.",
      canvas_seed_unsupported:
        "The seed on {node} is not a whole number from 0 to 9007199254740991, so nothing was generated. Change it, then generate again.",
      canvas_values_ambiguous:
        "The canvas has two {node} nodes with different settings, so nothing was generated. Keep one, or set them the same, then generate again.",
      canvas_size_too_large:
        "The size on the canvas ({node}) is larger than 1344 × 768, the most a continuous join can carry, so nothing was generated. Lower it, or choose Cuts only and plan again in a new project: run your workflow's Context, select Prepare planning context, then Create planned project.",
      canvas_template_unavailable:
        "ComfyUI's official H3 template could not be read, so nothing was generated. Check that ComfyUI is running, then generate again.",
      canvas_node_unsupported:
        "A {node} node on the canvas's generation path cannot be used in a longer video, so nothing was generated. Remove it, bypass it, or connect its source directly, then generate again.",
      canvas_model_patches_too_many:
        "The model nodes added to the canvas are more than a longer video can carry (at most 4, within a fixed size), so nothing was generated. Remove some, then generate again.",
      canvas_model_patch_file_unavailable:
        "A LoRA file on the canvas is not in ComfyUI's list, or its name cannot be used in a longer video, so generation stopped. Choose a file from ComfyUI's LoRA list, then generate again.",
      canvas_model_patch_duplicate:
        "A LoRA added to the canvas is the same file as the fast-generation LoRA, so applying it twice would double its effect and nothing was generated. Remove it, or turn fast generation off, then generate again.",
      canvas_changed:
        "The plan changed while Generate was starting, so nothing was generated. Generate again.",
      canvas_not_restored:
        "Your workflow could not be put back on the canvas, so nothing was started. Look at the canvas: if it does not show your workflow, open your saved or exported workflow, or set it up again in a new workflow tab with Start H3 App Mode, and generate from that tab.",
      incompatible_seam:
        "ComfyUI's generation template is not in a shape this version can write into, so the segment was not generated. Check that ComfyUI and this extension are up to date, remove any nodes you added to the generation path, then retry the segment.",
      incompatible_graph:
        "The canvas no longer matches what this segment needs, so it was not generated. Return to the original workflow tab, then press Retry segment, which keeps the finished segments. If that tab is gone, press Cancel sequence and generate again.",
      dirty_graph:
        "The workflow tab already has content that this segment would replace, so it was not generated. Stay on the tab you generated in, press Retry segment and confirm the replacement if you are asked. The finished segments are kept.",
      invalid_request:
        "This segment's settings were not accepted, so it was not generated. Make sure the model files chosen in Settings exist, then press Retry segment, which keeps the finished segments. If you have to change a choice, the plan or a canvas setting, press Cancel sequence, then Generate approved sequence.",
      cancelled:
        "This segment was stopped before it was generated. Press Retry segment when you want to continue; the finished segments are kept. If you cancelled the sequence, press Generate approved sequence.",
      reference_capacity_exceeded:
        sidebarCopy("en").errorMessages.reference_capacity_exceeded,
      fast_generation_child_mismatch:
        sidebarCopy("en").errorMessages.fast_generation_child_mismatch,
      queue_failed: sidebarCopy("en").errorMessages.queue_failed,
      execution_failed: sidebarCopy("en").errorMessages.execution_failed,
      execution_interrupted:
        sidebarCopy("en").errorMessages.execution_interrupted,
      stale_graph: sidebarCopy("en").errorMessages.stale_graph,
      ambiguous_host_ownership:
        sidebarCopy("en").errorMessages.ambiguous_host_ownership,
      rollback_failed: sidebarCopy("en").errorMessages.rollback_failed,
      model_choice_drift:
        "The chosen model files differ from the ones this sequence was started with. Restore that choice in Settings, or start the sequence again.",
      child_authority_mismatch:
        "A segment did not match the approved plan. Refresh, then retry the failed segment.",
      workflow_identity_changed:
        "The workflow tab changed while a segment was being prepared. Return to the original tab and retry.",
      workflow_identity_unavailable:
        "No workflow tab is open to write the segment into. Open the workflow tab and retry.",
      queue_callback_incomplete:
        "ComfyUI did not confirm the queue submission. Check the queue, then refresh or retry.",
      terminal_authority_unavailable:
        "A segment finished but its result could not be confirmed. Refresh or reconnect.",
      child_release_refused:
        "A finished segment could not be closed out. Refresh, then retry.",
      managed_sequence_rejected:
        "The server refused this sequence step. Refresh, then retry or cancel.",
      prepared_context_rejected:
        "The server refused this sequence step. Refresh, then retry or cancel.",
      invalid_response:
        "The server's reply could not be used. Reconnect; the sequence may have expired.",
      unsupported_prepared_context:
        "This segment needs Text to Video, Image to Video, Last Frame, First-Last Frame or Reference to Video with one reference image, one reference video or both, its declared sources and a prompt of up to 4,096 characters.",
      sequence_media_binding_missing:
        "Choose the required frame, reference image or reference video from a Load Image or Load Video node on the original workflow, then generate again.",
      sequence_media_binding_invalid:
        "Reselect the plan's frame or reference sources from Load Image or Load Video nodes on the original workflow, then generate again.",
      compile_failed: sidebarCopy("en").errorMessages.compile_failed,
      film_storage_full: sidebarCopy("en").errorMessages.film_storage_full,
      sequence_media_changed:
        "A declared source (a frame, reference image, reference video or the video you start from) or an image crop changed. Restore the original media and crop, then retry. To use different media, cancel any running sequence and generate again. If the video you start from changed, run your workflow's Context, then select Prepare planning context and Create planned project.",
      sequence_media_unavailable:
        "A declared source (a frame, reference image, reference video or the video you start from) is unavailable. Restore its Load Image or Load Video node and file on the original workflow, then retry the segment or generate again. If the video you start from is very long, use a shorter cut of it, run your workflow's Context, then select Prepare planning context and Create planned project.",
      artifact_content_invalid:
        "The generated video did not pass verification. Retry the segment.",
      artifact_locator_rejected:
        "The generated video file was missing or changed. Retry the segment.",
      artifact_store_unavailable:
        "The output store in ComfyUI's user folder is unavailable. Check that the folder is writable, has free space and is separate from the input, output and temp folders, then retry.",
      run_authority_mismatch:
        "The run changed state unexpectedly. Refresh, then retry.",
      history_unavailable:
        "ComfyUI's history could not be read. Try reconnecting again.",
      history_route_rejected:
        "ComfyUI's history could not be read. Try reconnecting again.",
    },
  },
  slot: {
    fallback: "status unknown",
    codes: {
      pending: "waiting",
      eligible: "next",
      prepared: "preparing",
      bound: "preparing",
      submitted: "queued",
      running: "generating",
      artifact_verified: "video verified",
      succeeded: "done",
      reused: "reused",
      failed: "failed",
      interrupted: "interrupted",
      cancelled: "cancelled",
      unknown_ownership: "status unknown",
    },
  },
  assemblyState: {
    fallback: "Assembly status unknown",
    codes: {
      unavailable: "Not assembled",
      planned: "Assembly queued",
      running: "Assembling",
      cancelling: "Cancelling assembly",
      succeeded: "Assembled",
      failed: "Assembly failed",
    },
  },
  assembly: {
    fallback: "Assembly stopped on an error. Retry assembly.",
    codes: {
      media_runtime_not_authorized:
        "Assembly needs an imported plan and the optional media runtime enabled on the ComfyUI host.",
      predecessor_not_ready:
        "Assembly becomes available once every segment has a finished video.",
      cancelled: "Assembly was cancelled.",
      assembly_authorization_stale:
        "The sequence changed or assembly took too long. Retry assembly.",
      assembly_publication_stale:
        "The sequence changed during assembly. Retry assembly.",
      assembly_publication_busy:
        "The workspace was busy when assembly finished. Retry assembly.",
      assembly_original_descriptor_mismatch:
        "A segment video changed after it was generated, so the film cannot be assembled from it. Restore the file and retry assembly, or plan the film again in a new project.",
      assembly_derived_input_failed:
        "A segment video could not be converted. Retry assembly; if it repeats, plan the film again in a new project. Replacing the segment would end this plan.",
      assembly_cleanup_failed:
        "Temporary files could not be removed. Check free disk space, then retry assembly.",
      workspace_capacity:
        "Workspace storage is full. Keep this Production page open and visible for 15 minutes so that unused projects expire, then retry assembly. Releasing this project would remove the segments to be assembled.",
    },
  },
  importRefusal: {
    fallback: "The outputs could not be imported. Refresh and try again.",
    codes: {
      target_unavailable:
        "The editor could not be prepared. Refresh Production and try again.",
      ineligible_or_unsupported: "Only ready segment outputs can be imported.",
      editor_capacity:
        "The editor project has no room for these videos. It holds at most 3 videos, counting Context reference videos, and 12 reference files in all.",
      invalid_request: "Select one to three segments with ready outputs.",
      workspace_unavailable:
        "The editor, the Production workspace or the selected output is no longer available. Refresh and select again.",
      conflict_or_replay:
        "The editor or Production changed since you selected. Import again after the refresh.",
      workspace_gone:
        "The Production workspace is unavailable. Refresh and select an available output.",
      service_unavailable:
        "Importing needs the media tools on this ComfyUI host.",
    },
  },
  editRejected: {
    fallback:
      "That edit was not applied; the editor shows the current timeline.",
    codes: {
      revision_conflict:
        "The timeline changed before that edit arrived, so it was not applied. The current timeline is shown.",
      stale_revision:
        "The timeline changed before that edit arrived, so it was not applied. The current timeline is shown.",
    },
  },
  editFailed: {
    fallback:
      "The editor request did not complete. The last confirmed timeline is shown.",
    codes: refusalGroupSentences(REFUSAL_GROUP_COPY["en"]),
  },
  sourceNotSelectable: {
    fallback: "cannot be selected",
    codes: {
      capacity_aggregate: "cannot be selected: file limit reached",
      capacity_image: "cannot be selected: picture limit reached",
      capacity_video: "cannot be selected: video limit reached",
      capacity_paired_audio: "cannot be selected: soundtrack limit reached",
      capacity_audio_total: "cannot be selected: audio limit reached",
      capacity_standalone_audio: "cannot be selected: audio limit reached",
      duration_unavailable: "cannot be selected: duration unavailable",
      missing_duration: "cannot be selected: duration unavailable",
      timed_duration: "cannot be selected: too long",
      kind_duration: "cannot be selected: duration unavailable",
      duplicate_source: "cannot be selected: already selected",
      kind_mismatch: "cannot be selected: unsupported media type",
      reference_copy_too_large: "cannot be selected: file too large",
      reference_codec_unsupported:
        "cannot be selected: video format not supported",
      reference_container_unsupported:
        "cannot be selected: not a supported video file",
      reference_colour_unsupported:
        "cannot be selected: HDR or wide-gamut colour not supported",
      reference_too_long: "cannot be selected: video too long",
      reference_conversion_failed:
        "cannot be selected: could not be converted. Run the workflow again once; if it fails again, export the video again",
    },
  },
  timelineBlocker: {
    fallback: "cannot be rendered",
    codes: {
      stale_references: "references changed; refresh the timeline",
      asset_missing: "its source is no longer selected",
      kind_drift: "its source changed media type",
      missing_duration: "its source duration is unavailable",
      source_overrun: "it runs past the end of its source",
    },
  },
  queueBlocker: {
    fallback: "blocks the queue",
    codes: {
      blocked_unknown:
        "soundtrack unknown; include or exclude it before queueing",
    },
  },
  previewUnavailable: {
    fallback: "Preview unavailable.",
    codes: {
      stale: "Preview unavailable: the clip changed. Reopen the preview.",
      unsupported: "Preview unavailable for this source format.",
      too_large: "Preview unavailable: the source is too large to preview.",
      too_long: "Preview unavailable: the source is too long to preview.",
      busy: "Preview unavailable: another preview is being prepared. Try again.",
      cancelled: "Preview cancelled.",
      timeout: "Preview unavailable: preparing it took too long. Try again.",
      play_rejected:
        "Preview unavailable: the browser blocked playback. Press Play again.",
    },
  },
  taskMode: {
    fallback: "",
    codes: {
      t2va: "T2VA",
      i2va: "I2VA",
      fl2va: "FL2VA",
      l2va: "L2VA",
      ref2va: "Ref2VA",
    },
  },
  mediaRuntime: {
    fallback: "Media tools are unavailable. Check again.",
    codes: {
      supported_pair_missing: "Media tools are not installed.",
      unsupported_platform:
        "Automatic setup is not available on this operating system.",
      unsupported_host: "This ComfyUI host cannot run the media tools.",
      private_root_invalid:
        "The extension's media tools folder cannot be used. Check the ComfyUI user folder.",
      override_incomplete:
        "The host administrator's media tools setting is incomplete.",
      override_invalid_marker:
        "The host administrator's media tools setting is not valid.",
      override_invalid_path:
        "The host administrator's media tools setting is not valid.",
      override_split_directory:
        "The host administrator's media tools setting points to two different folders.",
      override_unsupported_pair:
        "The host administrator's media tools are a version this extension does not support.",
      local_selection_invalid_path:
        "The chosen folder does not contain usable media tools.",
      local_selection_unsupported_pair:
        "The chosen folder holds a media tools version this extension does not support.",
      location_writable_by_others:
        "The media tools or a folder above them are writable by a group or by others. Run chmod go-w on both programs and every folder above them, or move the media tools out of a shared folder such as /tmp.",
      selection_invalid_path:
        "The chosen folder does not contain usable media tools.",
      selection_unsupported_pair:
        "The chosen folder holds a media tools version this extension does not support.",
      selection_writable_by_others:
        "The media tools or a folder above them are writable by a group or by others. Run chmod go-w on both programs and every folder above them, or move the media tools out of a shared folder such as /tmp.",
      config_corrupt:
        "The saved media tools setting cannot be read. Use automatic setup.",
      config_unsupported:
        "The saved media tools setting cannot be read. Use automatic setup.",
      config_invalid:
        "The saved media tools setting cannot be read. Use automatic setup.",
      invalid_config:
        "The saved media tools setting cannot be read. Use automatic setup.",
      config_conflict:
        "The media tools setting changed in another window. Check again.",
      config_write_failed: "The media tools setting could not be saved.",
      write_failed: "The media tools could not be written to disk.",
      discovery_limit: "Looking for media tools did not finish. Check again.",
      discovery_timeout: "Looking for media tools took too long. Check again.",
      worker_failure: "Looking for media tools did not finish. Check again.",
      discovery_in_progress: "Looking for media tools…",
      discovering: "Looking for media tools…",
      activating: "Media tools are starting…",
      activation_failed:
        "Media tools were found but could not start. Check again.",
      render_qualification_unavailable:
        "Final output is not available on this host.",
      pair_admitted: "Media tools are ready.",
      advanced_override_active:
        "The host administrator's media tools setting is in effect.",
      already_available: "Media tools are already available.",

      permission_denied: "The media tools folder is not writable.",

      local_selection_active:
        "A folder you chose is in use. Use automatic setup first.",
      media_runtime_busy:
        "Media tools are in use. Try again when the current task finishes.",
      runtime_busy:
        "Media tools are in use. Try again when the current task finishes.",
      reclaim_unsafe: "The earlier copy is still needed, so it was kept.",
      setup_busy:
        "Another media tools action is running. Try again in a moment.",

      internal_failure:
        "Something went wrong with the media tools. Check again.",
      invalid_request: "The request was not accepted. Check again.",
      media_type_rejected: "The request was not accepted. Check again.",
      origin_rejected:
        "The request was not accepted. Reload the page and check again.",
      request_too_large: "The request was not accepted. Check again.",
      transport_failure: "The ComfyUI host could not be reached. Check again.",
      malformed_response: "Media tools status could not be read. Check again.",
      unexpected_status: "Media tools status could not be read. Check again.",
      aborted: "The request was cancelled.",
    },
  },
  trackKind: {
    fallback: "",
    codes: { video: "Video", audio: "Audio", image: "Picture" },
  },
  // shown beside the fast-generation status line. A notice, never a blocker: the run still
  // goes ahead, in normal mode or at the template's own steps.
  fastGenerationNotice: {
    fallback: "Fast generation is unavailable for this run.",
    codes: {
      fast_generation_lora_missing:
        "The Lightning LoRA for this mode was not found, so this run uses normal mode at the normal-mode step count. Download the LoRA, or change the steps.",
      fast_generation_unavailable:
        "This workflow template has no fast generation switch, so the run uses the template's own steps. Update the templates to enable it.",
    },
  },
};

const zhTW: Tables = {
  recoveryStorage: {
    fallback:
      "ComfyUI 的使用者資料夾需要位於支援的本機檔案系統，才能儲存復原資料與媒體。",
    codes: {
      filesystem_unqualified:
        "ComfyUI 的使用者資料夾需要位於支援的本機檔案系統，才能儲存復原資料與媒體。",
      storage_unsafe:
        "ComfyUI 的使用者資料夾必須可寫入、位於私人位置，並與輸入、輸出及暫存資料夾分開。",
    },
  },
  readiness: {
    fallback: "無法確認就緒狀態，請再檢查一次。",
    codes: {
      generation_authority_closed: PLAN_GENERATED["zh-TW"],
      qualification_unavailable: "目前沒有有效的就緒結果，請再檢查一次。",
      qualification_busy: "另一項就緒檢查正在進行，請稍後再試。",
      qualification_clock: "無法讀取伺服器時鐘，請再試一次。",
      qualification_expired: "就緒檢查耗時過久，請再試一次。",
      workspace_unavailable: "製作工作區已無法使用，請重新建立並重新規劃。",
      workspace_gone: "製作工作區已無法使用，請重新建立並重新規劃。",
      stale_workspace: "計畫已與製作工作區不一致，請重新準備、提案並匯入計畫。",
      stale_automatic_plan:
        "計畫已與製作工作區不一致，請重新準備、提案並匯入計畫。",
      automatic_plan_unavailable: "尚未附加已匯入的計畫，請重新匯入計畫。",
      automatic_plan_segment_unavailable:
        "計畫已與製作工作區不一致，請重新準備、提案並匯入計畫。",
      qualification_plan_unqualified:
        "此計畫由較早的版本產生，請重新準備、提案並匯入計畫。",
      qualification_capability_changed:
        "匯入計畫後擴充功能已變更，請重新匯入計畫。",
      segment_context_materialization_mismatch:
        "匯入計畫後 Context 已變更，請重新準備、提案並匯入計畫。",
      segment_context_materialization_failed:
        "無法重建片段的 Context，請檢查 Context 工作區後重新準備。",
      workspace_busy: "另一項製作操作正在進行，完成後再試。",
      qualification_assets_unresolved:
        "此 ComfyUI 主機未安裝所需的 MiniMax H3 模型檔案。",
      qualification_host_unqualified:
        "此 ComfyUI 主機未提供序列生成所需的全部原生 MiniMax H3 工作流程。",
      qualification_modes_incomplete:
        "此 ComfyUI 主機未提供序列生成所需的全部原生 MiniMax H3 工作流程。",
      qualification_composition_unqualified:
        "此 ComfyUI 主機未提供序列生成所需的全部原生 MiniMax H3 工作流程。",
      native_source_structure_unrecognized:
        "此 ComfyUI 內的 MiniMax H3 節點版本無法用於此擴充功能的較長影片。請更新 ComfyUI；若已是最新版本，請在此擴充功能推出新版時更新。H3 App Mode 的單一片段仍可使用。",
      qualification_compiler_unavailable:
        "無法讀取此擴充功能的檔案，請重新安裝擴充功能。",
      qualification_host_bindings_unavailable:
        "序列生成支援 Text to Video、Image to Video、Last Frame、First-Last Frame，以及使用一張參考圖片、一支參考影片或兩者的 Reference to Video。含參考音訊的序列尚未支援，參考影片的配樂也不會使用。若是影格計畫，請更新 ComfyUI 的原生影格與引導節點支援，再重新檢查就緒狀態。",
      qualification_segment_hard_constrained:
        "此計畫的某個分段帶有 H3 Hard Constraint Producer 節點的輸入：手動時間範圍、精確對白或畫面文字、必須或禁止出現的內容，或保留／變更說明。序列生成目前無法使用這些設定。請改在分鏡列寫入文字與時間，或移除該節點的輸入，再重新檢查就緒狀態。",
      qualification_segment_intent_graph_subjects:
        "此計畫的某個分段帶有透過 H3 Intent Graph Producer 節點宣告的主體。序列生成目前無法使用這種方式宣告的主體。請移除該節點的輸入，或改在分鏡列描述主體，再重新檢查就緒狀態。",
      qualification_segment_prompt_too_long:
        "此計畫某個分段的分鏡文字超出序列生成所能處理的長度。每個分段最多 4,096 個字元，含 H3 為每個分鏡加入的標籤。請縮短文字最多的那個分段內的分鏡列，再重新檢查就緒狀態。",
      qualification_changed:
        "檢查期間主機、模型或擴充功能已變更，請再檢查一次。",
    },
  },
  proposal: {
    fallback: "有片段無法依提案生成。",
    codes: {
      hard_content_crosses_boundary:
        "有剪接點落在必須保持完整的鏡頭內（硬邊界、精確對白或畫面文字）。請變更目標時長、分段策略或鏡頭時間。",
      local_reference_unavailable:
        "鏡頭引用了該片段無法使用的素材。請將影格引用保留在其所屬的第一段或最後一段，或提供一般參考圖片以維持跨片段的外觀。",
      sequence_reference_capacity_exceeded:
        "每個 Reference to Video 片段最多使用 1 張圖片與 1 支影片；首尾影格在各自所屬片段中計為圖片。請移除多餘的參考素材或更換影格輸入，再重新規劃。",
      required_asset_missing:
        "片段缺少其生成模式所需的素材。請補上必要素材，例如為 Reference to Video 補上一般參考圖片。若只有首尾影格，請使用 Image to Video、First-Last Frame 或 Last Frame。",
      native_mapping_unavailable: "此主機沒有對應片段的原生生成模式。",
      managed_execution_qualification_pending: "匯入計畫後請檢查就緒狀態。",
      managed_execution_unsupported: "此主機無法執行序列生成。",
      continuation_head_not_quiet:
        "有片段會在一句對白或畫面文字開始前後半秒內接續鏡頭，連續接合無法保持該句完整。請把該接點改為剪接，或調整鏡頭時間，再重新規劃。",
      continuation_head_not_quiet_opening:
        "有一句對白或畫面文字在連續銜接點前後半秒內開始。若在最開頭（緊接你的影片），請把它移到第一個半秒之後，或改為不使用影片；若在其他接點，請改為剪接或調整鏡頭時間。完成後重新規劃。",
      fixed_segment_too_long_to_continue:
        "接續鏡頭的片段最長只能顯示 13 秒，因此鏡頭內無法使用固定 15 秒的長度。請改用自動、5、10 或 12 秒，或將接合方式設為剪接，再重新規劃。",
      continuation_shot_change_too_late:
        "有接續鏡頭的片段在結尾前太接近處換鏡，換鏡點會落在片段之外。請把該片段開頭的接點改為剪接，或把換鏡提前，再重新規劃。",
    },
  },
  planning: {
    fallback: "無法完成規劃，請再試一次。",
    codes: {
      planning_failed: "無法完成規劃。請檢查連線與分鏡列後再試一次。",
      planning_refused_400: "規劃請求未被接受。請檢查分鏡列後再試一次。",
      planning_refused_403: "ComfyUI 伺服器拒絕了規劃請求。",
      planning_refused_404:
        "Context 或製作工作區已無法使用。請重新開啟後再準備一次。",
      planning_refused_409:
        "計畫、Context 或製作工作區已變更。請重新準備規劃內容。",
      planning_context_from_run:
        "此頁面的 Context 來自生成影片中的某一個片段。用來生成的分頁現在是最後一個片段的工作流程。如果你自己的工作流程有存成檔案（已儲存，或用「匯出」下載過），請關閉該分頁且不要儲存，再開啟那個檔案。沒有檔案的話，請保留這個分頁，另開一個新的工作流程分頁，在那裡選擇「啟動 H3 App Mode」，再放入你的提示詞、長度和素材。執行其中的 Context，然後重新準備。",
      planning_requires_empty_project:
        "此專案已有片段。請建立新專案以匯入這份計畫，現有專案不會被變更。",
      planning_refused_410: "規劃工作階段已過期。請重新準備規劃內容。",
      planning_refused_413: "分鏡內容過大。請減少列數或縮短內容。",
      planning_refused_422:
        "無法接受分鏡或提案。請檢閱分鏡列，或變更目標時長或分段策略。",
      planning_source_unsupported:
        "這份 Context 無法規劃為整部影片。請使用 4 到 15 秒的整數片段長度、為每個時間指示同時指定起點與終點，並將第一個之後的每個鏡頭寫成「[Shot 2] At 00:05.000,」的形式，然後重新執行 Context。",
      planning_storyboard_unavailable:
        "自動產生的分鏡只描述單一片段，無法決定此目標時長的切點。請在下方把整部影片寫成分鏡腳本、切分為鏡頭，然後採用已檢視的分鏡列。",
      reference_route_continuation_unavailable:
        "這個 ComfyUI 無法從上一段接續下一段，因此影片不使用參考圖。",
      reference_route_still_node_missing:
        "這個 ComfyUI 沒有產生參考圖所需的節點，因此影片不使用參考圖。請更新 ComfyUI 後重新規劃。",
      reference_route_still_assets_missing:
        "缺少產生參考圖所需的模型檔，因此影片不使用參考圖。請檢查 Settings > Models 中的影像模型檔後重新規劃。",
      reference_route_r2v_template_missing:
        "無法讀取參考影片範本，或影像範本的步數，因此影片不使用參考圖。",
      reference_route_ref2va_model_missing:
        "缺少參考影片所需的模型檔，因此影片不使用參考圖。請檢查 Settings > Models 後重新規劃。",
      reference_route_ref2va_lora_missing:
        "缺少參考影片的 Lightning LoRA，因此影片不使用參考圖。請檢查 Settings > Models，或關閉快速生成後重新規劃。",
      reference_route_reference_prompt_too_long:
        "文字過長，無法加入參考圖，因此影片不使用參考圖。縮短文字即可使用。",
      reference_still_assets_changed:
        "規劃之後模型檔已變更。請重新規劃後再匯入。",
      reference_still_queue_rejected:
        "ComfyUI 未接受參考圖的請求。請檢查影像模型檔後再試一次。",
      reference_still_submission_unknown:
        "ComfyUI 可能已收下參考圖的請求但未確認。請稍候再試一次。",
      reference_still_generation_failed:
        "無法產生參考圖。請檢查 ComfyUI 後再試一次。",
      reference_still_output_missing:
        "ComfyUI 已完成參考圖，但找不到檔案。請再試一次。",
      reference_still_history_unavailable:
        "ComfyUI 無法回報參考圖的狀態。請檢查連線後再試一次。",
      reference_still_prompt_refused:
        "無法依目前的模型檔準備參考圖。請檢查 Settings > Models 後再試一次。",
      planning_whole_shot_too_long:
        "有一個必須保持完整的鏡頭（設為硬邊界或含有精確台詞）比單一片段能容納的時長還長。請縮短該鏡頭，或把台詞移到獨立的鏡頭，再選擇「提議分段」。",
      planning_refused_423: "另一項製作操作正在進行，完成後再試。",
      opening_source_too_short: "影片短於 1.7 秒。請選較長的影片。",
      opening_source_colour_unsupported:
        "無法接續 HDR 或廣色域影片。請選一般（SDR）影片。",
      opening_source_mode:
        "這個計畫不能從影片開始。請在 Text to Video 或參考素材影片中使用連續銜接。",
      opening_source_unreadable:
        "無法讀取這部影片。請再試一次，或改選其他檔案。",
      reference_codec_unsupported:
        "不支援此影片的編碼。畫面請用 H.264 或 VP9，聲音請用 AAC、16 位元 PCM 或 Opus。",
      reference_container_unsupported:
        "不是支援的影片檔。請使用 MP4、MOV、MKV 或 WebM。",
      media_tools_unavailable:
        "媒體工具尚未就緒，無法讀取影片。請查看「媒體工具」後再試一次。",
      host_input_unavailable:
        "無法讀取 ComfyUI 的 input 資料夾。請檢查伺服器後重新準備。",
      geometry_identity_unavailable: "無法檢查影片。請重新準備。",
      geometry_capacity: "伺服器正在檢查其他檔案，請稍候再重新準備。",
      geometry_receipt_stale: "影片檢查已逾時。請重新準備。",
      geometry_receipt_mismatch: "影片與檢查結果不符。請重新準備。",
      input_unavailable:
        "無法讀取影片。請檢查它的 Load Video 節點與檔案後重新準備。",
      input_changed: "讀取時影片已變更。請重新準備。",
      opening_video_changed: "你選的節點已經不是那支影片。請重新選擇影片。",
      input_unsafe: "無法使用此檔案。請把影片放在 ComfyUI 的 input 資料夾。",
      input_too_large: "影片超過 512 MB。請選較小的影片。",
      media_type_rejected: "不是支援的影片檔。",
      planning_refused_429: "伺服器正在處理其他規劃請求，請稍候再試。",
    },
  },
  sequence: {
    fallback: "序列因錯誤而停止。請檢查畫布與佇列，然後重試該片段。",
    codes: {
      generation_authority_closed: PLAN_GENERATED["zh-TW"],
      qualification_continuation_unavailable:
        "此計畫以連續銜接串起片段，但此 ComfyUI 主機無法生成。請在製作導演台選擇「一律切換」，再重新準備、提議並匯入計畫。",
      continuation_unavailable:
        "此 ComfyUI 伺服器無法使用連續銜接。請在製作導演台選擇「一律切換」，再重新準備、提議並匯入計畫。",
      canvas_revalidation_unavailable:
        "此序列寫入的工作流程分頁未開啟。請回到該分頁以繼續；若已重新載入頁面，請取消序列並重新開始。",
      already_started: "此處已有序列在執行。請先重試失敗的片段或取消序列。",
      pointer_unavailable:
        "瀏覽器儲存空間遭封鎖，無法保留序列。請允許網站儲存後重新開始。",
      sequence_unavailable: "序列已不在執行中。請重新連線或重新開始。",
      canvas_sampling_unreadable:
        "畫布上的取樣節點（{node}）無法讀取，因此沒有產生任何內容。請使用範本的取樣器、排程器與雜訊節點，再重新產生。",
      canvas_size_unreadable:
        "畫布上的尺寸來源（{node}）無法讀取，因此沒有產生任何內容。請用解析度選擇器，或直接填寬高來設定尺寸，再重新產生。",
      canvas_seed_unsupported:
        "{node} 的種子不是 0 到 9007199254740991 之間的整數，因此沒有產生任何內容。請修改後重新產生。",
      canvas_values_ambiguous:
        "畫布上有兩個設定不同的 {node} 節點，因此沒有產生任何內容。請只保留一個，或把兩者設成相同，再重新產生。",
      canvas_size_too_large:
        "畫布上的尺寸（{node}）超過 1344 × 768，這是連續銜接能承接的上限，因此沒有產生任何內容。請調低尺寸；或選擇「一律切換」，在新專案中重新規劃：先執行工作流程的 Context，按「準備規劃情境」，再按「建立規劃專案」。",
      canvas_template_unavailable:
        "無法讀取 ComfyUI 的官方 H3 範本，因此沒有產生任何內容。請確認 ComfyUI 正在執行，再重新產生。",
      canvas_node_unsupported:
        "畫布生成路徑上的 {node} 節點無法用於較長影片，因此沒有產生任何內容。請移除或略過（Bypass）該節點，或直接連接它的來源，再重新產生。",
      canvas_model_patches_too_many:
        "畫布上新增的模型節點超過較長影片能承接的數量（最多 4 個，且大小有固定上限），因此沒有產生任何內容。請減少後重新產生。",
      canvas_model_patch_file_unavailable:
        "畫布上的 LoRA 檔案不在 ComfyUI 的清單中，或其名稱無法用於較長影片，因此已停止產生。請從 ComfyUI 的 LoRA 清單選擇檔案，再重新產生。",
      canvas_model_patch_duplicate:
        "畫布上新增的 LoRA 與快速生成使用的 LoRA 是同一個檔案，重複套用會使效果加倍，因此沒有產生任何內容。請移除它，或關閉快速生成後重新產生。",
      canvas_changed:
        "開始產生時計畫有變動，因此沒有產生任何內容。請重新產生。",
      canvas_not_restored:
        "無法把你的工作流程放回畫布，所以沒有開始任何生成。請查看畫布：如果顯示的不是你的工作流程，請開啟你已儲存或匯出的工作流程，或另開一個新的工作流程分頁，用「啟動 H3 App Mode」重新設定，再於該分頁生成。",
      incompatible_seam:
        "ComfyUI 的生成範本，與此版本能寫入的結構不符，因此沒有產生此片段。請確認 ComfyUI 與此擴充套件已更新、移除您加入生成路徑的額外節點，再重試此片段。",
      incompatible_graph:
        "畫布已不符合此片段所需，因此沒有產生。請回到原本的工作流程分頁，再按「重試片段」，已完成的片段會保留。如果那個分頁已經不在，請按「取消序列」後重新產生。",
      dirty_graph:
        "工作流程分頁已有內容，此片段會取代它，因此沒有產生。請留在產生時使用的分頁，按「重試片段」，若詢問是否取代請確認。已完成的片段會保留。",
      invalid_request:
        "此片段的設定未被接受，因此沒有產生。請確認「設定」中選擇的模型檔案都存在，再按「重試片段」，已完成的片段會保留。如果必須更改選擇、計畫或畫布設定，請按「取消序列」，再按「生成已核准的序列」。",
      cancelled:
        "此片段在產生前已被停止。要繼續時請按「重試片段」，已完成的片段會保留。如果你已取消序列，請按「生成已核准的序列」。",
      reference_capacity_exceeded:
        sidebarCopy("zh-TW").errorMessages.reference_capacity_exceeded,
      fast_generation_child_mismatch:
        sidebarCopy("zh-TW").errorMessages.fast_generation_child_mismatch,
      queue_failed: sidebarCopy("zh-TW").errorMessages.queue_failed,
      execution_failed: sidebarCopy("zh-TW").errorMessages.execution_failed,
      execution_interrupted:
        sidebarCopy("zh-TW").errorMessages.execution_interrupted,
      stale_graph: sidebarCopy("zh-TW").errorMessages.stale_graph,
      ambiguous_host_ownership:
        sidebarCopy("zh-TW").errorMessages.ambiguous_host_ownership,
      rollback_failed: sidebarCopy("zh-TW").errorMessages.rollback_failed,
      model_choice_drift:
        "目前選擇的模型檔案，與這個序列開始時的不同。請在設定中改回原本的選擇，或重新開始序列。",
      child_authority_mismatch:
        "有片段與核准的計畫不符。請重新整理後重試失敗的片段。",
      workflow_identity_changed:
        "準備片段時工作流程分頁已變更。請回到原本的分頁後重試。",
      workflow_identity_unavailable:
        "沒有開啟可寫入片段的工作流程分頁。請開啟工作流程分頁後重試。",
      queue_callback_incomplete:
        "ComfyUI 未確認佇列提交。請檢查佇列，然後重新整理或重試。",
      terminal_authority_unavailable:
        "片段已完成，但無法確認其結果。請重新整理或重新連線。",
      child_release_refused: "無法結束已完成的片段。請重新整理後重試。",
      managed_sequence_rejected:
        "伺服器拒絕了此序列步驟。請重新整理後重試或取消。",
      prepared_context_rejected:
        "伺服器拒絕了此序列步驟。請重新整理後重試或取消。",
      invalid_response: "無法使用伺服器的回應。請重新連線；序列可能已過期。",
      unsupported_prepared_context:
        "此片段需要 Text to Video、Image to Video、Last Frame、First-Last Frame，或使用一張參考圖片、一支參考影片或兩者的 Reference to Video、已宣告的來源，以及不超過 4,096 個字元的提示詞。",
      sequence_media_binding_missing:
        "請從原始工作流程的 Load Image 或 Load Video 節點選擇必要的影格、參考圖片或參考影片，再重新生成。",
      sequence_media_binding_invalid:
        "請從原始工作流程的 Load Image 或 Load Video 節點重新選擇計畫的影格或參考來源，再重新生成。",
      compile_failed: sidebarCopy("zh-TW").errorMessages.compile_failed,
      film_storage_full: sidebarCopy("zh-TW").errorMessages.film_storage_full,
      sequence_media_changed:
        "已宣告的來源（影格、參考圖片、參考影片或起始影片）或裁切已變更。請還原原始媒體與裁切後重試。若要改用其他媒體，請取消任何執行中的序列，再重新生成。如果起始影片已變更，請執行工作流程的 Context，再按「準備規劃情境」和「建立規劃專案」。",
      sequence_media_unavailable:
        "無法使用已宣告的來源（影格、參考圖片、參考影片或起始影片）。請在原始工作流程還原其 Load Image 或 Load Video 節點與檔案，再重試片段或重新生成。如果起始影片很長，請改用較短的剪輯版本，執行工作流程的 Context，再按「準備規劃情境」和「建立規劃專案」。",
      artifact_content_invalid: "生成的影片未通過驗證。請重試該片段。",
      artifact_locator_rejected: "生成的影片檔案遺失或已變更。請重試該片段。",
      artifact_store_unavailable:
        "ComfyUI 使用者資料夾中的輸出儲存區無法使用。請確認該資料夾可寫入、有可用空間，並與 input、output、temp 資料夾分開，然後重試。",
      run_authority_mismatch: "執行狀態意外變更。請重新整理後重試。",
      history_unavailable: "無法讀取 ComfyUI 的歷史紀錄。請再次嘗試重新連線。",
      history_route_rejected:
        "無法讀取 ComfyUI 的歷史紀錄。請再次嘗試重新連線。",
    },
  },
  slot: {
    fallback: "狀態不明",
    codes: {
      pending: "等待中",
      eligible: "下一個",
      prepared: "準備中",
      bound: "準備中",
      submitted: "已排入佇列",
      running: "生成中",
      artifact_verified: "影片已驗證",
      succeeded: "完成",
      reused: "已沿用",
      failed: "失敗",
      interrupted: "已中斷",
      cancelled: "已取消",
      unknown_ownership: "狀態不明",
    },
  },
  assemblyState: {
    fallback: "組裝狀態不明",
    codes: {
      unavailable: "尚未組裝",
      planned: "組裝已排入",
      running: "組裝中",
      cancelling: "正在取消組裝",
      succeeded: "已組裝",
      failed: "組裝失敗",
    },
  },
  assembly: {
    fallback: "組裝因錯誤而停止。請重試組裝。",
    codes: {
      media_runtime_not_authorized:
        "組裝需要已匯入的計畫，以及在 ComfyUI 主機上啟用的選用媒體執行環境。",
      predecessor_not_ready: "所有片段都有完成的影片後即可組裝。",
      cancelled: "組裝已取消。",
      assembly_authorization_stale: "序列已變更或組裝耗時過久。請重試組裝。",
      assembly_publication_stale: "組裝期間序列已變更。請重試組裝。",
      assembly_publication_busy: "組裝完成時工作區忙碌中。請重試組裝。",
      assembly_original_descriptor_mismatch:
        "片段影片在生成後已變更，因此無法用它組裝影片。請還原該檔案後重試組裝，或在新專案中重新規劃影片。",
      assembly_derived_input_failed:
        "無法轉換片段影片。請重試組裝；若再次發生，請在新專案中重新規劃影片。取代片段會使目前的計畫失效。",
      assembly_cleanup_failed:
        "無法移除暫存檔案。請檢查可用磁碟空間後重試組裝。",
      workspace_capacity:
        "工作區儲存空間已滿。請讓製作導演台頁面保持開啟並顯示 15 分鐘，讓未使用的專案過期，再重試組裝。釋放目前的專案會移除待組裝的片段。",
    },
  },
  importRefusal: {
    fallback: "無法匯入輸出。請重新整理後再試一次。",
    codes: {
      target_unavailable: "無法準備編輯器。請重新整理製作工作區後再試一次。",
      ineligible_or_unsupported: "只能匯入已就緒的片段輸出。",
      editor_capacity:
        "編輯專案放不下這些影片：最多 3 支影片（含 Context 的參考影片），參考檔案合計最多 12 個。",
      invalid_request: "請選取一到三個輸出已就緒的片段。",
      workspace_unavailable:
        "編輯器、製作工作區或選取的輸出已無法使用。請重新整理後再選取。",
      conflict_or_replay:
        "選取後編輯器或製作內容已變更。請在重新整理後再次匯入。",
      workspace_gone: "製作工作區已無法使用。請重新整理並選取可用的輸出。",
      service_unavailable: "匯入需要此 ComfyUI 主機上的媒體工具。",
    },
  },
  editRejected: {
    fallback: "該編輯未套用；編輯器顯示目前的時間軸。",
    codes: {
      revision_conflict:
        "該編輯送達前時間軸已變更，因此未套用。畫面顯示目前的時間軸。",
      stale_revision:
        "該編輯送達前時間軸已變更，因此未套用。畫面顯示目前的時間軸。",
    },
  },
  editFailed: {
    fallback: "編輯器請求未完成。畫面顯示最後確認的時間軸。",
    codes: refusalGroupSentences(REFUSAL_GROUP_COPY["zh-TW"]),
  },
  sourceNotSelectable: {
    fallback: "無法選用",
    codes: {
      capacity_aggregate: "無法選用：已達檔案上限",
      capacity_image: "無法選用：已達圖片上限",
      capacity_video: "無法選用：已達影片上限",
      capacity_paired_audio: "無法選用：已達音軌上限",
      capacity_audio_total: "無法選用：已達音訊上限",
      capacity_standalone_audio: "無法選用：已達音訊上限",
      duration_unavailable: "無法選用：無法取得時長",
      missing_duration: "無法選用：無法取得時長",
      timed_duration: "無法選用：影片過長",
      kind_duration: "無法選用：無法取得時長",
      duplicate_source: "無法選用：已選取",
      kind_mismatch: "無法選用：不支援的媒體類型",
      reference_copy_too_large: "無法選用：檔案過大",
      reference_codec_unsupported: "無法選用：不支援此影片格式",
      reference_container_unsupported: "無法選用：不是支援的影片檔",
      reference_colour_unsupported: "無法選用：不支援 HDR 或廣色域影片",
      reference_too_long: "無法選用：影片過長",
      reference_conversion_failed:
        "無法選用：轉換失敗。請重新執行工作流程再試一次；若仍失敗，請重新匯出影片",
    },
  },
  timelineBlocker: {
    fallback: "無法算繪",
    codes: {
      stale_references: "參考素材已變更，請重新整理時間軸",
      asset_missing: "其來源已不再選用",
      kind_drift: "其來源的媒體類型已變更",
      missing_duration: "無法取得其來源時長",
      source_overrun: "超出其來源的結尾",
    },
  },
  queueBlocker: {
    fallback: "阻擋佇列",
    codes: {
      blocked_unknown: "音軌狀態不明；請先選擇包含或排除後再排入佇列",
    },
  },
  previewUnavailable: {
    fallback: "預覽無法使用。",
    codes: {
      stale: "預覽無法使用：片段已變更，請重新開啟預覽。",
      unsupported: "此來源格式無法預覽。",
      too_large: "預覽無法使用：來源檔案過大。",
      too_long: "預覽無法使用：來源時間過長。",
      busy: "預覽無法使用：另一個預覽正在準備中，請再試一次。",
      cancelled: "預覽已取消。",
      timeout: "預覽無法使用：準備時間過久，請再試一次。",
      play_rejected: "預覽無法使用：瀏覽器阻擋了播放，請再按一次播放。",
    },
  },
  taskMode: en.taskMode,
  mediaRuntime: {
    fallback: "媒體工具目前無法使用，請再次檢查。",
    codes: {
      supported_pair_missing: "尚未安裝媒體工具。",
      unsupported_platform: "此作業系統無法使用自動設定。",
      unsupported_host: "此 ComfyUI 主機無法執行媒體工具。",
      private_root_invalid:
        "無法使用擴充功能的媒體工具資料夾，請檢查 ComfyUI 使用者資料夾。",
      override_incomplete: "主機管理員的媒體工具設定不完整。",
      override_invalid_marker: "主機管理員的媒體工具設定無效。",
      override_invalid_path: "主機管理員的媒體工具設定無效。",
      override_split_directory:
        "主機管理員的媒體工具設定指向兩個不同的資料夾。",
      override_unsupported_pair:
        "主機管理員設定的媒體工具版本不受此擴充功能支援。",
      local_selection_invalid_path: "所選資料夾中沒有可用的媒體工具。",
      local_selection_unsupported_pair:
        "所選資料夾中的媒體工具版本不受此擴充功能支援。",
      location_writable_by_others:
        "媒體工具或其上層資料夾開放群組或其他人寫入。請對兩個程式及其所有上層資料夾執行 chmod go-w，或將媒體工具移出 /tmp 這類共用資料夾。",
      selection_invalid_path: "所選資料夾中沒有可用的媒體工具。",
      selection_unsupported_pair:
        "所選資料夾中的媒體工具版本不受此擴充功能支援。",
      selection_writable_by_others:
        "媒體工具或其上層資料夾開放群組或其他人寫入。請對兩個程式及其所有上層資料夾執行 chmod go-w，或將媒體工具移出 /tmp 這類共用資料夾。",
      config_corrupt: "無法讀取已儲存的媒體工具設定，請使用自動設定。",
      config_unsupported: "無法讀取已儲存的媒體工具設定，請使用自動設定。",
      config_invalid: "無法讀取已儲存的媒體工具設定，請使用自動設定。",
      invalid_config: "無法讀取已儲存的媒體工具設定，請使用自動設定。",
      config_conflict: "媒體工具設定已在其他視窗變更，請再次檢查。",
      config_write_failed: "無法儲存媒體工具設定。",
      write_failed: "無法將媒體工具寫入磁碟。",
      discovery_limit: "尋找媒體工具未完成，請再次檢查。",
      discovery_timeout: "尋找媒體工具耗時過久，請再次檢查。",
      worker_failure: "尋找媒體工具未完成，請再次檢查。",
      discovery_in_progress: "正在尋找媒體工具…",
      discovering: "正在尋找媒體工具…",
      activating: "媒體工具正在啟動…",
      activation_failed: "已找到媒體工具，但無法啟動，請再次檢查。",
      render_qualification_unavailable: "此主機無法提供最終輸出。",
      pair_admitted: "媒體工具已就緒。",
      advanced_override_active: "主機管理員的媒體工具設定正在生效。",
      already_available: "媒體工具已可使用。",

      permission_denied: "媒體工具資料夾無法寫入。",

      local_selection_active: "目前正在使用您選擇的資料夾，請先改用自動設定。",
      media_runtime_busy: "媒體工具正在使用中，請在目前工作完成後再試。",
      runtime_busy: "媒體工具正在使用中，請在目前工作完成後再試。",
      reclaim_unsafe: "較早的副本仍然需要，因此已保留。",
      setup_busy: "另一個媒體工具動作正在執行，請稍後再試。",

      internal_failure: "媒體工具發生錯誤，請再次檢查。",
      invalid_request: "要求未被接受，請再次檢查。",
      media_type_rejected: "要求未被接受，請再次檢查。",
      origin_rejected: "要求未被接受，請重新載入頁面後再次檢查。",
      request_too_large: "要求未被接受，請再次檢查。",
      transport_failure: "無法連線到 ComfyUI 主機，請再次檢查。",
      malformed_response: "無法讀取媒體工具狀態，請再次檢查。",
      unexpected_status: "無法讀取媒體工具狀態，請再次檢查。",
      aborted: "要求已取消。",
    },
  },
  trackKind: {
    fallback: "",
    codes: { video: "影片", audio: "音訊", image: "圖片" },
  },
  fastGenerationNotice: {
    fallback: "本次無法使用快速生成。",
    codes: {
      fast_generation_lora_missing:
        "找不到此模式的 Lightning LoRA，因此本次以一般模式、依一般模式步數生成。請下載該 LoRA，或更改步數。",
      fast_generation_unavailable:
        "此工作流程範本沒有快速生成開關，因此本次使用範本本身的步數。更新範本即可啟用。",
    },
  },
};

const zhCN: Tables = {
  recoveryStorage: {
    fallback:
      "ComfyUI 的用户文件夹需要位于受支持的本地文件系统，才能保存恢复数据和媒体。",
    codes: {
      filesystem_unqualified:
        "ComfyUI 的用户文件夹需要位于受支持的本地文件系统，才能保存恢复数据和媒体。",
      storage_unsafe:
        "ComfyUI 的用户文件夹必须可写入、位于私有位置，并与输入、输出及临时文件夹分开。",
    },
  },
  readiness: {
    fallback: "无法确认就绪状态，请再检查一次。",
    codes: {
      generation_authority_closed: PLAN_GENERATED["zh-CN"],
      qualification_unavailable: "当前没有有效的就绪结果，请再检查一次。",
      qualification_busy: "另一项就绪检查正在进行，请稍后再试。",
      qualification_clock: "无法读取服务器时钟，请再试一次。",
      qualification_expired: "就绪检查耗时过久，请再试一次。",
      workspace_unavailable: "制作工作区已不可用，请重新创建并重新规划。",
      workspace_gone: "制作工作区已不可用，请重新创建并重新规划。",
      stale_workspace: "计划已与制作工作区不一致，请重新准备、提案并导入计划。",
      stale_automatic_plan:
        "计划已与制作工作区不一致，请重新准备、提案并导入计划。",
      automatic_plan_unavailable: "尚未附加已导入的计划，请重新导入计划。",
      automatic_plan_segment_unavailable:
        "计划已与制作工作区不一致，请重新准备、提案并导入计划。",
      qualification_plan_unqualified:
        "此计划由较早的版本生成，请重新准备、提案并导入计划。",
      qualification_capability_changed:
        "导入计划后扩展已变更，请重新导入计划。",
      segment_context_materialization_mismatch:
        "导入计划后 Context 已变更，请重新准备、提案并导入计划。",
      segment_context_materialization_failed:
        "无法重建片段的 Context，请检查 Context 工作区后重新准备。",
      workspace_busy: "另一项制作操作正在进行，完成后再试。",
      qualification_assets_unresolved:
        "此 ComfyUI 主机未安装所需的 MiniMax H3 模型文件。",
      qualification_host_unqualified:
        "此 ComfyUI 主机未提供序列生成所需的全部原生 MiniMax H3 工作流。",
      qualification_modes_incomplete:
        "此 ComfyUI 主机未提供序列生成所需的全部原生 MiniMax H3 工作流。",
      qualification_composition_unqualified:
        "此 ComfyUI 主机未提供序列生成所需的全部原生 MiniMax H3 工作流。",
      native_source_structure_unrecognized:
        "此 ComfyUI 内的 MiniMax H3 节点版本无法用于此扩展的较长视频。请更新 ComfyUI；若已是最新版本，请在此扩展推出新版时更新。H3 App Mode 的单个片段仍可使用。",
      qualification_compiler_unavailable:
        "无法读取此扩展的文件，请重新安装扩展。",
      qualification_host_bindings_unavailable:
        "序列生成支持 Text to Video、Image to Video、Last Frame、First-Last Frame，以及使用一张参考图片、一个参考视频或两者的 Reference to Video。含参考音频的序列尚不支持，参考视频的配乐也不会使用。如果是帧计划，请更新 ComfyUI 的原生帧与引导节点支持，再重新检查就绪状态。",
      qualification_segment_hard_constrained:
        "此计划的某个分段带有 H3 Hard Constraint Producer 节点的输入：手动时间范围、精确对白或画面文字、必须或禁止出现的内容，或保留／更改说明。序列生成目前无法使用这些设置。请改在分镜行写入文字与时间，或移除该节点的输入，再重新检查就绪状态。",
      qualification_segment_intent_graph_subjects:
        "此计划的某个分段带有通过 H3 Intent Graph Producer 节点声明的主体。序列生成目前无法使用这种方式声明的主体。请移除该节点的输入，或改在分镜行描述主体，再重新检查就绪状态。",
      qualification_segment_prompt_too_long:
        "此计划某个分段的分镜文字超出序列生成所能处理的长度。每个分段最多 4,096 个字符，含 H3 为每个分镜添加的标签。请缩短文字最多的那个分段内的分镜行，再重新检查就绪状态。",
      qualification_changed: "检查期间主机、模型或扩展已变更，请再检查一次。",
    },
  },
  proposal: {
    fallback: "有片段无法按提案生成。",
    codes: {
      hard_content_crosses_boundary:
        "有剪切点落在必须保持完整的镜头内（硬边界、精确对白或画面文字）。请更改目标时长、分段策略或镜头时间。",
      local_reference_unavailable:
        "镜头引用了该片段无法使用的素材。请将帧引用保留在其所属的第一段或最后一段，或提供普通参考图片以维持跨片段的外观。",
      sequence_reference_capacity_exceeded:
        "每个 Reference to Video 片段最多使用 1 张图片与 1 个视频；首尾帧在各自所属片段中计为图片。请移除多余的参考素材或更换帧输入，再重新规划。",
      required_asset_missing:
        "片段缺少其生成模式所需的素材。请补上必要素材，例如为 Reference to Video 补上普通参考图片。若只有首尾帧，请使用 Image to Video、First-Last Frame 或 Last Frame。",
      native_mapping_unavailable: "此主机没有对应片段的原生生成模式。",
      managed_execution_qualification_pending: "导入计划后请检查就绪状态。",
      managed_execution_unsupported: "此主机无法执行序列生成。",
      continuation_head_not_quiet:
        "有片段会在一句对白或画面文字开始前后半秒内接续镜头，连续衔接无法保持该句完整。请把该衔接点改为剪切，或调整镜头时间，再重新规划。",
      continuation_head_not_quiet_opening:
        "有一句对白或画面文字在连续衔接点前后半秒内开始。若在最开头（紧接你的视频），请把它移到第一个半秒之后，或改为不使用视频；若在其他衔接点，请改为剪切或调整镜头时间。完成后重新规划。",
      fixed_segment_too_long_to_continue:
        "接续镜头的片段最长只能显示 13 秒，因此镜头内无法使用固定 15 秒的长度。请改用自动、5、10 或 12 秒，或将衔接方式设为剪切，再重新规划。",
      continuation_shot_change_too_late:
        "有接续镜头的片段在结尾前太接近处换镜，换镜点会落在片段之外。请把该片段开头的衔接点改为剪切，或把换镜提前，再重新规划。",
    },
  },
  planning: {
    fallback: "无法完成规划，请再试一次。",
    codes: {
      planning_failed: "无法完成规划。请检查连接和分镜行后再试一次。",
      planning_refused_400: "规划请求未被接受。请检查分镜行后再试一次。",
      planning_refused_403: "ComfyUI 服务器拒绝了规划请求。",
      planning_refused_404:
        "Context 或制作工作区已不可用。请重新打开后再准备一次。",
      planning_refused_409:
        "计划、Context 或制作工作区已变更。请重新准备规划内容。",
      planning_context_from_run:
        "本页的 Context 来自生成视频中的某一个片段。用来生成的标签页现在是最后一个片段的工作流。如果你自己的工作流有保存成文件（已保存，或用“导出”下载过），请关闭该标签页且不要保存，再打开那个文件。没有文件的话，请保留这个标签页，另开一个新的工作流标签页，在那里选择“启动 H3 App Mode”，再放入你的提示词、长度和素材。运行其中的 Context，然后重新准备。",
      planning_requires_empty_project:
        "此项目已有片段。请创建新项目以导入这份计划，现有项目不会被更改。",
      planning_refused_410: "规划会话已过期。请重新准备规划内容。",
      planning_refused_413: "分镜内容过大。请减少行数或缩短内容。",
      planning_refused_422:
        "无法接受分镜或提案。请检查分镜行，或更改目标时长或分段策略。",
      planning_source_unsupported:
        "这份 Context 无法规划为整部视频。请使用 4 到 15 秒的整数片段时长、为每个时间指示同时指定起点与终点，并将第一个之后的每个镜头写成“[Shot 2] At 00:05.000,”的形式，然后重新运行 Context。",
      planning_storyboard_unavailable:
        "自动生成的分镜只描述单一片段，无法决定此目标时长的切点。请在下方把整部视频写成分镜脚本、切分为镜头，然后采用已查看的分镜行。",
      reference_route_continuation_unavailable:
        "这个 ComfyUI 无法从上一段接续下一段，因此视频不使用参考图。",
      reference_route_still_node_missing:
        "这个 ComfyUI 没有生成参考图所需的节点，因此视频不使用参考图。请更新 ComfyUI 后重新规划。",
      reference_route_still_assets_missing:
        "缺少生成参考图所需的模型文件，因此视频不使用参考图。请检查 Settings > Models 中的图像模型文件后重新规划。",
      reference_route_r2v_template_missing:
        "无法读取参考视频模板，或图像模板的步数，因此视频不使用参考图。",
      reference_route_ref2va_model_missing:
        "缺少参考视频所需的模型文件，因此视频不使用参考图。请检查 Settings > Models 后重新规划。",
      reference_route_ref2va_lora_missing:
        "缺少参考视频的 Lightning LoRA，因此视频不使用参考图。请检查 Settings > Models，或关闭快速生成后重新规划。",
      reference_route_reference_prompt_too_long:
        "文字过长，无法加入参考图，因此视频不使用参考图。缩短文字即可使用。",
      reference_still_assets_changed:
        "规划之后模型文件已变更。请重新规划后再导入。",
      reference_still_queue_rejected:
        "ComfyUI 未接受参考图的请求。请检查图像模型文件后再试一次。",
      reference_still_submission_unknown:
        "ComfyUI 可能已收下参考图的请求但未确认。请稍候再试一次。",
      reference_still_generation_failed:
        "无法生成参考图。请检查 ComfyUI 后再试一次。",
      reference_still_output_missing:
        "ComfyUI 已完成参考图，但找不到文件。请再试一次。",
      reference_still_history_unavailable:
        "ComfyUI 无法报告参考图的状态。请检查连接后再试一次。",
      reference_still_prompt_refused:
        "无法依当前的模型文件准备参考图。请检查 Settings > Models 后再试一次。",
      planning_whole_shot_too_long:
        "有一个必须保持完整的镜头（设为硬边界或含有精确台词）比单个片段能容纳的时长还长。请缩短该镜头，或把台词移到独立的镜头，再选择“提议分段”。",
      planning_refused_423: "另一项制作操作正在进行，完成后再试。",
      opening_source_too_short: "视频短于 1.7 秒。请选较长的视频。",
      opening_source_colour_unsupported:
        "无法接续 HDR 或广色域视频。请选普通（SDR）视频。",
      opening_source_mode:
        "这个计划不能从视频开始。请在 Text to Video 或参考素材视频中使用连续衔接。",
      opening_source_unreadable:
        "无法读取这部视频。请再试一次，或改选其他文件。",
      reference_codec_unsupported:
        "不支持此视频的编码。画面请用 H.264 或 VP9，声音请用 AAC、16 位 PCM 或 Opus。",
      reference_container_unsupported:
        "不是支持的视频文件。请使用 MP4、MOV、MKV 或 WebM。",
      media_tools_unavailable:
        "媒体工具尚未就绪，无法读取视频。请查看“媒体工具”后再试一次。",
      host_input_unavailable:
        "无法读取 ComfyUI 的 input 文件夹。请检查服务器后重新准备。",
      geometry_identity_unavailable: "无法检查视频。请重新准备。",
      geometry_capacity: "服务器正在检查其他文件，请稍候再重新准备。",
      geometry_receipt_stale: "视频检查已超时。请重新准备。",
      geometry_receipt_mismatch: "视频与检查结果不符。请重新准备。",
      input_unavailable:
        "无法读取视频。请检查它的 Load Video 节点与文件后重新准备。",
      input_changed: "读取时视频已更改。请重新准备。",
      opening_video_changed: "你选的节点已经不是那个视频。请重新选择视频。",
      input_unsafe: "无法使用此文件。请把视频放在 ComfyUI 的 input 文件夹。",
      input_too_large: "视频超过 512 MB。请选较小的视频。",
      media_type_rejected: "不是支持的视频文件。",
      planning_refused_429: "服务器正在处理其他规划请求，请稍候再试。",
    },
  },
  sequence: {
    fallback: "序列因错误而停止。请检查画布和队列，然后重试该片段。",
    codes: {
      generation_authority_closed: PLAN_GENERATED["zh-CN"],
      qualification_continuation_unavailable:
        "此计划以连续衔接串起片段，但此 ComfyUI 主机无法生成。请在制作导演台选择“一律切换”，再重新准备、提议并导入计划。",
      continuation_unavailable:
        "此 ComfyUI 服务器无法使用连续衔接。请在制作导演台选择“一律切换”，再重新准备、提议并导入计划。",
      canvas_revalidation_unavailable:
        "此序列写入的工作流标签页未打开。请回到该标签页以继续；若已重新加载页面，请取消序列并重新开始。",
      already_started: "此处已有序列在运行。请先重试失败的片段或取消序列。",
      pointer_unavailable:
        "浏览器存储被阻止，无法保留序列。请允许网站存储后重新开始。",
      sequence_unavailable: "序列已不再运行。请重新连接或重新开始。",
      canvas_sampling_unreadable:
        "画布上的采样节点（{node}）无法读取，因此没有生成任何内容。请使用模板的采样器、调度器与噪声节点，再重新生成。",
      canvas_size_unreadable:
        "画布上的尺寸来源（{node}）无法读取，因此没有生成任何内容。请用分辨率选择器，或直接填写宽高来设置尺寸，再重新生成。",
      canvas_seed_unsupported:
        "{node} 的种子不是 0 到 9007199254740991 之间的整数，因此没有生成任何内容。请修改后重新生成。",
      canvas_values_ambiguous:
        "画布上有两个设置不同的 {node} 节点，因此没有生成任何内容。请只保留一个，或把两者设成相同，再重新生成。",
      canvas_size_too_large:
        "画布上的尺寸（{node}）超过 1344 × 768，这是连续衔接能承接的上限，因此没有生成任何内容。请调低尺寸；或选择“一律切换”，在新项目中重新规划：先运行工作流的 Context，点“准备规划上下文”，再点“创建规划项目”。",
      canvas_template_unavailable:
        "无法读取 ComfyUI 的官方 H3 模板，因此没有生成任何内容。请确认 ComfyUI 正在运行，再重新生成。",
      canvas_node_unsupported:
        "画布生成路径上的 {node} 节点无法用于较长视频，因此没有生成任何内容。请移除或绕过（Bypass）该节点，或直接连接它的来源，再重新生成。",
      canvas_model_patches_too_many:
        "画布上新增的模型节点超过较长视频能承接的数量（最多 4 个，且大小有固定上限），因此没有生成任何内容。请减少后重新生成。",
      canvas_model_patch_file_unavailable:
        "画布上的 LoRA 文件不在 ComfyUI 的列表中，或其名称无法用于较长视频，因此已停止生成。请从 ComfyUI 的 LoRA 列表选择文件，再重新生成。",
      canvas_model_patch_duplicate:
        "画布上新增的 LoRA 与快速生成使用的 LoRA 是同一个文件，重复应用会使效果加倍，因此没有生成任何内容。请移除它，或关闭快速生成后重新生成。",
      canvas_changed:
        "开始生成时计划有变动，因此没有生成任何内容。请重新生成。",
      canvas_not_restored:
        "无法把你的工作流放回画布，所以没有开始任何生成。请查看画布：如果显示的不是你的工作流，请打开你已保存或导出的工作流，或另开一个新的工作流标签页，用“启动 H3 App Mode”重新设置，再在该标签页生成。",
      incompatible_seam:
        "ComfyUI 的生成模板，与此版本能写入的结构不符，因此没有生成此片段。请确认 ComfyUI 与此扩展已更新、移除您加入生成路径的额外节点，再重试此片段。",
      incompatible_graph:
        "画布已不符合此片段所需，因此没有生成。请回到原来的工作流标签页，再按“重试片段”，已完成的片段会保留。如果那个标签页已经不在，请按“取消序列”后重新生成。",
      dirty_graph:
        "工作流标签页已有内容，此片段会替换它，因此没有生成。请留在生成时使用的标签页，按“重试片段”，若询问是否替换请确认。已完成的片段会保留。",
      invalid_request:
        "此片段的设置未被接受，因此没有生成。请确认“设置”中选择的模型文件都存在，再按“重试片段”，已完成的片段会保留。如果必须更改选择、计划或画布设置，请按“取消序列”，再按“生成已批准的序列”。",
      cancelled:
        "此片段在生成前已被停止。要继续时请按“重试片段”，已完成的片段会保留。如果你已取消序列，请按“生成已批准的序列”。",
      reference_capacity_exceeded:
        sidebarCopy("zh-CN").errorMessages.reference_capacity_exceeded,
      fast_generation_child_mismatch:
        sidebarCopy("zh-CN").errorMessages.fast_generation_child_mismatch,
      queue_failed: sidebarCopy("zh-CN").errorMessages.queue_failed,
      execution_failed: sidebarCopy("zh-CN").errorMessages.execution_failed,
      execution_interrupted:
        sidebarCopy("zh-CN").errorMessages.execution_interrupted,
      stale_graph: sidebarCopy("zh-CN").errorMessages.stale_graph,
      ambiguous_host_ownership:
        sidebarCopy("zh-CN").errorMessages.ambiguous_host_ownership,
      rollback_failed: sidebarCopy("zh-CN").errorMessages.rollback_failed,
      model_choice_drift:
        "当前选择的模型文件，与此序列开始时的不同。请在设置中改回原来的选择，或重新开始序列。",
      child_authority_mismatch:
        "有片段与批准的计划不符。请刷新后重试失败的片段。",
      workflow_identity_changed:
        "准备片段时工作流标签页已变更。请回到原来的标签页后重试。",
      workflow_identity_unavailable:
        "没有打开可写入片段的工作流标签页。请打开工作流标签页后重试。",
      queue_callback_incomplete:
        "ComfyUI 未确认队列提交。请检查队列，然后刷新或重试。",
      terminal_authority_unavailable:
        "片段已完成，但无法确认其结果。请刷新或重新连接。",
      child_release_refused: "无法结束已完成的片段。请刷新后重试。",
      managed_sequence_rejected: "服务器拒绝了此序列步骤。请刷新后重试或取消。",
      prepared_context_rejected: "服务器拒绝了此序列步骤。请刷新后重试或取消。",
      invalid_response: "无法使用服务器的响应。请重新连接；序列可能已过期。",
      unsupported_prepared_context:
        "此片段需要 Text to Video、Image to Video、Last Frame、First-Last Frame，或使用一张参考图片、一个参考视频或两者的 Reference to Video、已声明的来源，以及不超过 4,096 个字符的提示词。",
      sequence_media_binding_missing:
        "请从原始工作流的 Load Image 或 Load Video 节点选择必要的帧、参考图片或参考视频，再重新生成。",
      sequence_media_binding_invalid:
        "请从原始工作流的 Load Image 或 Load Video 节点重新选择计划的帧或参考来源，再重新生成。",
      compile_failed: sidebarCopy("zh-CN").errorMessages.compile_failed,
      film_storage_full: sidebarCopy("zh-CN").errorMessages.film_storage_full,
      sequence_media_changed:
        "已声明的来源（帧、参考图片、参考视频或起始视频）或裁剪已更改。请恢复原始媒体与裁剪后重试。如需使用其他媒体，请取消任何运行中的序列，再重新生成。如果起始视频已更改，请运行工作流的 Context，再点“准备规划上下文”和“创建规划项目”。",
      sequence_media_unavailable:
        "无法使用已声明的来源（帧、参考图片、参考视频或起始视频）。请在原始工作流恢复其 Load Image 或 Load Video 节点与文件，再重试片段或重新生成。如果起始视频很长，请改用较短的剪辑版本，运行工作流的 Context，再点“准备规划上下文”和“创建规划项目”。",
      artifact_content_invalid: "生成的视频未通过验证。请重试该片段。",
      artifact_locator_rejected: "生成的视频文件丢失或已变更。请重试该片段。",
      artifact_store_unavailable:
        "ComfyUI 用户文件夹中的输出存储不可用。请确认该文件夹可写入、有可用空间，并与 input、output、temp 文件夹分开，然后重试。",
      run_authority_mismatch: "运行状态意外变更。请刷新后重试。",
      history_unavailable: "无法读取 ComfyUI 的历史记录。请再次尝试重新连接。",
      history_route_rejected:
        "无法读取 ComfyUI 的历史记录。请再次尝试重新连接。",
    },
  },
  slot: {
    fallback: "状态未知",
    codes: {
      pending: "等待中",
      eligible: "下一个",
      prepared: "准备中",
      bound: "准备中",
      submitted: "已加入队列",
      running: "生成中",
      artifact_verified: "视频已验证",
      succeeded: "完成",
      reused: "已沿用",
      failed: "失败",
      interrupted: "已中断",
      cancelled: "已取消",
      unknown_ownership: "状态未知",
    },
  },
  assemblyState: {
    fallback: "组装状态未知",
    codes: {
      unavailable: "尚未组装",
      planned: "组装已排队",
      running: "组装中",
      cancelling: "正在取消组装",
      succeeded: "已组装",
      failed: "组装失败",
    },
  },
  assembly: {
    fallback: "组装因错误而停止。请重试组装。",
    codes: {
      media_runtime_not_authorized:
        "组装需要已导入的计划，以及在 ComfyUI 主机上启用的可选媒体运行环境。",
      predecessor_not_ready: "所有片段都有完成的视频后即可组装。",
      cancelled: "组装已取消。",
      assembly_authorization_stale: "序列已变更或组装耗时过久。请重试组装。",
      assembly_publication_stale: "组装期间序列已变更。请重试组装。",
      assembly_publication_busy: "组装完成时工作区繁忙。请重试组装。",
      assembly_original_descriptor_mismatch:
        "片段视频在生成后已变更，因此无法用它组装视频。请恢复该文件后重试组装，或在新项目中重新规划视频。",
      assembly_derived_input_failed:
        "无法转换片段视频。请重试组装；若再次发生，请在新项目中重新规划视频。替换片段会使当前计划失效。",
      assembly_cleanup_failed:
        "无法删除临时文件。请检查可用磁盘空间后重试组装。",
      workspace_capacity:
        "工作区存储已满。请让制作导演台页面保持打开并显示 15 分钟，让未使用的项目过期，再重试组装。释放当前项目会移除待组装的片段。",
    },
  },
  importRefusal: {
    fallback: "无法导入输出。请刷新后再试一次。",
    codes: {
      target_unavailable: "无法准备编辑器。请刷新制作工作区后重试。",
      ineligible_or_unsupported: "只能导入已就绪的片段输出。",
      editor_capacity:
        "编辑项目放不下这些视频：最多 3 个视频（含 Context 的参考视频），参考文件合计最多 12 个。",
      invalid_request: "请选择一到三个输出已就绪的片段。",
      workspace_unavailable:
        "编辑器、制作工作区或所选输出已不可用。请刷新后重新选择。",
      conflict_or_replay: "选择后编辑器或制作内容已变更。请在刷新后再次导入。",
      workspace_gone: "制作工作区已不可用。请刷新并选择可用的输出。",
      service_unavailable: "导入需要此 ComfyUI 主机上的媒体工具。",
    },
  },
  editRejected: {
    fallback: "该编辑未应用；编辑器显示当前的时间线。",
    codes: {
      revision_conflict:
        "该编辑送达前时间线已变更，因此未应用。当前显示的是最新时间线。",
      stale_revision:
        "该编辑送达前时间线已变更，因此未应用。当前显示的是最新时间线。",
    },
  },
  editFailed: {
    fallback: "编辑器请求未完成。当前显示的是最后确认的时间线。",
    codes: refusalGroupSentences(REFUSAL_GROUP_COPY["zh-CN"]),
  },
  sourceNotSelectable: {
    fallback: "无法选用",
    codes: {
      capacity_aggregate: "无法选用：已达文件上限",
      capacity_image: "无法选用：已达图片上限",
      capacity_video: "无法选用：已达视频上限",
      capacity_paired_audio: "无法选用：已达音轨上限",
      capacity_audio_total: "无法选用：已达音频上限",
      capacity_standalone_audio: "无法选用：已达音频上限",
      duration_unavailable: "无法选用：无法获取时长",
      missing_duration: "无法选用：无法获取时长",
      timed_duration: "无法选用：视频过长",
      kind_duration: "无法选用：无法获取时长",
      duplicate_source: "无法选用：已选择",
      kind_mismatch: "无法选用：不支持的媒体类型",
      reference_copy_too_large: "无法选用：文件过大",
      reference_codec_unsupported: "无法选用：不支持此视频格式",
      reference_container_unsupported: "无法选用：不是支持的视频文件",
      reference_colour_unsupported: "无法选用：不支持 HDR 或广色域视频",
      reference_too_long: "无法选用：视频过长",
      reference_conversion_failed:
        "无法选用：转换失败。请重新运行工作流后再试一次；若仍失败，请重新导出视频",
    },
  },
  timelineBlocker: {
    fallback: "无法渲染",
    codes: {
      stale_references: "参考素材已变更，请刷新时间线",
      asset_missing: "其来源已不再选用",
      kind_drift: "其来源的媒体类型已变更",
      missing_duration: "无法获取其来源时长",
      source_overrun: "超出其来源的结尾",
    },
  },
  queueBlocker: {
    fallback: "阻止加入队列",
    codes: {
      blocked_unknown: "音轨状态未知；请先选择包含或排除后再加入队列",
    },
  },
  previewUnavailable: {
    fallback: "预览不可用。",
    codes: {
      stale: "预览不可用：片段已变更，请重新打开预览。",
      unsupported: "此来源格式无法预览。",
      too_large: "预览不可用：来源文件过大。",
      too_long: "预览不可用：来源时间过长。",
      busy: "预览不可用：另一个预览正在准备中，请再试一次。",
      cancelled: "预览已取消。",
      timeout: "预览不可用：准备时间过久，请再试一次。",
      play_rejected: "预览不可用：浏览器阻止了播放，请再按一次播放。",
    },
  },
  taskMode: en.taskMode,
  mediaRuntime: {
    fallback: "媒体工具当前不可用，请再次检查。",
    codes: {
      supported_pair_missing: "尚未安装媒体工具。",
      unsupported_platform: "此操作系统无法使用自动设置。",
      unsupported_host: "此 ComfyUI 主机无法运行媒体工具。",
      private_root_invalid:
        "无法使用扩展的媒体工具文件夹，请检查 ComfyUI 用户文件夹。",
      override_incomplete: "主机管理员的媒体工具设置不完整。",
      override_invalid_marker: "主机管理员的媒体工具设置无效。",
      override_invalid_path: "主机管理员的媒体工具设置无效。",
      override_split_directory:
        "主机管理员的媒体工具设置指向两个不同的文件夹。",
      override_unsupported_pair: "主机管理员设置的媒体工具版本不受此扩展支持。",
      local_selection_invalid_path: "所选文件夹中没有可用的媒体工具。",
      local_selection_unsupported_pair:
        "所选文件夹中的媒体工具版本不受此扩展支持。",
      location_writable_by_others:
        "媒体工具或其上层文件夹开放群组或其他人写入。请对两个程序及其所有上层文件夹执行 chmod go-w，或将媒体工具移出 /tmp 这类共享文件夹。",
      selection_invalid_path: "所选文件夹中没有可用的媒体工具。",
      selection_unsupported_pair: "所选文件夹中的媒体工具版本不受此扩展支持。",
      selection_writable_by_others:
        "媒体工具或其上层文件夹开放群组或其他人写入。请对两个程序及其所有上层文件夹执行 chmod go-w，或将媒体工具移出 /tmp 这类共享文件夹。",
      config_corrupt: "无法读取已保存的媒体工具设置，请使用自动设置。",
      config_unsupported: "无法读取已保存的媒体工具设置，请使用自动设置。",
      config_invalid: "无法读取已保存的媒体工具设置，请使用自动设置。",
      invalid_config: "无法读取已保存的媒体工具设置，请使用自动设置。",
      config_conflict: "媒体工具设置已在其他窗口更改，请再次检查。",
      config_write_failed: "无法保存媒体工具设置。",
      write_failed: "无法将媒体工具写入磁盘。",
      discovery_limit: "查找媒体工具未完成，请再次检查。",
      discovery_timeout: "查找媒体工具耗时过久，请再次检查。",
      worker_failure: "查找媒体工具未完成，请再次检查。",
      discovery_in_progress: "正在查找媒体工具…",
      discovering: "正在查找媒体工具…",
      activating: "媒体工具正在启动…",
      activation_failed: "已找到媒体工具，但无法启动，请再次检查。",
      render_qualification_unavailable: "此主机无法提供最终输出。",
      pair_admitted: "媒体工具已就绪。",
      advanced_override_active: "主机管理员的媒体工具设置正在生效。",
      already_available: "媒体工具已可使用。",

      permission_denied: "媒体工具文件夹无法写入。",

      local_selection_active: "当前正在使用你选择的文件夹，请先改用自动设置。",
      media_runtime_busy: "媒体工具正在使用中，请在当前任务完成后再试。",
      runtime_busy: "媒体工具正在使用中，请在当前任务完成后再试。",
      reclaim_unsafe: "较早的副本仍然需要，因此已保留。",
      setup_busy: "另一个媒体工具操作正在运行，请稍后再试。",

      internal_failure: "媒体工具发生错误，请再次检查。",
      invalid_request: "请求未被接受，请再次检查。",
      media_type_rejected: "请求未被接受，请再次检查。",
      origin_rejected: "请求未被接受，请重新加载页面后再次检查。",
      request_too_large: "请求未被接受，请再次检查。",
      transport_failure: "无法连接到 ComfyUI 主机，请再次检查。",
      malformed_response: "无法读取媒体工具状态，请再次检查。",
      unexpected_status: "无法读取媒体工具状态，请再次检查。",
      aborted: "请求已取消。",
    },
  },
  trackKind: {
    fallback: "",
    codes: { video: "视频", audio: "音频", image: "图片" },
  },
  fastGenerationNotice: {
    fallback: "本次无法使用快速生成。",
    codes: {
      fast_generation_lora_missing:
        "找不到此模式的 Lightning LoRA，因此本次以普通模式、按普通模式步数生成。请下载该 LoRA，或更改步数。",
      fast_generation_unavailable:
        "此工作流模板没有快速生成开关，因此本次使用模板自身的步数。更新模板即可启用。",
    },
  },
};

const TABLES: Readonly<Record<Locale, Tables>> = {
  en,
  "zh-TW": zhTW,
  "zh-CN": zhCN,
};

export type PlainReasonKind = keyof Tables;

/** The plain sentence for `code`, or the table's plain fallback; never the code itself. */
export function plainReason(
  locale: Locale,
  kind: PlainReasonKind,
  code: string | null | undefined,
): string {
  const table = TABLES[locale][kind];
  return code != null && Object.hasOwn(table.codes, code)
    ? table.codes[code]!
    : table.fallback;
}

/** Every locale's tables, for the completeness guard in tests. */
export const PLAIN_REASON_TABLES = TABLES;
