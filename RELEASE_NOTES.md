# Release 1.5.0

Linux support for the media tools and the Clip editor, generated transitions between two clips,
longer videos that can start from a video of your own, and repairs to longer videos and the Clip
editor.

## Platforms

Only the platforms named here and in the README are supported.

- **Linux (x86-64).** The media tools, the Clip editor, Production import,
  longer-video assembly, the final render and the output preview work on Linux with media tools you supply.
  The README names the exact build and how the extension checks it.
- **Linux (ARM64).** The same on 64-bit ARM Linux. It was tested on one ARM64 machine without a
  graphics card: setting up the media tools, Production import, putting two clips on the editor's
  timeline, the final render with its preview and download, getting your work back after a ComfyUI
  restart, and joining the segments of a longer video from clips made earlier on another computer.
  Making videos was tested on a second ARM64 Linux computer with a graphics card, using an earlier
  build of this version, not the final one. No longer video has been generated on ARM64 Linux.

**Windows (ARM64).** The media tools, the Clip editor and longer-video assembly are offered on
Windows on ARM, and the final render was tested there on a hosted ARM64 virtual machine without a
graphics card. ComfyUI itself has not been run on a Windows on ARM computer for this release. Local
perception is not available there yet. If you use local perception with 1.4.9 there, under an
emulated x64 Python, stay on 1.4.9.

## Longer videos

- A longer video can go on from the end of a video you already have: pick it with a **Load Video**
  node, then choose it under **Start from a video**. The film holds the new part only; your own video
  is not in it.
- **Assemble sequence** no longer refuses some finished segments, which left the film unjoined.
- Longer videos saved with PyAV 19.1, the library ComfyUI writes video with, are joined again.
  Before, **Assemble sequence** failed on their segments.
- A longer video no longer pauses after fifteen minutes. **Cancel sequence** now frees ComfyUI,
  including a paused sequence whose last segment was recorded before its report was lost.
- A film assembled in **Original size (24 fps)** now keeps its segments' pictures as they are
  instead of encoding them a second time, so it is ready sooner and loses nothing in the join. The
  sound is still cut and encoded once. If the segments cannot be joined that way, the film is
  encoded as before.
- A refused **Generate approved sequence** no longer leaves the sequence panel stuck until you
  reload the page.
- A continuous longer video can be made on a slow machine: a segment that takes longer than 15
  minutes is no longer refused when it finishes. A prepared segment that has to wait more than 15
  minutes in ComfyUI's queue is still refused when it starts.
- A longer video can now carry two kinds of node you add on the model path into every segment, in
  their canvas order and up to four in all: a further **Load LoRA** node (model only) and the
  MiniMax H3 sigma shift (**ModelSamplingMiniMaxH3**). This works in every task mode. A node it
  cannot use is named, and nothing is generated. When a segment cannot start, the sequence panel
  says why.
- In Text to Video longer videos you choose whether a reference picture is made, and you can
  describe its subject, so that the picture does not take the framing of the first shot.
- Longer-video planning keeps your proposal when it first asks for an empty project.
- A project into which you imported a plan no longer keeps asking you to prepare it again; where the
  plan cannot be generated again, the Production page offers a new project.
- Generating from a plan whose film was already finished made every segment again and then failed.
  After a finished run, **Check readiness** and **Generate approved sequence** now stay off;
  [Generating again](docs/USER_GUIDE.md#generating-again) says how to make the film once more. After a
  cancelled run, you can generate again from the same plan; before, that failed until you reloaded
  the page.
- With frames, references or your own video, **Generate approved sequence** now puts your workflow
  back on the canvas before it starts.
- After a longer video, one Run of the workflow left in your tab no longer counts as your own:
  planning from it is refused until you run your workflow again.

## Clip editor

- A video that carries a display rotation, as phones often write for portrait clips, is prepared
  in the background and imported upright.
- When the Clip editor refuses an action, it now says why.
- A video you relink in a project you opened can now be previewed and rendered. Before, it could
  be neither.
- Relinking a video while the editor was still importing another no longer leaves that editor busy,
  refusing every later action.
- Reference videos in MP4, MOV, WebM and Matroska containers with H.264 or VP9 video load into the
  editor. A clip it cannot read directly is prepared in the background, with a progress figure and a
  **Cancel** button. A reference video may now have up to 1,800 frames and last up to 30 seconds
  (before: 512 frames). The original file and the prepared copy are each limited to 64 MiB.
- A source the editor cannot use is listed in the media bin under **Cannot be used**, with the
  reason.
- The Clip editor now accepts videos whose sound timing is uneven, has a gap or starts late, and
  videos whose picture starts late.
- HDR (PQ or HLG) and BT.2020 reference videos are refused with a message, instead of being
  converted with shifted colour. Convert such a video to an ordinary SDR video first.
- The editor takes longer references than a generation does: H3 still takes reference videos of 2 to
  15 seconds, at most three and 15 seconds in total.
- Exporting a film no longer fails when a clip with sound has a frame rate such as 25 or 50.
- The Clip editor can generate a transition between two clips that touch on the **Main** track:
  select the second one and use **Generated transition** in the **Inspector**. It needs ComfyUI
  0.34.0 or later. See
  [Generate a transition between two clips](docs/USER_GUIDE.md#generate-a-transition-between-two-clips).
- If a request for a new transition is refused, an earlier one that is still being generated, or is
  waiting to be placed, is kept, and the editor says that the new one was not started.
- The full editor and the image crop dialog open on ComfyUI frontend 1.62, and editor keys stay off
  the canvas. Older frontends behave as before.
- A film that shows the same full-HD picture more than once, or several large pictures, no longer
  fails in the final render.
- Playback in the Clip editor no longer gets stuck when a video clip plays to the end of its
  file. Before, the picture could stay on one frame while still showing as playing: now and then,
  and every time with some videos below 24 fps.
- In the Clip editor, preview and the final render no longer fail 15 minutes after the Context run
  while you are still editing, when that run had a picture, such as a first frame or a reference
  picture.

## Interface

- In Traditional and Simplified Chinese, notes, field titles and section titles are shown in larger
  or bolder type, so that they are easier to read.
- A Context with dialogue in the prompt text without a language tag (`<d>...</d>` without
  `[Language]`), or with typed dialogue that has no speaker or whose language `auto` cannot tell,
  now appears in the sidebar. Before, the sidebar dropped it without a message.
- A rewrite by **Optimize prompt** or **Refine prompt** that keeps your typed line in a less
  common language, such as Thai or Dutch, can now be accepted. Before, it was refused.
- Several messages no longer ask for a step that the page refuses or that would lose your assembled
  film; after a refused segment they say to retry that segment.
- When the media tools are unavailable, the **Media tools** card now says why.

## Compatibility

- On current ComfyUI, switching between open workflow tabs kept the previous tab's Context and
  Production project on screen, and an action could use them with the canvas of the tab you had
  switched to. A tab switch now resets the Context page, and the Production page shows that tab's
  own project. An edit of the reviewed prompt that you have not applied is kept while you look at
  another open tab, and is there when you return, unless that tab's workflow has changed or App Mode
  was still running when you left. Opening a
  new tab or another workflow file, or going to a tab for the first time since the page was loaded,
  still drops it: apply the edit first. The Clip editor holds one project for the whole page, so
  after a switch it still shows the project it was opened with. An assisted request that is still
  running, or an assisted answer you have not applied, is dropped when you switch tabs.
- Prompts that the extension queues carry a well-formed workflow, so other extensions no longer
  fail on them.
- File paths written the Linux way are now filtered like Windows drive paths, on every system: a
  preview shows `[REDACTED]` in their place, and **H3 Context Audit Override** refuses a reason or
  prompt text that holds one. It also refuses a parent-folder reference written after a space.
- On Linux, group write access to the ComfyUI folder, or to a folder above it, is accepted only when
  that group is yours alone. `ffmpeg`, `ffprobe` and every folder above them must not be writable by
  a group or by others at all. The README gives the details.
- On Linux, the folder `__h3_context` in ComfyUI's user folder is now readable only by the account
  that runs ComfyUI. A backup, a sync tool or another account needs that account or root to read
  it, and opening it again with `chmod` lasts only until the next start.
- Scratch files left behind by a ComfyUI process that was killed are removed, and a process that is
  still running is never touched.
- The media tools the extension runs (FFmpeg and FFprobe) receive only the environment variables
  they need, not the ComfyUI server's whole environment.
- A reference video without colour information and below 720 lines is now read as BT.601, the way
  the browser plays it. 1.4.9 read such an MP4 as BT.709, so the same workflow can show its colours
  slightly differently.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser.

**On Windows x64, set up new media tools after the update.** This release uses the BtbN FFmpeg-Builds
`win64` GPL build `autobuild-2026-11-30-12-45` (FFmpeg 8.1.3) and refuses the gyan.dev
`2026-02-26-git-6695528af6` build that 1.4.9 used, also a copy that an earlier version set up for you.
The reason is security: the old build lacks fixes for out-of-bounds memory access in FFmpeg's MP4
reader and H.264 decoder, and the new build holds them. In **Settings → Media tools**, choose **Open
download page**, download and extract the new archive, then choose its **bin** folder with **Use
folder**. Until then, the actions that need the media tools are unavailable. With the new build,
colours decoded from imported video can differ from 1.4.9 by up to 2 of 256 levels; in our tests they
are identical to those on Linux x86-64.

A longer-video plan that starts from a video of your own is refused by 1.4.9 and earlier; a plan
that does not use this is not affected by it.
A project or saved draft that holds a video of more than 512 frames, or more than 2,048 frames
across its videos, requires version 1.5.0 or later. 1.4.9 and earlier refuse it.

Before 1.5.0, a longer video left out an added LoRA or a different model loader and said nothing.
Some added nodes are now carried (see Longer videos). A node that cannot be carried, such as
another model loader, is named and the video does not start, so a canvas that worked before can
now be refused. Remove the node, bypass it, or connect its source directly, then generate again.

## Known issues

- Some security fixes made in FFmpeg are in no release build yet, so none of the supported media
  tool builds has them, on Windows or Linux. Do not import video files from sources you do not trust.
- A longer video that starts from your video holds the new part only. Only about the last 1.6
  seconds of your video are used, picture and sound. A different shape is cropped to your canvas,
  and a video without sound is continued from its picture alone. Speech at the very start can lose
  its first word.
- App Mode remembers your chosen frames and references by node number. After preparing the canvas,
  loading another workflow or switching to another workflow tab, choose them again before you prepare
  again, or another file can be used without a message.
- After a longer video, the film's tab holds only its last segment's workflow. If you reload the
  page, it can no longer tell that workflow from yours: planning from the last segment's prompt and
  length is not refused, and nothing says so. Before you plan another film, open your saved or
  exported workflow, or use **Start H3 App Mode** in a new workflow tab.
- The direction of travel may not carry across a designed cut. It was seen once, in a 60-second
  film.
- The Clip editor takes at most 3 videos per project, counting Context reference videos and
  generated transitions, so a film of more than three segments cannot be edited or rendered there.
  Use **Download film** to keep a longer film.
- Colour can drift over a long film. The change can be slight and recover in a later segment, or
  the picture can turn clearly warmer and darker partway through and stay that way.
- A speaker's voice can change over a longer video. A later segment hears only the last 1.6
  seconds of the segment before, so a voice is carried on only when the same person is speaking
  there. In a film of about a minute with speech, a voice came to differ from the opening after
  about 40 seconds, and the pronunciation got worse. No way to prevent it is known.
- A project at the largest reference-video limits (three videos of 1,800 frames) keeps 11 undo
  steps instead of 40.
- After **New project**, the **Project title** field keeps the previous project's name until you
  change it, and saving uses that name.
- If the Production page is already open when a Context run finishes, it can stay on its preparing
  line with no button to start; switch to the Context page and back to Production.
- Path filtering knows drive paths, the usual Linux system and user folders, and model, media and
  text files anywhere. A path to another folder of your own is not filtered when it has no such
  file name, is more than 32 folders deep, or is written directly after a Chinese, Japanese or
  Korean character, so check text before you share it.
- With an older workflow template that has no fast generation switch, the step count shown before
  a run can differ from what runs: the run uses the template's own steps.
- On Windows on ARM, local perception is unavailable for now. The final render there was tested on a
  hosted ARM64 virtual machine without a graphics card; ComfyUI itself has not been run on a Windows
  on ARM computer for this release. A Windows on ARM computer that runs an emulated x64 Python 3.10
  or 3.11 used to be treated as an ordinary Windows x86-64 machine; it no longer is.
  If you used local perception on such a computer with 1.4.9, keep 1.4.9 for it. Otherwise
  download the Windows ARM64 media tools that the Media tools card names; the x64 ones you used
  with 1.4.9 are refused.
- On Linux, a media tool that is rewritten in place within one file-system timestamp tick of its
  last change is refused.
- If ComfyUI is closed, or the disk fills, just as the final renderer is being set up, an empty
  folder can stay behind that keeps the final render unavailable after every later start. The editor
  says **Final render unavailable on this host.** and the ComfyUI log says
  `render capability unavailable`. To recover, free disk space, stop ComfyUI and open
  `__h3_context/media-runtime/scratch` in ComfyUI's user folder (or the folder you named in
  `H3_CONTEXT_AUTHORIZED_MEDIA_SCRATCH_ROOT`). On Linux, use the account that runs ComfyUI, or
  `sudo`. Remove a folder named `h3-render-` and 32 characters only if it is empty, or holds nothing
  but an empty `owner.json`. Then start ComfyUI.
- A reference video that has to be converted holds the editor back until the conversion ends. If
  you cancel it, the editor does not load, and opening the editor again starts the conversion again.
  A video that cannot be converted within ten minutes (fifteen for all of them together) keeps the
  editor from loading on every try. No control takes one video out of the editor: to load it without
  that video, take the video out of your workflow and run the Context again.
- When a reference video is converted for the editor, only its first audio track is kept.
- A very dense edit, with many overlays, transitions and titles at once, can be refused when you
  render it. No file is written and nothing is lost.
- On a slow ARM64 computer, a video with very many title lines may reach the final render's time
  limit.
- A Production output that has no colour primaries or transfer tag is refused when you add it to the
  Clip editor.
- In a project you opened, relink missing media before you add a Production output or a
  generated transition. After that,
  **Relink media** is refused until you save the project and open it again.
- If you import outputs with **Import selected to editor** before you have opened an editor, a
  project saved afterwards does not list the original reference files of its segments. Your edit
  and the generated clips are saved.
- **Start H3 App Mode** and a longer-video run write a workflow into your current tab and leave it
  there. With ComfyUI's **Auto Save** on, it can be saved over your workflow file: turn Auto Save
  off first and keep it off until you have closed that tab without saving (**Close anyway** if
  ComfyUI asks). App Mode can also start in a new empty tab.
- A project that uses a still image, or a video that has no kept copy, cannot be previewed or
  rendered after it is opened again. A video of your own loaded through a Context cannot be kept,
  so this includes a transition between two of your videos. Render the film before you close the
  project.
- A longer video can be retried only once, and not at all after you have left it with
  **Continue current segment while I leave** and resumed it.
- If you stop a segment of a longer video with ComfyUI's own interrupt, there is no retry for it.
  Choose **Cancel sequence** and start again; the finished segments are then made again.
- On Linux, an emulated processor is recognised only with kernel 6.1 or newer, and was checked with
  one version of one emulator (qemu). Rosetta for Linux, and an ARM64 environment emulated on an
  x86-64 computer, were not tested.
- Video generation uses the graphics driver, CUDA and PyTorch already installed for ComfyUI. H3
  Context does not install, pin or check them: make sure ComfyUI itself can generate on your
  computer first.
- Under WSL, keep ComfyUI's user directory on the Linux file system, for example in your home
  folder. On a Windows drive mounted in WSL the extension cannot register a finished video; the
  video itself stays in ComfyUI's output folder.
- **Undo** takes a generated transition off the timeline, but its video stays in the editor's media
  list and still counts toward the three-video limit. When the list is full, you cannot generate
  another transition in that project: choose **Redo** to put it back, or add the video from the
  list. For a new one, render what you need, close the editor, choose **Release workspace** and
  start a new editor project.
- A generated transition between two clips that differ a great deal, such as two videos of your
  own with very different content or a fast whip pan, can join with a visible jump. A first try
  that does not connect is generated a second time; if the move still does not connect well, the
  editor says so, and **Undo** removes the transition.
- **Optimize prompt** and **Refine prompt** can change dialogue that you typed into the prompt
  text. Compare the lines before you accept a rewrite.
- A generated transition joins two clips on the **Main** track only. In a few rare layouts, such as
  more than 32 clips after the cut or a dissolve on a locked track just after it, it is refused
  before anything is generated.

# Release 1.4.9

A patch release with fixes for access over a local network, long requests, longer videos and
unsaved work.

## Access over a local network

- When you open ComfyUI over plain HTTP at a LAN address, rendering, title presets, Clip editor
  previews and longer-video preparation now work. Before, they failed there because a browser does
  not offer such a page some of the security functions they used.
- The copy buttons still need HTTPS or a `localhost` address. Over plain HTTP they report that the
  copy failed.

## Long requests

- On newer ComfyUI frontends, long assisted drafts, previews and media setup no longer stop after
  60 seconds.

## Connection drops and busy periods

- **Settings → Recovery metadata** no longer stays on "Recovery unavailable on this host"
  after one failed check; it checks again by itself. The final render's progress keeps updating
  after one failed status check, and the Clip editor's thumbnails, filmstrips and waveforms are
  drawn again after the host has been busy. Before, each of them stopped until you refreshed or
  edited.
- If the connection to ComfyUI drops while an App Mode generation finishes, the sidebar now
  catches up after it reconnects. Before, it stayed on "generating" until you reloaded the
  page.

## Longer videos

- A sequence keeps running when you close the sidebar or open another sidebar tab.
- When you switch to another workflow, the next segment waits. Return to the sequence's workflow
  and resume it; the wait does not use up the segment's retry.
- A sequence started from one workflow tab no longer writes its first segment into another tab you
  switch to before it starts; it waits until you return.
- **Release workspace** and the idle clean-up now wait while a sequence is running, paused or
  failed, until you finish or cancel it.
- After a page reload, the panel says that the sequence was interrupted and that nothing is
  resubmitted.
- Longer videos now use the sampler, scheduler, seed and size you set on the canvas in every
  segment, and Replace canvas keeps them. Where the canvas still holds the template's size, videos
  are generated at 0.6 MP, or in the input image's shape in the first- and last-frame modes; this
  includes workflows saved with earlier versions.
- Before a longer video replaces the workflow in your tab, you are now asked to confirm.
- A cancelled longer-video sequence now says it was cancelled instead of finished.
- **Generate approved sequence** checks readiness again when it starts. Before, a readiness result
  that had expired, which takes about a minute, ended in a generic refusal, and trying again failed
  the same way.
- When a sequence ends, fails or pauses while the sidebar is closed, the segment rows show the real
  state when you reopen it, not the first state they read.
- Returning to a workflow tab now reloads the Production project that tab is bound to. Before, the
  clip editor's **Sequence** tab could say "Production workspace unavailable." and keep saying it.
- When you cancel a sequence while a segment is still generating, that segment's row now follows it
  to its end. Before, the row kept saying "generating" after the sequence said it was cancelled.
- **Apply and queue current H3 graph** on a tab that a longer-video sequence wrote now asks whether
  to replace the canvas or keep it, when the intent or duration in the form no longer matches the
  graph. Before, the prompt failed on the ComfyUI host with an execution error.
- While a sequence is being assembled, the **Sequence** tab now follows the assembly and shows its
  progress and its result without a manual refresh. Before, it kept saying "assembling" until you
  refreshed, and a refused **Cancel assembly** left the panel stuck.

## Clip editor

- A clip whose sound ends slightly before its picture now renders. It is inserted only as far as
  its sound reaches, usually one frame shorter. A clip already on the timeline at full length needs
  a trim first.
- Rendering no longer becomes unavailable when old temporary files have built up in the media
  scratch folder, and the ComfyUI console now says when rendering is unavailable.
- Right after ComfyUI starts, a first import, assembly or preview no longer says that the media
  tools are missing while they are still starting; the panel says when to try again.
- An MP4 reference video with B-frames or without colour tags now loads into the clip editor. The
  editor works from a converted private copy; your file is not changed.
- In the clip editor, a playhead moved on the ruler while the preview is busy or reloading now
  always moves the preview to the same frame, and closing and reopening the editor keeps it.

## Unsaved work

- The browser asks before you leave or reload the page while there are edits that would be lost.
- Opening a project no longer writes a recovery record until you edit something.

## Sidebar

- The sidebar keeps its open view when ComfyUI redraws the sidebar panel.

## Hint text

- Hint text now uses the full panel width, sits further from its control, and stands out from
  labels.

## Assisted authoring

- When a request is longer than the model's context, the message now says about how much to shorten
  it, or that a model with a larger context is needed.
- Assisted Optimize and Refine now show the proposed prompt. Earlier versions reported that no
  reviewable proposal was produced, whatever the model.

# Release 1.4.8

## Studio and Clip editor

- The sidebar and Clip editor share a graphite palette, larger type and raised controls.
- Hints, notices and read-only values look the same across the sidebar and the Clip editor:
  hints are quieter, warnings and errors sit on tinted plates, and values sit in value boxes.
  The Clip editor's clip header shows **Start**, **End** and **Duration** in one box.
- The frosted sidebar title bar contains the page switch. The Context page has numbered stage
  keys, Production uses underlined tabs for its views, and Settings groups related controls.
- The first Context stage is **Any good ideas? / Mode**. Enter your description in
  **Any good ideas?** and open **Idea proposal** with **Understand the idea**.
- The editable prompt in the **Audit / Validate** stage now shows its syntax colours. Before, the
  text was drawn in one colour.
- On/off controls are switches. Use the segment checkboxes to select segments in Production.
  **Inspect**, **Compose from Context**, **Relationship** and **Remove** identify the segment actions.
- Final export uses less memory for eligible non-overlapping placements of a clip with the same
  visual settings on one track. Consecutive clips that use the same audio excerpt can also
  share processing when they have no per-clip audio adjustments.
- When none of the selected segments kept an idea proposal, **Inspect** says so once in a status
  line. Before, each segment showed a warning card reading "Proposal source unavailable".

## Model files

- In **Settings → Models**, choose the files Studio uses from ComfyUI's lists or leave a row
  on **Automatic (official names)**. **Text and frame modes** has **Video model** and
  **Lightning LoRA**. **Reference mode** has **Reference video model** and its own **Lightning
  LoRA**. Under **All modes**, choose the shared **Text encoder**, **Video VAE** and **Audio VAE**.
- **Steps for this LoRA** is shown for each LoRA group. It is the accelerated step count of that
  group, from 1 to 50 (8 by default).

## Fast generation

- Fast generation is on by default. When the mode's **Lightning LoRA** is available, an official
  template in H3 App Mode and in a longer video runs accelerated, at that group's
  **Steps for this LoRA**.
- With fast generation off, or without the LoRA, the run uses normal mode: 20 steps by default,
  from 1 to 50, set with **Normal-mode steps** in **Settings → Fast generation**.
- The first Context stage shows the next run's count beside **Clip duration (seconds)**, as
  **Steps (accelerated)** or **Steps (normal mode)**, and you can change it there. When a run would
  use your own canvas, the canvas's step settings are used and the stage says so.
- A status line beside **Start** and **Execute** names the result and the step count, for example
  **Fast generation: 8 steps** or **Fast generation: unavailable, 20 steps**. When the LoRA is
  not found, a notice says to download it or change the steps.
- A longer video decides each group at **Start** and keeps that decision. If the host can no
  longer supply fast generation partway through, the sequence stops with a notice, and you start
  it again.

## Assisted authoring

- With a local Ollama model, **Optimize prompt** and **Refine prompt** no longer stop at a fixed
  time limit. Studio loads the model once for the action, waits for it to answer, and unloads it
  when the action ends. The action ends when the model answers, when you cancel, or with an error
  if Ollama stops responding. A slow first load on a large model no longer ends the action.
- A model that reports a thinking capability is asked to think before it answers. Only its final
  answer is used. Models that do not report it are asked as before.
- A suggestion that lost a heading the prompt needs is sent back for one repair before it is
  offered. A suggestion that is still incomplete after the repair is not offered.
- A reference image or video you connect in a reference workflow, or add to a film, is now declared
  as `[reference generation]` at the start of the summary of the prompt. Before, the summary said
  the task relationship was not declared.

## Longer videos

- Text to Video plans default to continuous joins inside a shot and cuts at shot changes.
  Choose **Cut here** in the proposal to cut a single boundary or **Cuts only** for the whole plan.
  A Reference set (Ref2VA) plan of two or more segments joins in the same way and keeps your
  references at every boundary; when the host cannot continue a segment, it cuts at every boundary
  instead. Frame modes cut at every segment boundary.
- A Text to Video plan of two or more segments that joins continuously is made consistent by a
  reference picture: when you import the plan, one picture is made from the text of the first
  segment, and every segment carries it. Each segment takes longer. When the picture cannot be
  used, for example because a model file is missing, the plan runs without it and says why.
- **Download film** on the aggregate row under **Outputs** on the **Production** page saves the
  whole assembled film, at any length, as stored. The film is kept only while its project is:
  changing the project's segments, about 15 minutes without activity, releasing the project or a
  ComfyUI restart removes it, so download it to keep it. The aggregate preview now covers films up
  to 60 seconds, up from 30. A film over 30 seconds is previewed at a lower video bitrate.
- Reference set (Ref2VA) plans can be generated as longer videos, with one reference image, one
  reference video or both per segment. Version 1.4.6 could propose and review these plans but
  not generate them. Ordinary references apply to every segment, and a first or last frame only
  to the opening or closing segment. A segment supports at most one image and one video, and a
  frame counts as an image in its own segment. A plan that needs more is refused when it is
  proposed. Keep the declared **Load Image** and **Load Video** nodes, their media and crops
  available throughout generation: Studio checks them when generation starts and before each
  segment.
- **Automatic storyboard** keeps each segment at least 10 seconds long wherever the shot timing
  allows it. A shorter segment remains only where no split avoids it. Fixed segment lengths are
  unchanged.
- The proposed segments appear as cards. Each card shows its prompt in labelled blocks, such as
  **Subjects**, **Scene**, **Sound** and **Music**, instead of one run of text. A block shows up to
  four lines, and **Show full scene** opens the rest. A block with nothing to say is left out, and
  **Sound** reads **Silent** when you asked for a video without sound. A segment whose prompt is
  exactly the previous segment's says **Same scene as segment N** and opens on request.
- The join or cut between two proposed segments sits on a strip between their cards, with its
  **Cut here** or **Restore join** button.
- A storyboard shot you type that holds a line of exact dialogue between `<d>` and `</d>` is kept
  whole, as shots loaded from the Context are: no segment boundary falls inside it. If it is too
  long for one segment, shorten it or move the line into a shot of its own.
- Seam labels reflect the boundary that actually ran. Continuous joins are measured against nearby
  frame changes. Cuts also use the brightness change across the boundary.
- **Check readiness** identifies hard constraints from **H3 Hard Constraint Producer**, subjects
  declared by **H3 Intent Graph Producer**, and segment prompts over 4,096 characters including
  generated labels. Follow the message to revise the shot rows or remove the relevant node input.
- Sequence assembly on Windows supports a ComfyUI user folder at an absolute path of up to 150
  characters with long paths disabled. If assembly fails, the ComfyUI log records the cause and
  stage for troubleshooting.
- Two nodes carry a continuous join between segments: **H3 Context Sequence Continuation Tail**
  supplies the previous segment's picture and audio ending, and **H3 Context Sequence
  Continuation Finish** trims the generated lead-in when needed and keeps the end available for
  the next segment. Sequence preparation supplies their temporary inputs.

## Project recovery on Linux

- On a qualified single-user Linux host, use **Keep recovery metadata** in Settings and
  **Save draft recovery** under **Project file** in Production. Both options are off by default.
- Keeping verified generated clips still requires the Windows media tools. Linux recovery covers
  workspace metadata and editable Production drafts.
- The host must be reachable only through loopback with CORS disabled and no public-origin
  override. Its private user folder must pass ownership and filesystem checks. See
  [Project files](docs/PROJECT_FILES.md#optional-server-recovery) for the supported storage setup.
- A saved recovery covers the acknowledged revision. Select **Restore as a new project** after
  reconnecting to recover that draft.

## Fixed

- Clicking a segment in the Production timeline now focuses it without changing the selection or
  stopping a running sequence. Selection stays disabled while the sequence runs or its assembly is
  pending.
- Assembling a long sequence no longer fails when its segments take more than about a minute to
  process. The time allowed for assembly now follows the size of the plan.
- In the Clip editor, while an icon button's description is open from hovering, **Escape**
  dismisses it. A second **Escape** closes the editor.
- Final export no longer fails with a memory error when one clip is placed many times on a
  track with the same visual settings.
- A plan of ten or more segments, and a later film in the same ComfyUI session, no longer stop
  part-way with an unspecific failure. A finished film's records are released when the next film
  starts.
- A longer video is no longer refused with a generic message once earlier films have filled the
  temporary store of generated copies. The store now holds up to 256 copies and 4 GiB, and a
  full store says so in its own message.
- With ComfyUI frontend 1.61.6 and later, which keeps a separate graph for each open workflow,
  the sidebar follows the workflow you are viewing. Before, it kept watching the workflow you
  left and its inspection went stale. Opening or restoring another workflow no longer abandons a
  generation you did not touch.
- On ComfyUI frontend 1.61, dragging the sidebar's edge to widen it moves the panel from the
  first pixel. Before, the first stretch of the drag, about 330 px in a layout 1,860 px wide,
  moved nothing.
- With ComfyUI frontend 1.61.2 and later, a value Studio sets on a template, such as the
  duration, the loader media, the size scale, a cleared prompt or the output location, is no
  longer put back to its earlier value when the workflow loads.
- **Preview aggregate output** works for an assembled sequence with the default output settings.
  Before, the button was offered, and the preview was refused for a sequence assembled with them.
- Importing more videos into the Clip editor than it holds now says so, in words. Before, it said
  "Only ready segment outputs can be imported."
- Documentation corrections: the guides now state correctly how the paths in the local
  perception settings file are checked, what a project file saves, where a video is retained,
  when a request to a remote provider is repeated, and two developer steps. These statements
  were already wrong in earlier releases.

## Compatibility

- These are the combinations this release was tested on. They are tested combinations, not
  minimum versions. The same list is in the README's [Compatibility](README.md#compatibility)
  section.
  - Longer Text to Video (T2VA) plans were generated on ComfyUI 0.47.0 (v0.47.0 plus 18 commits)
    with frontend 1.60.3: three 5-second segments, with cuts and with continuous joins, assembled
    and imported, and five-segment, 60-second films at 6 steps.
  - Longer videos were also generated and assembled at 8 steps on ComfyUI 0.47.0: Text to Video
    plans of 20 and 60 seconds with a reference picture, with continuous joins and with cuts, and a
    27-second Reference set (Ref2VA) plan with user-supplied references.
  - App Mode, Production, longer videos, the clip editor and Settings were exercised on ComfyUI
    0.47.0 (v0.47.0 plus 18 commits) with frontend 1.60.3, with three clips generated.
  - Fast generation at 6 steps was run on ComfyUI 0.46.0 (v0.46.0 plus 39 commits) with frontend
    1.59.11, for a single T2VA clip and for a two-segment reference-set sequence.
  - Reference-set (Ref2VA) longer videos were generated and assembled at 4 steps on
    ComfyUI 0.42.0 (v0.42.0 plus 50 commits) with frontend 1.57.1: two 5-second segments from one
    image, and three from an image and a video.
  - The sidebar layout was checked, without generating a video, on ComfyUI 0.46.0 (v0.46.0 plus 39
    commits) with frontends 1.59.11 and 1.61.7.
  - Optional recovery on Linux was checked, without generating a video, on a WSL2 distribution with
    an ext4 file system, ComfyUI 0.46.0 and frontend 1.59.15.

## Known issues

- The direction of travel may not carry across a designed cut. It was seen once, in a 60-second
  film.
- The Clip editor takes at most 3 videos per project, counting Context reference videos, so a film
  of more than three segments cannot be edited or rendered there. Use **Download film** to keep a
  longer film.
- Colour can shift over a long film. In the one case measured, a segment of a film made from
  user-supplied references turned slightly cooler, and the next segment recovered.
- After **New project**, the **Project title** field keeps the previous project's name until you
  change it, and saving uses that name.
- With an older workflow template that has no fast generation switch, the step count shown before
  a run can differ from what runs: the run uses the template's own steps.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. A proposal made with a
reference picture, or with continuous Reference set joins, is refused by 1.4.6 and earlier;
proposals made before 1.4.8 keep running as they are. A saved workflow with an
**H3 Context Audit Override** made before 1.4.8 on a graph with plain reference connections asks
for the audit preview to be applied again, because the override reports a stale report.

# Release 1.4.6

## Longer videos on ComfyUI 0.44 and later

- Longer videos are no longer held on ComfyUI 0.44 and later. Version 1.4.5 did not recognize the
  native MiniMax H3 source those versions ship, so it held longer-video generation in T2VA and in
  the frame modes (I2VA, FL2VA and L2VA). This version recognizes it. ComfyUI versions that 1.4.5
  already recognized are handled as before.
- When the extension does not recognize the MiniMax H3 nodes of your ComfyUI, the message now says
  so and what to do: update ComfyUI, and if it is already up to date, update this extension when a
  newer version is available. A single clip in H3 App Mode still works. Before, the message said
  only that the host did not provide every native workflow that sequence generation needs.

## Compatibility

- A two-segment text-to-video-with-audio sequence was generated on ComfyUI 0.46.0 with frontend
  1.59.11, using a 4-step turbo LoRA. This is a tested combination, not a minimum version.

# Release 1.4.5

## Longer videos in the frame modes

- Longer videos can now be generated in I2VA, FL2VA and L2VA, as in T2VA, with cuts between
  segments. The opening frame belongs to the first segment and the closing frame to the last.
  These modes also use ComfyUI's native `MiniMaxH3AddGuide` node, which the readiness check looks
  for.
- Keep the declared **Load Image** nodes, images and crops available on the original workflow
  throughout generation. Frame sources are checked when generation starts and before each segment.
- Ref2VA plans can be proposed and reviewed; sequence generation for that mode is not available
  yet. After a page reload, a running sequence can be viewed but not resumed: cancel it and start
  again.

## Planning longer videos

- In a Ref2VA whole-video plan, a first-frame reference now belongs only to the opening segment and
  a last-frame reference only to the closing segment. Other references still appear in every
  segment. Before, every segment described the same picture as its own first or last frame.
- Planning from the generated storyboard accepts a Context whose plan-level sections, such as the
  summary or the overall soundscape, name a reference or subject label such as `<Picture 2>`.
  Before, it was refused; planning from reviewed rows was not affected.
- A production Context that declares a subject but no dialogue can now be prepared for
  generation. Before, its subject label was refused as invalid.

## Titles

- Titles include the unmodified Noto Sans TC, SC, JP and KR 2.004 regional fonts in regular and
  bold, listed in the **Font** list as **Font 02** to **Font 05** after Noto Sans. Preview and
  final rendering select the same whole-text face: the chosen face when it covers the whole
  title; otherwise kana prefers Japanese forms, Hangul prefers Korean forms, and other text tries
  Noto Sans, TC, SC, JP, then KR.
- CJK italic is refused with a localized explanation; turn off italic. Emoji and other
  uncovered characters remain unsupported. The larger font package is included in the download.
- CJK titles need 1.4.5 or later. A CJK project still opens in 1.4.0 and 1.4.1, but those versions
  refuse CJK title editing and rendering.
- Eight title styles: **Outline**, **Yellow outline**, **Drop shadow**, **Outline and shadow**,
  **Caption box**, **Highlight**, **Inverse box** and **Bold outline**. In the media bin's **Text**
  tab, **Title styles** inserts a title with the chosen style. For a selected title, **Title
  styles** in the Inspector's **Text** tab applies it as one undo step.
- A style sets the weight, fill colour, stroke, shadow, background and background padding, and
  turns italic off. It keeps the text, font, size, alignment and line height.

## App Mode

- When App Mode prepares an I2VA canvas, it no longer leaves the template's resolution selector
  on the canvas unconnected. The output size follows the first-frame image, as before; editing
  that selector had no effect.

## Fixed

- **Start H3 App Mode** on the **Execute / Export** step works on a canvas that App Mode prepared,
  or that already holds a compatible H3 graph. In 1.4.1 and earlier versions, the sidebar asked
  again whether to keep or replace the canvas, and nothing was queued.
- After you crop a first frame, last frame or reference image and prepare the canvas, starting
  from the sidebar works. In 1.4.0 and 1.4.1 the sidebar stopped with an error and nothing was
  queued. ComfyUI's own Run on the same canvas was not affected.

## Windows storage

- Rendering and segment storage handle long Windows paths consistently when staging, publishing
  and cleaning up files. Existing path, identity and no-clobber checks still apply.
- On Windows, final-video rendering needs the ComfyUI folder's absolute path to be at most 96
  UTF-16 code units, so that the longest scratch-stage file path fits within 259. A deeper
  installation is refused before rendering starts, with a message to move ComfyUI to a shorter
  folder. Windows long-path settings do not change this.

## Source checkouts

- Text files in new checkouts now use LF on every platform, including Windows with
  `core.autocrlf=true`. Updating an existing clone needs no extra action. Files the update does
  not change may keep Windows line endings; the extension tolerates them.

## Compatibility

- The frame-mode sequences and the start on a crop-prepared canvas were tested on ComfyUI 0.42.0
  with frontend 1.57.1.

## Developer notes

- `docs/DEVELOPMENT.md` explains how to renormalize a Windows clone made before the LF change.
- A pre-commit hook and a test refuse tracked text files that start with a UTF-8 byte-order mark.
- The clip editor's media transport refuses a video element whose metadata has not loaded, with a
  distinct internal code, instead of waiting for a first frame that may never arrive. Product code
  already waits for metadata, so users see no change.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. The download is larger
because it includes the CJK title fonts. Projects and settings from 1.4.1 open in 1.4.5. The
supported FFmpeg build and platform requirements are unchanged; on Windows, rendering now needs a
ComfyUI folder path of at most 96 characters (see "Windows storage").

---

# Release 1.4.1

## Newer ComfyUI frontends

- App Mode works with ComfyUI frontend 1.56.1 and later. These frontends add the node pack's
  identity (`cnr_id`, `aux_id` and `ver`) beside each node's title in the compiled workflow. 1.4.0
  accepted only the title there, so preparing, connecting or queueing an H3 graph stopped with "The
  visible H3 graph could not be compiled." These three details are now accepted as short text; any
  other addition is still refused. Earlier frontends behave as before.
- The clip editor and image crop open with frontend 1.57.1 and later. These frontends report
  whether ComfyUI's mask editor is open in a different way, so 1.4.0 could not keep its own keys
  apart from ComfyUI's shortcuts there: **Open full editor** said the full editor was unavailable,
  and **Crop image** said the image could not be opened. Both ways are now supported. Keys used
  inside the editor or the crop dialog, such as Ctrl+Z, still stay there instead of changing the
  canvas, and ComfyUI's own shortcuts work again once they close.
- ComfyUI frontends from 1.59.0 no longer mark a dark palette the way earlier frontends do, so
  1.4.0 showed the sidebar, crop dialog and clip editor in light colours even with a dark palette.
  They now also read the palette's colour scheme, and earlier frontends' dark-palette marker works
  as before.
- Frontend 1.57.1 and later lay out the side panels differently, so 1.4.0 lost the sidebar's width
  limits there: it kept its minimum width in a narrow window and could reach past the window edge.
  The sidebar now finds both panel layouts and stays within the window and clear of a panel open on
  the other side. It keeps its usual minimum width when the window has room.
- On earlier frontends, a sidebar at its minimum width could stay too wide after the window was
  made narrower, and reach past the window edge until the window was widened again. It now follows
  the window in both directions, on every frontend.

## Clip editor

- Hover descriptions of icon buttons keep a readable width, up to the space the editor shows. A
  button alone in its group used to squeeze its description to the button's width, which split
  words across lines.
- The empty preview monitor and empty timeline tracks now say to click a thumbnail in **Media**,
  which adds it to the timeline. They no longer mention a **+** button that the media bin does not
  show. The hints are updated in English, Traditional Chinese and Simplified Chinese.

## Language setting

- **Settings → Language** lists the Traditional Chinese option as 正體中文, in every interface
  language. The saved setting is unchanged, so an existing choice stays selected.

## Compatibility

- The clip editor, image crop and App Mode were tested on ComfyUI 0.42.0 with frontend 1.55.18 and
  with frontend 1.57.1, including the light and dark palettes and narrow windows.

## Package links

- The package's repository, documentation, issue tracker and icon links now use the repository's
  current name, `MiniMaxH3-Studio`, so they no longer go through GitHub's redirect from the old name.
  The Comfy Registry name **ComfyUI-MiniMaxH3-Studio** is unchanged.

## Developer notes

- Browser tests model both side-panel layouts and both palette signals, and narrow and widen one
  page step by step instead of only loading it at each size. Unit tests cover both ways the host
  reports the mask editor and the node pack details in compiled workflows.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. Project, settings and other
public data formats are unchanged from 1.4.0. The supported FFmpeg build, platform requirements and
storage requirements are unchanged.

---

# Release 1.4.0

## Clip editor transitions

- The Transition tab offers four directional wipes beside **Cross dissolve**: wipe from the left,
  right, top or bottom. A wipe uses the same transition length in frames, and the final video
  closely matches the browser preview.
- The final render now encodes H.264 at a fixed constant quality (CRF 18) instead of the encoder
  default, so flat colours match the preview more closely. Exported files can be larger.
- When a dissolve or wipe is refused, the Inspector now says it needs an enabled clip on a lower
  track that plays for the whole transition, and a length this clip allows.

## Clip editor titles

- **Add title** and the Inspector's title text and style changes refuse characters that the
  bundled Noto Sans fonts cannot draw, such as Chinese, Japanese, Korean or emoji. The reason is
  shown in English, Traditional Chinese and Simplified Chinese, and the text you typed stays in
  place. Before, such a title was accepted and only the final render failed.
- A title like this from an older project still opens and can be moved, trimmed or deleted, but
  it still cannot be rendered. If a final render fails for this reason, the message now says so.

## Compatibility

- The clip editor opens with ComfyUI frontend 1.55.11 and later, which current ComfyUI versions
  require. These frontends changed how the graph canvas is exposed, and 1.3.2 and earlier could
  not open the editor there. Older frontends work as before.
- The clip editor and image crop were tested on ComfyUI 0.41.0 with frontend 1.55.18.

## App Mode sources

- **Start H3 App Mode** and **Replace canvas and start H3 App Mode** prepare I2VA, FL2VA, L2VA and
  Ref2VA canvases before a source is chosen. The official template's **Load Image** nodes are kept
  and hold the template's sample images until you set your own. Queueing works as before; for
  Ref2VA, choose the references in the pickers before queueing.
- When a source list is empty, the sidebar names the node to add to the main canvas (outside
  subgraphs). After preparation it lists which **Load Image** nodes still hold the template's
  samples. This guidance stays in place when ComfyUI rescans the graph, in English, Traditional
  Chinese and Simplified Chinese.

## Image crop

- **Crop image** beside a first frame, last frame or reference image opens a crop dialog. Drag the
  rectangle or its eight handles. The arrow keys move a focused rectangle by one source pixel, or
  ten with Shift; on a focused handle they resize by the same amount in Free mode, and in whole
  ratio steps with Original or a fixed aspect ratio. Choose Free, Original or a fixed aspect ratio,
  then **Apply**. The source row shows the cropped size. To remove a crop, choose **Reset**, which
  returns the rectangle to the full image, then **Apply**.
- Starting or replacing a canvas inserts one native **Crop Image** node per cropped source, before
  all of its consumers. On an existing canvas, edit that visible node directly. Videos and audio
  have no crop action, and changing modes or removing the image clears its crop.
- In I2VA the output follows the crop's aspect ratio. In FL2VA and L2VA the output size comes from
  the canvas resolution setting, so choose a crop ratio that matches it.
- A crop is applied only when the canvas is prepared. While a crop is applied, **Execute** asks you
  to use **Start H3 App Mode** or **Replace canvas and start H3 App Mode**, or to reset the crop.
- Opening the dialog reads the image from your ComfyUI host into the browser. App Mode writes no
  image file; ComfyUI's crop node may save a preview of the cropped picture in its temporary
  folder. A host without the native Crop Image node cannot prepare a cropped canvas.

## Model loaders

- App Mode identifies each official H3 loader by the complete set of official file names for its
  role, including loaders inside nested or promoted widgets.
- It keeps the template's own choice when that file is installed in any subfolder; otherwise it
  uses another installed official variant for the role, such as the int8 convrot video VAE or the
  pruned w6a8 FL2VA and Ref2VA models. If none is installed, the loader is named as a warning as
  before.

## Assisted authoring

- **Refine prompt** follows instructions that ask for camera moves or cuts between shots. The
  request counts at every check of the suggestion, including after you edit or accept it. An
  explicit static-camera, no-cuts or single-shot restriction still wins, and dialogue, on-screen
  text, reference labels, roles and timing stay exact.
- A suggestion that drops, adds or reorders a reference label gets the single repair attempt, which
  asks for the original labels; if they are still wrong, the suggestion is refused.
- A suggestion that would change protected text, change the references or fail the audit is
  refused with a specific message, and your prompt is left unchanged. **Optimize prompt** behaves
  as before.
- **Optimize prompt** and **Refine prompt** keep required content that is already in the prompt and
  never add forbidden content. The check runs on the first suggestion, its single repair, your
  edits and acceptance; a suggestion that would break it is refused with its own message. Problems
  already present in your prompt are not blamed on the suggestion and stay fixable.

## Platform

- The prompt pipeline supports Windows, Linux and WSL. The editor, Production import, assembly and
  final rendering still need Windows x64 with 64-bit Python and the supported FFmpeg build, and
  durable recovery still needs its qualified Windows host. Linux support for these features is
  coming in an upcoming update.

## Developer notes

- Browser test failure evidence now includes bounded, sanitized presentation stage clocks for the
  integrated navigation and continuous preview journeys, and the test job log keeps numeric
  summaries of the same stages. Reports omit prompt, media, path, URL and credential content. This
  improves diagnosis; no performance budget changes.

## Repository name

- The GitHub repository is renamed from `ComfyUI-MiniMaxH3-Studio` to `MiniMaxH3-Studio`. GitHub
  redirects the old address, so existing clones, remotes and links keep working, and an existing
  installation folder can keep its name. The Comfy Registry name **ComfyUI-MiniMaxH3-Studio** and
  the `minimax-h3-studio` install name are unchanged.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. Project format version 1 is
unchanged, but a project or saved draft that uses a directional wipe needs 1.4.0 or later; 1.3.2
and earlier refuse it rather than dropping the wipe. The supported FFmpeg build, platform
requirements and storage requirements are unchanged from 1.3.2.

---

# Release 1.3.2

## App Mode output verification

- App Mode runs finish on current ComfyUI versions. ComfyUI now annotates each saved video entry
  with media details and, when its asset system is enabled, an asset identifier. 1.3.0 accepted
  only the exact earlier entry shape, so it ignored the saved video, and the finished run stayed at
  "Verifying the exact saved output" indefinitely.
- Saved video entries are read by their file name, folder and output type; any other detail is
  ignored and never stored.
- If ComfyUI's saved-video message is missing or not recognized when the run finishes, the sidebar
  reads that run's ComfyUI history for up to about 16 seconds. Exactly one saved video completes
  the run through the same verification as before. Otherwise the run ends with the existing "could
  not be verified safely" message and **Continue with native nodes**; the saved file is left
  unchanged and nothing is queued again. A saved-video message that arrives while the sidebar is
  still waiting still completes the run.

## Reference limits

- The Reference Registry, reference normalization and reference-set authoring refuse more than
  three audio tracks in total, including video soundtracks. The Registry node refuses before
  generation starts; authoring refuses when a source is added or restored. Before, canvas graphs
  could pass up to six audio tracks, and only the native adapter refused them when the run reached
  it. The sidebar limits and the native node are unchanged.

## Developer notes

- Tests decode the current ComfyUI saved-output shape. A model-free host row decodes the host's real
  saved-output message and history record. The weight-backed sample also checks that the sidebar
  reaches its finished state.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. Project, receipt and settings
formats and the other public data formats are unchanged from 1.3.0. A graph that passes more than
three audio tracks in total to the reference nodes was already refused by the native adapter; it is
now refused before generation starts, with a message naming the audio limit.

---

# Release 1.3.0

## Reference generation

- Ref2VA now executes linked image, video and audio references from the sidebar and bundled
  Reference graphs. The Reference Registry accepts the individual numbered inputs created by
  these graphs while preserving callers that provide grouped reference values.
- Select up to 9 images, 3 videos and 3 standalone audio references. The combined limit is
  12 files and 3 audio tracks, including soundtracks taken from videos. At least one image or
  video is required in the sidebar. Video soundtracks are included for all selected videos or
  excluded for all; a selection that exceeds the combined limits is refused before execution.
- Reorder or remove individual references with keyboard-accessible controls. Source chips and
  final labels show their order before graph application, and each new loader occupies its own
  row. Paired soundtracks keep their video identity; standalone audio numbering stays independent.
- Ref2VA duration hints are guidance for preparing inputs. Selecting canvas nodes does not read
  their media files or verify their duration.

## Sequence assembly

- New assemblies default to **Original size (24 fps)**: the segments' common original size,
  24 fps video and 32 kHz stereo audio, with one aggregate video encode. Segments with mismatched
  sizes are refused. The previous **512 × 512 (30 fps)** format with 48 kHz stereo sound remains
  selectable before assembly.
- View a per-cut report after assembly. **smooth**, **visible change** and **not measured** are
  bounded measurements of the segment boundary, not guarantees of visual/audio continuity.
  Assembly still joins independently generated segments and does not create new transition frames.
- A sequence that finishes before the media runtime activates now offers assembly after the
  runtime becomes available and Production is read again. Runtime checks remain non-blocking.
- English assembly inputs show segment and cut counts without fixed plural nouns. Both Chinese
  translations keep their existing meaning.

## Developer diagnostics

- Browser test failure evidence includes bounded, sanitized presentation timings for the current
  interaction phase. Reports omit prompt, media, path, URL and credential content. This improves
  diagnosis; no presentation-time budget or performance guarantee changes.
- Frontend unit tests use a bounded worker pool so evidence collection keeps its original deadline.
- Sequence browser fixtures use the current assembly profile contract and cover unavailable,
  ready, running and completed states. Executable admission comments now state the integrity
  threat model and the limits of the Windows read pin; the mechanism is unchanged.
- Workspace maintenance tools bind removal to a reviewed manifest, reverify quarantined entries
  before resumed removal, and handle WSL links explicitly while refusing unproven reparse tags.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. Save editable projects and
preserve media separately before updating. Project format version 1 and its existing title
decoration compatibility remain unchanged. Assembly receipts use the new version 2 profile/cut
report contract; older software that understands only version 1 refuses the new receipts.

Use the current bundled reference examples. For an older saved API prompt, connect each reference
to its own numbered Registry input instead of placing multiple links inside one input value.

The editor's final render remains 1920 × 1080 at 24 fps and is separate from sequence assembly.
The supported FFmpeg build, native Windows media/recovery requirements, manual tool setup and
local-only perception setup are unchanged. Longer-video sequence generation remains limited to
text-to-video plans; this release does not enable continuous-sequence generation or qualify new
hosts or models.

---

# Release 1.2.1

## Manual media tools setup

- The extension no longer downloads, extracts or installs FFmpeg. **Settings → Media tools**
  replaces in-panel installation with a manual setup guide: **Open download page** opens the
  exact release page in your browser, and the card shows the archive name and its SHA-256 with a
  copy button.
- Enter the extracted **bin** folder and choose **Use folder**. Both programs are verified against
  their fixed digests before the selection is saved. A supported pair in your Python environment
  or on `PATH` is still found automatically; choose **Check again** after changing `PATH`.
- A **?** button beside **Media tools** explains download, checksum verification (with Windows
  commands), extraction, folder selection and why other builds are refused. It is available in
  English, Traditional Chinese and Simplified Chinese.
- After you select the tools, retry the original media action yourself; it is not resumed
  automatically.
- Clean up known earlier setup leftovers only when requested, preserving unknown files and any
  parked runtime without a verified replacement.

## Sequence assembly fix

- Sequences built from your own ComfyUI video generations now assemble. Earlier versions
  refused these segments: first because of the color tag ComfyUI writes into its video files,
  and then, for 5-second and 15-second segments, because the file states its length rounded to
  the millisecond.
- Segments with that color tag are converted to the standard video color space while they are
  prepared for assembly. Segments that are already standard are prepared as before.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. Tools that 1.2.0 or an
earlier version already installed are still discovered and verified; no action is needed. The
supported build, platforms and project format are unchanged from 1.2.0.

---

# Release 1.2.0

## Titles and editing

- Add strokes, sharp shadows and background padding to titles. Enable or reset
  each decoration separately while preserving the other text settings.
- Preserve literal line breaks, including blank and trailing lines, in both the
  browser preview and native rendering. Text alignment places individual lines
  inside the title canvas; clip alignment places the whole canvas.
- Save accepted decoration settings in project files and acknowledged draft
  recovery, with the existing undo/redo behavior.
- Rename the ripple toggle to **Ripple edits**. Trims and ripple deletes keep
  their existing edited-track scope, including supported overlay tracks.
- Separate timeline viewport, gestures, transport and presentation responsibilities
  while preserving the existing editor commands and interactions.
- Reuse unchanged clip controls while keeping clip identities and action handlers
  synchronized with the current editor state.

- Reduce repeated redraws of unchanged timeline, monitor and media controls during
  edits. Keep seeking and toolbar actions synchronized with the current editor state.

## Optional local perception

- Configure the existing qualified visual or audio profile through an
  operator-owned startup file, or keep using the existing programmatic host
  registration. Configuration is separate from assisted-authoring provider settings.
- Inspect finite local-perception readiness in Settings. The status read does not
  launch a model, edit host paths or install dependencies.
- Queue the full-reference visual timeline when a qualified connected visual result,
  the configured local profile and explicit user consent are available. The resulting
  timeline remains partial.
- Finish owned process termination before cleaning its temporary files, preserving
  cancellation and cleanup failures.

## Developer tools and distributions

- Strengthen Windows validation, subprocess accounting and CI admission while
  preserving complete test identities and native result reporting.
- Provide independently stated native-behavior oracles and explicit catalogue gaps.
- Check declared public Python interfaces against the released baseline with the
  static consumer compatibility tool.
- Separate Production assembly execution and media-use responsibilities without
  changing public generation or persistence contracts.
- Refresh generated contracts, inventories, fingerprints and provenance from their
  actual inputs, with a clean fixed point and explicit failure reporting.
- Keep public source distributions complete for developers, including tests and
  support inputs, while omitting private maintainer material. Preserve executable
  source semantics through public comment/docstring redaction and audit the actual
  source, wheel and Registry archives.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. Save editable
projects and preserve media separately before updating.

Project format version 1 remains in use. Existing 1.1.0 project documents remain
readable. A project using the new optional title decoration members requires the
current reader; 1.1.0 readers refuse those members rather than silently discarding
them. Project files do not embed media or restore execution permissions.

The prompt pipeline supports Windows, Linux and WSL. Local perception execution
in this release supports only its qualified native Windows setup. The editor,
Production import, assembly, native rendering and durable recovery retain their
existing Windows and trusted-local-host requirements. This release does not extend
those features to Linux or WSL. Models and dependencies are never downloaded or
installed automatically; provider permission and costs remain under user control.

---

# Release 1.1.0

This release collects the completed improvements since 1.0.0, including the assisted-authoring
updates previously delivered in 1.0.2.

## Projects and recovery

- Save and open editable `.h3proj` files containing accepted Production and editor data, including
  segment relationships, storyboard, tracks, cuts, titles, transforms, effects and clip audio.
- Keep documents editable when media is missing. Explicitly relink compatible retained videos
  after current-byte and timing-profile verification; opening a file does not start work.
- Separately opt in to content-free workspace metadata, verified generated-video retention or
  editable draft recovery. All three settings are off by default.
- Recover acknowledged drafts and bounded data-only undo/redo as a new project after a restart,
  without restoring execution permissions. Pending tracked server drafts are protected from
  workspace expiry; browser-only edits are not presumed saved.
- Generated-video working copies now live outside ComfyUI's served directories. Original outputs
  are unchanged, and cleanup is bounded to recognized dead-owner storage.

## Editor and playback

- Adjust each main-track video's volume, mute and fades in the Inspector, browser preview and
  final render. Overlay videos remain silent; separate audio tracks are not supported.
- Preserve compatible preview resources through edits, prepare playback before use, and improve
  picture/audio handoff at adjacent cuts without keeping revoked sources current.
- Make title insertion atomic, explain unavailable insertion, and improve media-bin dragging
  with owned cancellation.
- Keep timeline shortcuts usable after toolbar actions and contained within the editor, and close
  clip/track menus on an outside press.
- Align the current native renderer qualification, packaged assets, import boundaries and
  downstream artifact guards without weakening source or executable verification.

## Prompt writing and provider setup

- Separate provider connections from exact model selection. Reload models without losing a still
  available selection, and show provider-reported dates, limits and lifecycle information.
- Support local Ollama and observed Gemini assisted execution; OpenAI and Anthropic retain model
  discovery and readiness checks. Provider permission remains explicit and text-only.
- Add guided prompt refinement while preserving exact dialogue, visible text, reference roles
  and timing. Review typed semantic suggestions, including one bounded repair for invalid output.
- Preserve local edits, focus, text selection and scroll position across Reader and comparison
  views. No suggestion is accepted automatically.
- Carry speaker identity and delivery through dialogue prompts, retain usable language tags and
  restrict reference perception to the conditioned footage actually used by generation.

## Compatibility and distributions

- Accept POSIX host roots for verified generated-video closure instead of applying the Windows
  drive-path grammar to Linux hosts. Storage refusals now report the correct category and remedy.
- Build complete Python source distributions from reviewed public tracked sources, including
  developer tests, compressed fixtures, frontend inputs, tooling and governance data.
- Exclude ignored/private records, installed dependencies, caches and stale build metadata from
  public artifacts. Issued source distributions support hash-verified Git-less rebuilds.
- Independently audit actual source, wheel and Registry payloads for required files, exact source
  bytes and unsafe paths. Keep public release automation and its declared helpers available.
- Refresh the README and public guides for the current project, storage and compatibility behavior.

## Upgrade and limits

Replace the complete package, restart ComfyUI and refresh the browser. Save editable projects and
preserve media separately before updating; a ComfyUI workflow does not back up the editor timeline.

The prompt pipeline supports Windows, Linux and WSL. The editor's native media tools, Production
import, assembly and final rendering still require Windows x64 and the qualified FFmpeg build.
Durable metadata, retained videos and draft recovery require a trusted single-user loopback Windows
host with fixed local NTFS storage, no permissive CORS and no public-origin override. POSIX root
admission does not qualify Linux rendering or durable recovery.

Project files do not embed media. Recovery covers only the acknowledged revision and is not a
zero-loss, power-loss or cloud-backup guarantee. Provider/model installation, live generation and
provider costs remain under the user's control.
