# User guide

How to create clips, work in Production, edit and render, and make longer videos with
MiniMaxH3-Studio. Installation, limits and troubleshooting are in the [README](../README.md).

## Contents

- [Create a clip](#create-a-clip)
  - [Task modes and references](#task-modes-and-references)
  - [Crop frame and reference images](#crop-frame-and-reference-images)
  - [Dialogue and exact text](#dialogue-and-exact-text)
  - [Duration](#duration)
  - [Review the prompt](#review-the-prompt)
  - [Start H3 App Mode](#start-h3-app-mode)
  - [Model files](#model-files)
  - [Fast generation](#fast-generation)
  - [During and after a run](#during-and-after-a-run)
- [Production](#production)
  - [Project and segments](#project-and-segments)
  - [Arrange and generate segments](#arrange-and-generate-segments)
  - [Previews and idea proposals](#previews-and-idea-proposals)
- [Clip editor](#clip-editor)
  - [Open the editor](#open-the-editor)
  - [Layout](#layout)
  - [Media bin](#media-bin)
  - [Timeline](#timeline)
  - [Keyboard shortcuts](#keyboard-shortcuts)
  - [Inspector](#inspector)
  - [Generate a transition between two clips](#generate-a-transition-between-two-clips)
  - [Preview monitor](#preview-monitor)
  - [Render the final video](#render-the-final-video)
  - [Keeping your work](#keeping-your-work)
- [Longer videos](#longer-videos)
  - [Plan in Production](#plan-in-production)
  - [Continuous joins](#continuous-joins)
  - [Start from a video of your own](#start-from-a-video-of-your-own)
  - [A reference picture keeps a long film consistent](#a-reference-picture-keeps-a-long-film-consistent)
  - [Write a storyboard script](#write-a-storyboard-script)
  - [Generate and assemble in the editor](#generate-and-assemble-in-the-editor)
    - [Generating again](#generating-again)

## Create a clip

<p align="center">
  <img src="../assets/app_mode.jpg" alt="The Context page of the MiniMax H3 Studio sidebar" width="75%">
</p>

The **Context** page walks through five stages, shown as numbered tabs:
**Any good ideas? / Mode**, **Media / Roles**, **Understand / Plan**, **Audit / Validate** and
**Execute / Export**. You can also simply fill in the request and choose **Start H3 App Mode**.
Describe the video in **Any good ideas?**, which takes up to 4,096 characters. The same stage
shows the step count of the next run, beside the [duration](#duration).

### Task modes and references

| Task mode | You provide                                                           |
| --------- | --------------------------------------------------------------------- |
| T2VA      | Text to video: a description only                                     |
| I2VA      | Image to video: a **First frame source** in a **Load Image** node       |
| FL2VA     | First and last frame: two different images in two **Load Image** nodes  |
| L2VA      | Last frame: a **Last frame source** in a **Load Image** node             |
| Ref2VA    | Reference set: an image, a video and/or audio, each with a clear role |

Sources are **Load Image**, **Load Video** and **Load Audio** nodes on the main canvas, outside
subgraphs. You can choose existing sources, or leave the sources unchosen and use **Start H3 App
Mode** or **Replace canvas and start H3 App Mode** to place the template's loaders. A frame you
leave unchosen uses the template's own **Load Image** node, which holds a sample image until you set
yours there. If you choose both frames for FL2VA, they must be two different **Load Image** nodes.
Set the images in those **Load Image** nodes before choosing **Apply and queue current H3 graph**.
For Ref2VA, also choose the references in the pickers before queueing. The sidebar does not upload
files.

For a reference set, choose up to nine images, three videos and three standalone audio files under
**Reference images**, **Reference videos** and **Reference audio**. Add sources in order; the arrow
and remove controls update their labels as you edit. The total limit is 12 files and three audio
files, including video soundtracks. Audio cannot be the only reference in the sidebar; add an image
or a video. Once a reference video is chosen, **Reference video soundtrack** appears with three
options: **Submit all selected videos’ own soundtracks** (the default), **Do not submit
soundtracks** and **Soundtracks unavailable**. The last two both leave the soundtracks out, and the
first is disabled when including them would exceed the file or audio limits. Each video or audio
clip should be 2–15 seconds, with at most 15 seconds per kind in total. The live counter includes
submitted soundtracks.

Roles and order are never guessed: a missing or conflicting role is reported so you can fix it.

### Crop frame and reference images

Choose an image source, then use **Crop image** beside a first frame, last frame or reference
image. Drag the rectangle or its eight handles. The arrow keys move a focused rectangle by one
source pixel, or ten with Shift. On a focused handle they resize by the same amount in Free mode,
and in whole ratio steps with Original or a fixed aspect ratio, always within the image. Choose
Free, Original or a fixed aspect ratio, then **Apply**. The source row shows the cropped width and
height. To remove a crop, choose **Reset**, which returns the rectangle to the full image, then
**Apply**.

In I2VA, the output follows the crop's aspect ratio; in FL2VA and L2VA, the output size comes
from the canvas resolution setting, so choose a crop ratio that matches it.

Starting or replacing a canvas inserts one native **Crop Image** node per cropped source, before
all its consumers. On a canvas that is already prepared, **Crop image** is unavailable; edit that
visible node directly. Videos and audio have
no crop action. Changing modes or removing an image clears its sidebar crop. A host without the
native Crop Image node cannot prepare a cropped canvas.

With a crop applied, prepare the canvas with **Start H3 App Mode** or
**Replace canvas and start H3 App Mode** in **Any good ideas? / Mode**, or reset the crop, before
using **Execute / Export**.

### Dialogue and exact text

The sidebar has no fields for dialogue or exact text. Enter them on the canvas, in the **H3 Hard
Constraint Producer** node, and connect its `hard_constraints` output to the optional
`hard_constraints` input of **H3 Context Request** (see [Canvas nodes](../README.md#canvas-nodes)). Its
`dialogue`, `visible_text`, `required_content` and `forbidden_content` inputs hold dialogue,
on-screen text and anything that must or must not appear. They are kept word for word.

For dialogue the node also has:

- `dialogue_language`: `auto` or one of Arabic, Chinese, English, French, German, Italian, Japanese,
  Korean, Portuguese, Russian and Spanish. `auto` recognizes Korean, Japanese and Chinese from
  their scripts; other scripts stay untagged with a warning. The spoken words never change;
- `dialogue_speaker`, as a short identity phrase such as `the guide`;
- `dialogue_delivery`: `on_screen` for spoken on screen, or `voiceover` for an off-screen voice (the
  speaker's lips stay closed).

### Duration

Enter **Clip duration (seconds)** as a whole number from 4 to 15 (default 5). The extension converts
it to a length H3 can produce and shows the delivered seconds and frame count.
**Start H3 App Mode** stays disabled until that is resolved; if it fails, choose **Retry duration
resolution**. The workflow uses this one duration everywhere, so there are never two conflicting
length settings.

Beside it, **Steps (accelerated)** or **Steps (normal mode)** shows the step count the next run of
the chosen task mode will use, from 1 to 50. Changing it there changes the same setting you see in
**Settings**. When the run would use the canvas you already have, a notice says that it uses the
step settings on your canvas; to use the step settings here, open a new workflow in ComfyUI and
prepare it.

### Review the prompt

Once App Mode has prepared the graph and its Context, the numbered tabs fill in. **Understand /
Plan** shows the plan behind the prompt. **Audit / Validate** holds the prompt and the validation
diagnostics. **Execute / Export** shows the validation status and guide readiness. Fix errors
before queueing. Warnings point out uncertainties you may accept. In **Audit / Validate**, hover
over an action icon or focus it with the keyboard to see its name.

- type `@` in the prompt to insert a reference;
- edit the prompt, give a **Revision reason** and choose **Stage revision**, then choose
  **Validate revision** to check it;
- **Copy prompt**, **Export JSON** or **Import JSON**;
- choose **Optimize prompt** when [assisted authoring](../README.md#assisted-authoring-optional) is set up, then
  edit, accept or reject the proposal;
- open **Revision instruction** to request wording, style, camera moves or cuts between shots and
  choose **Refine prompt**;
- use **Reader** for the complete prompt, or **Compare with current report** for an active AI proposal.

**Guide readiness** is a separate check against the official H3 prompt guide: **Ready** means every
known requirement is covered, **Incomplete** means something the guide expects is missing, even if
the prompt is valid. Neither judges visual quality.

### Start H3 App Mode

**Start H3 App Mode** writes the official ComfyUI MiniMax H3 workflow for your task mode onto the
active workflow tab, without queueing it. Save any unsaved workflow before starting. To try the
official template separately, open a new empty workflow tab and make it active first. If ComfyUI's
**Auto Save** is on, do that or turn Auto Save off: it can otherwise write the official workflow
over your saved file. To connect your own H3 workflow instead, keep its tab active and use the
Connect option below.

App Mode uses these official templates:

| Task mode         | Official template                 |
| ----------------- | --------------------------------- |
| T2VA              | `video_minimax_h3_t2v`            |
| I2VA, FL2VA, L2VA | the `video_minimax_h3_i2v` family |
| Ref2VA            | `video_minimax_h3_r2v`            |

App Mode fills model loaders using [**Settings → Models**](#model-files). For a row set to
**Automatic (official names)**, App Mode keeps the template's official file if it is installed
or uses another installed official variant for that role. If no official file matches, App Mode
shows a warning and leaves the loader for you to fill on the canvas. ComfyUI checks the models
when the workflow is queued. The workflow is a normal ComfyUI graph that you can inspect and
change. Queue it with **Apply and queue current H3 graph** or ComfyUI's own Queue button.

If the canvas already has nodes, App Mode asks first:

- **Replace canvas and start H3 App Mode** replaces the graph in the active tab with the official
  workflow. Download a copy of the current workflow with ComfyUI's **Export** before choosing it.
  That tab still has your file's name afterwards: do not choose plain **Save** there. To keep the
  new canvas, use **Save As** with a new name, which opens a second tab, and close the first one
  without saving;
- **Connect and queue current canvas** keeps your graph, connects the prompt to the H3 generation
  node you choose, applies explicit file choices from **Settings → Models** and queues it once.
  Rows set to **Automatic (official names)** keep the graph's own files.
- **Keep canvas and exit H3 App Mode** leaves the current canvas untouched and exits App Mode,
  without queueing a run.

Connect adds the prompt connection and queues a run; Keep makes no canvas changes. Neither choice
saves a backup of your workflow, so save unsaved canvas work with ComfyUI's own save before you
choose. If your file should stay as it was after **Connect**, use **Save As** with a new name and
then close the first tab without saving. With ComfyUI's **Auto Save** on, turn it off before you
choose. Saving a ComfyUI workflow does not back up the separate Production or editor project.

Connect works with your own H3 workflows, not only the official ones. It looks for the native H3
generation nodes on the canvas and one subgraph level inside it; when there are several, choose
one under **H3 generation node to connect**. The task mode must match how that node is wired: a
connected first frame means I2VA, a last frame L2VA, both FL2VA, and neither T2VA; a native
reference-to-video node means Ref2VA. Connect is not offered when the canvas already contains
H3 Context nodes; use **Apply and queue current H3 graph** instead.

If an existing canvas is replaced without a choice being shown, report the loaded sidebar version
and the actions you took. Include **Copy diagnostics** when available so the unexpected change
can be investigated.

**Cancel App Mode** is offered only while App Mode is still preparing the graph and the Context.
Once generation is queued, use ComfyUI's own queue controls. **Continue with native nodes** leaves
App Mode so you can work on the canvas yourself.

### Model files

Open **Settings → Models** to choose files from the lists ComfyUI provides for each loader.
Every row defaults to **Automatic (official names)**.

| Group | Files you can choose |
| ----- | -------------------- |
| **Text and frame modes** | **Video model**, **Lightning LoRA** |
| **Reference mode** | **Reference video model**, **Lightning LoRA** |
| **All modes** | **Text encoder**, **Video VAE**, **Audio VAE** |

**Steps for this LoRA** is the accelerated step count of that group, from 1 to 50 (8 by
default), for the official LoRA and for one you choose. Set it to the step count the LoRA was
made for; the step count is often in the filename.

If ComfyUI stops listing a chosen model, encoder or VAE, select another file or
**Automatic (official names)** before generating. On an official template, an unavailable
Lightning LoRA means the run uses normal mode at **Normal-mode steps**.

### Fast generation

Fast generation is on by default. An official template runs accelerated when fast generation is
on and the mode's **Lightning LoRA** is available, and in normal mode otherwise. The
**Execute / Export** area and the line beside **Generate approved sequence** show the result, for
example **Fast generation: 8 steps** or **Fast generation: off, 20 steps**.

| Step count | Where you set it | Default |
| ---------- | ---------------- | ------- |
| Normal mode | **Normal-mode steps** in **Settings → Fast generation** | 20 |
| Accelerated, text and frame modes | **Steps for this LoRA** under **Text and frame modes** in **Settings → Models** | 8 |
| Accelerated, reference mode | **Steps for this LoRA** under **Reference mode** in **Settings → Models** | 8 |

Each count is a whole number from 1 to 50.

- **Turn it off or change the steps.** Open **Settings → Fast generation**. The switch turns it
  off. The settings are read each time App Mode prepares a workflow, including a retry, and each
  time you start a longer video.
- **Longer videos.** **Generate approved sequence** decides each group separately: text and frame
  modes and reference mode each run accelerated or in normal mode, so one group's missing LoRA
  does not move the other. A change made after you choose it applies from the next sequence. If
  the host can no longer supply fast generation partway through, that sequence stops with a
  notice and you start it again.
- **When it is unavailable.** If the Lightning LoRA for the mode is not found, **Start H3 App
  Mode** and **Generate approved sequence** stay enabled. The line reads
  **Fast generation: unavailable, 20 steps** with your normal-mode count, a notice says to download
  the LoRA or change the steps, and the run uses normal mode at that count. If the host's workflow
  template does not offer the switch, the run uses the template's own steps and a notice says so;
  the line cannot know this before a run.
- **Which LoRA.** Select the **Lightning LoRA** in **Text and frame modes** for T2VA, I2VA, FL2VA
  and L2VA, or in **Reference mode** for Ref2VA. **Automatic (official names)** resolves an
  installed official variant for that group.
- **Your own graph.** When using **Connect and queue current canvas** or **Apply and queue current
  H3 graph**, the graph decides whether Lightning runs and how many steps a run takes. If it has
  an active Lightning path, a compatible **Lightning LoRA** selected in **Models** uses that
  group's **Steps for this LoRA**.

### During and after a run

A run is queued once through the normal ComfyUI queue. It is reported as finished only after the
saved video has been checked against that run. If ComfyUI's saved-video message is missing or not
recognized when the run finishes, the sidebar looks the video up in that run's ComfyUI history for
up to about 16 seconds. A video that still cannot be matched is reported as not verified, the saved
file is left unchanged and the run is never queued again automatically. If the connection to
ComfyUI drops, the sidebar picks the run up again when it reconnects.

The finished video is added to the **Production** project shown above the App Mode buttons ("Adds
to Project …" or "Creates Project …"):

- every new run from the same workflow adds one segment to the same project;
- choose **New project** before starting when the next result should go elsewhere;
- **Edit App Mode setup** returns to the request for the next run; **Cancel edit** leaves the setup
  and keeps the previous result unchanged.

If App Mode declines a run, it shows the reason and a remedy, with **Retry H3 App Mode** or **Retry
output verification** where they apply. **Copy diagnostics** copies a short report for support; it
never contains your prompt, workflow, file paths or credentials.

## Production

<p align="center">
  <img src="../assets/production.jpg" alt="The Production page with the production workbench" width="75%">
</p>

Use the underlined tabs at the top of the **Production** page to switch between **Production** for
your project and **Clip editor** for [the editor](#clip-editor).

### Project and segments

- The status band names the project and its segment count, with **New project** and a progress
  meter while segments generate.
- **Segment overview** shows each segment's share of the video. Its seconds are marked "snapped"
  when H3 delivers a slightly different length from the one requested.
- The **segment list** shows 32 segments per page. Tick segments to select them; with exactly one
  selected, its row expands to show its state, output, continuity and boundary. While a managed
  sequence is running or its assembly is pending, clicking a segment in the Production timeline
  focuses it and its selection checkbox is disabled.
- **Project target duration (seconds)**, from 4 to 60, is the intended length of the whole video.
  It is used by [longer-video planning](#longer-videos), is separate from the next App Mode clip's
  4–15 seconds, and never starts a generation when changed.

### Arrange and generate segments

The headings **Inspect**, **Compose from Context**, **Relationship** and **Remove** identify the
segment actions. **Relationship** appears when exactly one segment is selected.

- **Reorder** by dragging a tile in the segment overview, with the arrows on a selected segment, or
  by typing its **Position** and choosing **Apply**.
- **Add current Context** adds a segment from the current Context request. With one segment
  selected, **Replace segment N with current Context** or **Delete segment N** (the only remaining
  segment cannot be deleted). A project holds up to 64 segments.
- The **Relationship** menu sets how the selected segment joins the previous one:
  **Independent**, **Predecessor**, **Adjacent pair**, **Cut** or **Reset**; the second and third
  need an earlier segment. Choose **Apply relationship to segment N** to keep it. Changing a
  segment only reruns what depends on it.
- **Generate segment N** queues one segment when it is ready; **Blockers** says why it is not.
- **Release workspace** closes this Production workspace after **Confirm release**. The Context and
  earlier outputs stay unchanged. While a longer-video sequence is running, paused or failed,
  finish or cancel it first.

### Previews and idea proposals

- **Preview segment N** (the play button on a tile) and **Preview aggregate output** play a copy
  on the host. The aggregate preview covers assembled films up to 60 seconds. It marks where each
  segment begins, and clicking a mark jumps there. Its sample thumbnails seek evenly spaced points
  of the film. A missing button means that output cannot be previewed. **Download film** saves the
  whole assembled film, at any length.
- **Understand segment N** and **Understand selected** open a proposal review when the segment kept
  an idea proposal from its original Context run. A segment without one is still valid: when none
  of the selected segments has one, **Inspect** says so once instead of marking each segment.

To edit outputs, open the clip editor and use its **Import** button (see [Media bin](#media-bin)).

## Clip editor

<p align="center">
  <img src="../assets/clip_editor.jpg" alt="The clip editor with the media bin, preview, inspector and timeline" width="75%">
</p>

In short: in **Production**, tick up to three finished segments, switch to **Clip editor** and
choose **Open full editor**. Bring the segments in with **Import** in the media bin, place them on
the timeline, trim and arrange them, add titles and overlays, then choose **Export → Render final
video**. The result is a 1920 × 1080, 24 fps MP4 that you download with **Download original**.

### Open the editor

Switch the Production page to **Clip editor** and choose **Open full editor**. If there is no editor
project yet, choose **Start authoring from this context** first. The editor opens as one window over
ComfyUI; all editing, selection, undo and redo happen there. Close it with its close button or
**Escape**. While an icon button's description is open from hovering, the first **Escape**
dismisses it and the next closes the editor.

The Clip editor view in the sidebar summarizes the editor project and offers **Refresh workspace**
and **Release workspace** (not while the editor is open).

### Layout

The Clip editor shares the sidebar's updated palette, larger type and raised controls.

The window has a top bar and four regions: the **Media bin** on the left, the **Preview monitor**
in the middle, the **Inspector** on the right and the **Timeline** across the bottom. The media bin
has three tabs: **Media**, **Text** and **Sequence** (for [longer videos](#longer-videos)).

- Drag the dividers between regions to resize them, or focus one and use the arrow keys (**Shift**
  for bigger steps). **Enter** or a double-click resets a divider.
- Drag the window's corner grip to resize the window, down to 720 × 480 pixels. In a small window
  the regions scroll.
- The top bar shows the edit status: **Saving…**, **Saved**, **Edit refused**, **Save status
  unknown** and similar. **Saved** means ComfyUI accepted the edit; it is not a project file. If the
  status is unknown, let the editor re-read the host and follow its message before editing again.
- Use **Project file** to save or open an editable `.h3proj` document. It appears in Production, in
  the **Clip editor project** summary and in the editor's top bar, with **Open project**, **Save
  project** and, where the browser supports a save-file picker, **Download project**. See
  [Project files](PROJECT_FILES.md) for media relinking and the difference between a written
  file and a prepared download. A project that uses a directional wipe needs 1.4.0 or later to
  open.

### Media bin

The **Media** tab holds the clips available to this editor project. It starts with the reference
images and videos of the Context the project was started from; pictures in the bin come from those
reference images.

- **Import** brings in the outputs selected in Production: up to three finished segments. If the
  selection also contains unfinished segments, the button's tooltip reads **Import ready (2 of 3)**
  and **Import** brings in only the finished ones. Importing adds sources to the bin; it does not place them on the
  timeline or start a generation. The bin holds up to 128 items, including the five bundled title fonts.
- **Search media**, **Sort and filter** (source or reverse order; all media, videos, pictures, or
  those already added to the timeline) and **Grid view** / **List view** help in a full bin.
- Click a card to add it: a video goes to the end of the **Main** track, a picture goes to a
  **Picture overlay** track at the playhead. A new project has only **Main**, so add a picture
  overlay track from a track menu first (see [Timeline](#timeline)). You can also drag a card onto
  a track. Clips on one track cannot overlap, so a picture added at the playhead, or a card dropped
  on a track, needs free space there.
- Right-click a card or press **Shift+F10** on it (touch screens show a **More clip actions**
  button) for **Add to timeline**, **Insert at
  playhead** and **Overwrite at playhead**. **Insert at playhead** moves the later clips on that
  track along and does not cut through a clip, so put the playhead on a cut or in a gap, or split
  the clip first. **Overwrite at playhead** replaces whatever the new clip covers.
- **Reference videos** from the Context are read in MP4, MOV, WebM and Matroska containers, with
  H.264 or VP9 video and AAC, PCM or Opus audio, up to 30 seconds and 1,800 frames. A clip the
  editor cannot read directly is prepared in the background, with a progress figure and a
  **Cancel** button. The editor does not load until the conversion ends; if you cancel it, opening
  the editor again starts the conversion again. A video that cannot be converted within ten minutes
  (fifteen for all of them together) keeps the editor from loading: take it out of your workflow and
  run the Context again. Only the first audio track of a converted video is kept. The original file
  is limited to 64 MiB, and so is the prepared copy: a
  30-second 4K clip from a typical camera is larger than that and is refused, while a shorter or
  lower-bitrate clip is prepared. A video larger than 2048 pixels on a side is reduced to fit when
  it is prepared. A video that carries a display rotation, as phones often write, is prepared too
  and imported upright. A video without colour information is read the way the browser plays it: as
  BT.601 below 720 lines and as BT.709 from 720 lines up. A video tagged as HDR (PQ or HLG) or as
  BT.2020 is refused instead of being converted with shifted colour: convert it to an ordinary
  SDR video first. The editor admits more than the Context node does (2–15 seconds per clip,
  at most three videos and 15 seconds in total), so a clip that loads in the editor may still need
  to be shortened before it can
  be used as a generation input. A source the editor cannot use is listed under **Cannot be used**,
  with the reason. Uneven timing is not such a reason: the editor accepts a video whose sound timing
  is uneven, has a gap or starts late, and a video whose picture starts late.

The **Text** tab adds titles: enter **Title text**, pick a **Font** and choose **Add title**. A
title holds 1 to 2,048 characters on at most 32 lines. The title is placed at the playhead on the
first unlocked text track that is free there; if there is no such track, the editor creates one
within the eight-track limit. A new title lasts one second; trim it like any clip to change its
length. One **Undo** removes both the new track and its title. You can add the first title to an
empty project. If insertion is unavailable, the disabled button's explanation says what to change,
such as freeing a track or choosing a font.

Under **Title styles**, the **Text** tab also offers eight ready-made styles: **Outline**, **Yellow
outline**, **Drop shadow**, **Outline and shadow**, **Caption box**, **Highlight**, **Inverse box**
and **Bold outline**. Each card previews its style; choosing one inserts the title text with that
style.

### Timeline

The timeline has the **Main** video track plus video, picture and text overlay tracks: up to eight
tracks, 128 clips and 2.5 minutes in total.

- **Track headers** show or hide a track (eye button) and lock or unlock it. The track name opens
  its menu. Pick the **Kind** of a new track (**Video overlay**, **Picture overlay** or **Text
  overlay**) and its **Order** (the position), then choose **Add track**; **Reorder track** moves
  the current track to the **Order** you set. **Remove track** works only on an empty track, and
  **Main** cannot be removed.
- **Selecting**: click a clip; **Shift**-click to extend the selection, **Ctrl**-click to add or
  remove one, or drag across an empty lane to box-select.
- **Moving**: drag a clip to another time or a compatible track (hold **Alt** to suspend snapping).
  With a clip focused, **Enter** starts a keyboard move: arrow keys move it, **Alt+Up/Down** changes
  track, **Enter** applies and **Escape** cancels.
- **Trimming**: drag a selected clip's edge, or focus the edge and use the arrow keys, **Enter** and
  **Escape**. Turn on **Ripple edits** to make trims and deletes shift the clips that follow on
  the same track.
- **Roll edits** move a shared cut between two neighbouring clips with the handle on the cut.
- **Clip menu** (right-click a clip, or press **Shift+F10** on a focused clip): one-frame trims,
  **Replace clip asset**, **Slip clip**, **Slide clip**, **Merge clips** with the next one, and
  **Clip enabled**. Menus close when you press elsewhere.
- **Toolbar**: **Undo**, **Redo**, **Split at playhead**, **Trim start to playhead**, **Trim end to
  playhead**, **Delete** (or **Ripple delete**), **Snapping**, **Ripple edits**, zoom and
  **Fit timeline**. **More timeline tools** adds roll edits, numeric moves, selection, clip
  navigation and panning.
- **Ruler**: click or drag to move the playhead. Over the tracks, **Ctrl** + mouse wheel zooms;
  **Shift** or **Alt** + wheel pans.

Each completed edit is one undo step. One edit or group move covers at most 32 clips. An edit can
be refused, for example by a locked track or the source's length; read the reason before trying
again. Refused edits are never replayed automatically. If the timeline changed under you, a banner
offers **Rebase rejected edit**.

The workspace summary shows **Content extent** (up to the end of the last placed clip, counting
every clip, including disabled clips and clips on hidden tracks) and **Edit capacity** (the fixed
limit of 2 minutes 30 seconds for an editor project). The final video covers the content extent, gaps included. An empty timeline cannot be
rendered.

### Keyboard shortcuts

| Action                       | Keys                       |
| ---------------------------- | -------------------------- |
| Undo / Redo                  | Ctrl+Z / Ctrl+Shift+Z      |
| Split at playhead            | Ctrl+B                     |
| Trim start / end to playhead | Q / W                      |
| Delete / Ripple delete       | Delete / Shift+Delete      |
| Select all clips             | Ctrl+A                     |
| Zoom in / out                | Ctrl+= / Ctrl+- (or = / -) |
| Fit timeline                 | Shift+Z                    |
| Play or pause                | Space                      |
| Step one frame               | , and .                    |

**Cmd** works in place of **Ctrl**. Edit and view shortcuts also work after clicking a clip, a
timeline tool, a trim grip or a roll handle. Space and Enter keep the focused button's own action.
A keyboard move, trim or roll draft keeps its keys until you commit or cancel it. Fields, value
controls, menus and buttons outside the timeline keep their own keys, so typing in the Inspector
never edits the timeline.

Keys used inside the editor stay within its window, including undo and redo. If the host cannot
keep the editor's keys separate from ComfyUI's own shortcuts, the full editor reports that it is
unavailable.

### Inspector

Select a clip to edit its properties. The tabs depend on the clip:

| Tab        | What it changes                                                                 |
| ---------- | ------------------------------------------------------------------------------- |
| Basic      | Scale, position, rotation, anchor and alignment; opacity and blend mode         |
| Crop       | The four edges                                                                  |
| Colour     | Brightness, contrast and saturation (choose **Color adjustment** as the effect) |
| Text       | Text, size (8–512 px), weight, italic, alignment, line height, colour, stroke, shadow and background |
| Transition | **None**, **Cross dissolve**, **Wipe from left**, **Wipe from right**, **Wipe from top** or **Wipe from bottom**, and its length in frames (1 up to the smallest of 300, the clip's length and the room on the clip below) |
| Audio      | Volume (−60 to +12 dB), mute, fade in and fade out (up to 10 seconds each, and no longer than the clip together) |

The **Text** tab appears for titles and the **Audio** tab for videos with sound.

A transition belongs to the start of the selected clip and plays it in over an enabled clip on a
visible lower track that is already playing there and covers the whole transition. A wipe reveals
the clip across its own cropped and scaled frame. A transition changes the picture only: sound
follows the **Main** track and is not blended. Two clips on the **Main** track cannot transition
into each other; place the incoming clip on an overlay track above instead.

Titles preserve literal line breaks, including blank and trailing lines. Text alignment places
each line inside the title canvas; clip alignment in **Basic** places the whole canvas. Stroke
width is 1–32 px, shadow offsets are −64 to +64 px, and background padding is 0–64 px. Zero
padding removes the extra padding. Each decoration has its own enable switch and Reset; changing
one group preserves the other title settings. Decoration opacity is 1–255, while fill and
background opacity also allow zero. Shadows use a sharp edge and follow the clip's scale and
rotation.

For a selected title, **Title styles** in the **Text** tab applies one of the same eight styles.
A style sets the weight, fill colour, stroke, shadow, background and background padding, turns
italic off, and replaces any stroke, shadow or padding the title had. It keeps the text, font,
size, alignment and line height. Applying a style is one undo step.

- Sliders apply when you release them. Number fields apply on **Enter** or the group's apply
  button; moving focus away does not apply them. **Escape** cancels a change, and **Reset** restores
  the whole group as one undo step.
- Audio settings are heard only while the clip is on the **Main** track, because overlay videos are
  silent. Raising the volume of already loud audio can distort it.
- With no clip selected, the Inspector shows the read-only project settings: resolution, frame
  rate, duration, audio and export format.

### Generate a transition between two clips

Where two videos touch on the **Main** track, MiniMax H3 can generate what lies between them.
Select the second clip; the Inspector shows **Generated transition**. The result is a new
80-frame (3.33-second) clip at the cut, made from the end of the first video and the start of the
second, with their sound.

- **Movement.** **Whip pan** swings the camera quickly from one scene into the other. Describe
  each side in **First clip shows** and **Second clip shows**: one line of 3 to 120 characters,
  without `<` or `>`. **Keep going** carries the action on without a cut and needs no
  description; it is preselected when both clips come from the same video.
- **What moves.** Everything from the cut on moves 3.33 seconds later, on every unlocked track.
  Locked tracks do not move, and a clip that lies across the cut stays where it is. The second
  clip's dissolve or wipe and a sound fade at this cut are removed. One **Undo** removes the
  transition and moves the rest back.
- **Which cuts.** Main track only, and the track must be unlocked. Each clip needs at least 39
  frames (1.625 seconds) at the cut, and the two must look the same: same size, square pixels,
  normal speed, no rotation or crop, and the same position, opacity, blend and effect.
- **Generation.** The job runs in ComfyUI's queue with the image-to-video H3 files from
  [**Settings → Models**](#model-files) and follows the [fast generation](#fast-generation)
  setting. If the first result does not join the two clips, it is generated a second time, so one
  press can cost two generations. To stop it, use ComfyUI's queue; stopping the second try places
  the first result. If the placed transition still does not connect well, the control says so.
- **Size.** It is generated at the H3 size nearest to the clips' shape, at most 1344 × 768.
  Larger clips get an enlarged transition that may look softer. The control shows the size before
  you start.
- **The video list.** The transition is one more video in the media bin. A project holds at most
  three videos and each transition counts as one, so two videos leave room for one transition.
  If the list is full when the video is ready, the transition cannot be placed in this project;
  its file is in ComfyUI's output folder. **Undo** takes a transition off the timeline but leaves
  its video in the list, where it still counts, and the list has no remove control. Choose
  **Redo** to put it back, or add the video from the list. For a new one, render what you need,
  close the editor, choose **Release workspace** and start a new editor project.
- **While it runs.** You can go on editing; keep the ComfyUI page open until the transition is
  placed. If the two clips changed meanwhile, the video is added to the list and not placed.

It needs ComfyUI 0.34.0 or later, which has the `MiniMaxH3AddGuide` node. The extension checks
the host when you start and says so if it cannot hold both ends. A project file holds no media:
switch on **Keep verified media** in Settings, which needs the media tools on Windows x64 or Linux
(x86-64 or ARM64), to have the transition's video kept as soon as it is made, so that you can
relink it after a
restart. Without it, the video does not come back. A video of your own that you loaded through a
Context cannot be kept at all, so a project that uses one, such as a transition between two of your
own videos, cannot be previewed or rendered after it is opened again: render the film before you
close the project. See [Project files](PROJECT_FILES.md).

### Preview monitor

The monitor previews the timeline in your browser with the main track's sound. Its transport has
**Previous frame**, **Play** / **Pause**, **Next frame**, **Fit picture** / **Actual size** and
**Full screen**. With the monitor focused, **Space** plays or pauses and **Left/Right** (or **,** and
**.**) steps one frame.

- **On-picture handles** move, scale and rotate the selected clip when one enabled clip on an
  enabled, unlocked track is selected and the playhead is inside it. One drag is one undo step;
  **Escape** cancels it.
- **Thumbnails, filmstrips and waveforms** load from the source media. Waveforms show the main
  track's embedded sound; they do not reflect volume, mute or fades.
- If the monitor shows **Preview unavailable**, read the reason and choose **Retry**.

The monitor is a preview. Render the final video to check the exact result.

### Render the final video

Open **Export** in the top bar and choose **Render final video**. The host renders a 1920 × 1080,
24 fps MP4 (H.264 at a fixed high-quality setting, with 48 kHz mono AAC sound when the main track
has audio) using each clip's audio settings. You can follow progress, **Cancel render**, **Preview
output** and **Download original**. **Preview output** plays a smaller 640 × 360 copy, while
**Download original** gives the full-size file. A render made before later edits is labelled
**Output from an earlier revision**.

Final export uses less memory for eligible non-overlapping placements of a clip with the same
visual settings on one track. Consecutive clips that use the same audio excerpt can also share
processing when they have no per-clip audio adjustments.

Titles use bundled Noto Sans for Latin, Greek and Cyrillic, and Noto Sans TC, SC, JP and KR
2.004 for Traditional Chinese, Simplified Chinese, Japanese and Korean. CJK supports regular and
bold, with no italic substitution. The **Font** list shows these faces as **Font 01** to
**Font 05**: Noto Sans, then TC, SC, JP and KR. The chosen face is used when it covers the whole
title. Otherwise kana prefers Japanese forms, Hangul prefers Korean forms, and other text tries
Noto Sans, TC, SC, JP, then KR. One bundled face must cover the whole title;
emoji and other uncovered characters are refused with an explanation. No system font is used.

CJK titles need 1.4.5 or later. Opening a saved CJK project in 1.4.0 or 1.4.1 keeps its text and
permits moving, trimming or deleting the title, but CJK editing and rendering are refused.

Rendered files are kept for about an hour, at most 16 at a time. Download the ones you want to keep.

A very dense edit, with many overlays, transitions and titles at once, can be refused. No file is
written and nothing is lost. On a slow ARM64 computer, a video with very many title lines may reach
the final render's time limit.

While a render reads your media, Windows blocks other programs from changing or removing those
files. Linux has no such block. There the extension checks each input and the output before and
after they are read, so a change is detected and the render fails instead of delivering the file.

### Keeping your work

- Closing the editor or switching sidebar pages does not undo accepted edits. While the page stays
  open, the editor also remembers its layout, selected tab, playhead and zoom.
- A ComfyUI workflow tab switch resets the Context page, and the Production page shows that tab's
  own project. The Clip editor holds one project for the whole page, so after a switch it still
  shows the project it was opened with. An assisted request that is still running, or an assisted
  answer you have not applied, is dropped when you switch tabs.
- Unapplied Inspector changes stay with their clip; if the clip or timeline changes, the old draft
  is cleared with a notice instead of being applied elsewhere.
- A page reload can reconnect while the current editor workspace is still available; restarting
  ComfyUI ends that live workspace. Active, visible work renews its lease; hidden or disconnected
  work can expire after about 15 minutes without activity; a longer-video sequence that is
  running, paused or failed keeps its workspace. Opt-in recovery protects tracked unsaved server
  drafts, but does not prove that browser-only edits reached the host.
- The browser asks before you leave or reload the page while there are edits that would be lost.
- Use **Project file** to save or open accepted editable data. With **Save draft recovery** enabled,
  **Recovery saved** confirms an exact server revision; restore it explicitly as a new project
  after a restart. Neither recovery nor opening a file starts generation or rendering. See
  [Project files](PROJECT_FILES.md) for limits, save acknowledgements and media relinking.
- Imported clips depend on their Production project. Releasing that project or replacing a source
  makes the clip unavailable; select a current output and import it again.

## Longer videos

A longer video, from 4 to 60 seconds, is planned in **Production** and then generated and joined
in the clip editor's **Sequence** tab.

The segments use the sampler, scheduler, seed and size you set on the ComfyUI canvas. A canvas
value that equals the official template's counts as not set: the video is then made at 0.6 MP, or,
in the first- and last-frame modes, in the shape of the input image. After a longer video in
reference mode, the canvas shows the last segment's seed. A further **Load LoRA** node (model
only) or a MiniMax H3 sigma shift (**ModelSamplingMiniMaxH3**) that you add on the model path can
be used in every segment, up to four in all. Connect such a node where it acts whether fast
generation is on or off: before the model splits towards the **Lightning LoRA** loader and the
switch, feeding both, or after the switch. On one of those two branches alone it is refused. The
file in the template's own **Lightning LoRA** loader is not taken from your canvas, so add your own
LoRA in a node of its own. If a longer video refuses the name of a LoRA file that ComfyUI lists,
rename the file. If a longer video cannot use one of your nodes, it names that node and generates
nothing. The plan's text replaces the canvas prompt and whatever feeds it, and nodes after the video
is decoded are not part of a longer video.

### Plan in Production

1. Set **Project target duration** and a **Segmentation policy**: **Automatic storyboard**, or fixed
   5, 10, 12 or 15 second segments. **Joins between segments** sets how segments meet (see
   [Continuous joins](#continuous-joins)).
2. Choose **Prepare planning context**.
3. Give the plan its shots: choose **Review storyboard rows**, write a
   [storyboard script](#write-a-storyboard-script), choose **Split script into shots**, check the
   rows (you can edit them or **Add shot**) and choose **Use reviewed rows**. **Use generated
   storyboard** is enough when the target equals the Context's own clip length.
4. Choose **Propose segments**. With **Automatic storyboard**, the plan first avoids segments
   shorter than 10 seconds; among such plans it puts boundaries on shot changes where 4 to 15
   second segments allow it. A shorter segment remains only where no split avoids it. A fixed
   policy splits at its length, and the last segment must be 4 to 15 seconds long. Each segment
   is a card. A strip between two cards
   shows whether that boundary continues the shot or cuts. A card shows its prompt in labelled
   blocks, such as **Subjects**, **Scene**, **Sound** and **Music**, each limited to four lines;
   choose **Show full scene** to read the rest and **Show less** to fold it again. A block with
   nothing to say is left out, and **Sound** reads **Silent** when you asked for a video without
   sound. When a segment's prompt is exactly the previous segment's, its card reads **Same scene
   as segment N** and opens on request. If the proposal cannot be used, the reason is shown, for
   example a cut inside a line of dialogue.
5. Choose **Approve and import to Production**. This creates the segments in the project; nothing is
   generated yet, except the one reference picture of a continuously joined Text to Video plan that
   does not start from a video of your own (see
   [A reference picture keeps a long film consistent](#a-reference-picture-keeps-a-long-film-consistent)).
   A project can be planned only while it holds nothing but the segment of its Context. If it
   holds more, for example an imported plan, **Prepare planning context** or the import is refused
   and **Create planned project** appears; it starts a new project from the current Context, so the
   existing one stays as it is. After a run of a longer video the Context shown is a segment's. If
   you have your workflow as a file (saved, or downloaded with **Export**), close the film's tab
   without saving, open your file and run its Context first. Without a file, neither saved nor
   exported, do not close that tab: see [Generating again](#generating-again).

### Continuous joins

For Text to Video plans and plans made from your own references, **Joins between segments** is
**Continuous inside a shot** by default. Inside one shot, the next segment continues the end of the
previous one, so the picture carries across the boundary. At every shot change, the plan cuts.
**Cuts only** cuts at every boundary.

- Continuous joins apply to Text to Video (T2VA) plans and to plans made from your own references.
  A plan that uses frames cuts at every boundary.
- A segment that starts a shot or starts at a cut can still show up to 15 seconds. A segment that
  continues a shot shows at most 13 seconds. If **Fixed 15 s** would place a join inside a shot,
  Production explains why the plan cannot be imported. Choose **Automatic storyboard**, a shorter
  fixed length, or **Cuts only**, then plan again.
- A segment cannot continue a shot within half a second of a line of dialogue or on-screen text,
  or change shot too close to its own end. The proposal names the problem: switch that boundary to
  a cut, or change the shot timing, then plan again.
- In the proposal, the strip between two segment cards says whether that boundary continues the
  previous segment or cuts. **Cut here** on the strip turns a continuous boundary into a cut, and
  **Restore join** returns it.
- In a Text to Video plan made without a reference picture, a cut starts a fresh generation, so
  people and objects may change across it.
- **Check readiness** also reports whether this ComfyUI host can generate continuous joins. If
  the host cannot generate them, the reason is shown and **Joins between segments** is set to
  **Cuts only**. Plan an already imported continuous plan again with **Cuts only** in a new
  project (**Create planned project**).

### Start from a video of your own

A longer video can go on from the end of a video you already have. The new film starts where your
video ends. Your own video is not in the film.

1. Add a **Load Video** node to the canvas and pick the video there.
2. In **Production**, keep **Joins between segments** on **Continuous inside a shot**, choose the
   node under **Start from a video**, then choose **Prepare planning context**. The line below shows
   the video's size, its length and whether it has sound.
3. Plan, approve and choose **Generate approved sequence** as usual. The proposal marks segment 1
   as continuing your video.

- Text to Video plans and plans made from your own references can start from a video.
- Segment 1 shows at most 13 seconds, so **Fixed 15 s** cannot be used. Speech at the very start
  can lose its first word; leave the first second free.
- The film takes its look from your video, so no reference picture is made.
- Only the end of your video is used, about 1.6 seconds of picture and sound. If its shape differs
  from your canvas, the picture is cropped to the canvas. A video without sound is continued from
  its picture alone.
- Files that can be read: MP4, MOV, MKV or WebM with H.264 or VP9 pictures and AAC, 16-bit PCM or
  Opus sound, at most 512 MB and at least 1.7 seconds long, in standard dynamic range (SDR). Reading
  a video needs the **Media tools**.
- Keep the file unchanged until segment 1 is made. If it changed, **Generate approved sequence** or
  the retry says so and nothing is generated.
- Before you generate, download a copy of your workflow with ComfyUI's **Export**.
  [Generating again](#generating-again) says when you need your own workflow again.

### A reference picture keeps a long film consistent

A Text to Video plan of two or more segments that joins continuously is made consistent by a
reference picture. When you choose **Approve and import to Production**, the extension first makes
one picture from the text of the first segment, then imports the plan. Every segment is generated
with that picture as its reference, so the main person or subject keeps the same look from one
segment to the next. If the first shot shows the subject from behind or far away, the picture can
show that view too. The plan says that the picture is still to be made, and then that it is made.
A plan that starts from a video of your own takes its look from that video and makes no picture.

- To get a clear picture of the subject, fill in **Subject for the reference picture**. It is one
  line of up to 400 characters that says who or what the subject is and what they look like. Leave
  out the camera, the place and anything that is said or heard. The picture is then made from this
  line alone, and the place of each shot stays in that shot's own text. Leave the field empty and
  the picture is made from the text of the first segment, as before.
- Each segment takes longer than it does without the picture, and the first step makes the picture.
- A continuous join still carries the end of the previous segment. A shot change is still a cut,
  and a segment after a cut starts from the picture alone.
- The picture needs the image model files, the reference-to-video model files and, with fast
  generation on, the Lightning LoRA for reference videos. Check them under **Settings → Models**.
  When one is missing, or this ComfyUI host cannot continue one segment from the last, the plan is
  made as before, without the picture. The reason is shown below the proposal; when the host cannot
  continue a segment, it is shown under **Joins between segments**.
- When the text of any segment is too long to add the picture, the whole film runs without it.
  Shorten the text to use it.
- If ComfyUI refuses or loses the picture, nothing is imported. Choose **Approve and import to
  Production** again; the same text and settings make the same picture.
- A plan made with a picture is saved in a newer format. An earlier version of this extension
  refuses to open it, so plan again there, in a new project. A plan saved by an earlier version
  still runs as it did, and planning it again in a new project offers the picture.
- A continuously joined plan made from your own references is saved in a newer format too, and an
  earlier version of this extension refuses to open it.
- A plan that starts from a video of your own is saved in a newer format too, and an earlier
  version of this extension refuses to open it.

To skip the picture, turn off **Reference picture** next to **Joins between segments** before you
choose **Prepare planning context**. Every segment is then generated from its own text, without a
picture, using the Text to Video model files chosen in Settings. Continuous joins inside a shot
still carry the end of the previous segment, and a cut starts a fresh generation, so people and
objects may change across it. The switch appears for Text to Video plans that join continuously.
After you change it, choose **Prepare planning context** again.

### Write a storyboard script

The Context describes one clip of 4 to 15 seconds: the style, subjects, sound and hard constraints
every segment keeps. The storyboard script describes what happens across the whole video:

- Start each shot with `[Shot 1]`, `[Shot 2]` and so on, or separate shots with a blank line.
- To set the cuts yourself, give every shot after the first a start time, such as
  `[Shot 2] At 00:08.000, the courier crosses the bridge.` (`At 0:08,` also works). Times must
  increase and stay within the target. Give times to all of those shots or to none.
- Without times, the shots share the target duration evenly.

Example for a 60 second target:

```text
[Shot 1] The courier leaves the depot at dawn.
[Shot 2] At 00:08.000, the courier crosses the bridge.
[Shot 3] At 00:20.000, rain starts over the market.
[Shot 4] At 00:33.000, the courier shelters under an awning.
[Shot 5] At 00:47.000, the parcel is delivered.
```

This gives five segments of 10, 10, 13, 14 and 13 seconds: the plan avoids a segment shorter than
10 seconds, so the first boundary falls at 10 seconds, inside the second shot, and not at the
8-second shot change. Shots shorter than 4 seconds are grouped,
a shot longer than 15 seconds is split, and a shot marked as a **Hard boundary** is never split (so
it must fit in 15 seconds). A shot whose text holds a line of exact dialogue between `<d>` and
`</d>`, as the Context prompt writes it, is kept whole in the same way: shorten the shot, or move
the line into a shot of its own. A script holds up to 32 shots. **Load shots from Context** copies the
shots the Context already describes as a starting point.

Exact dialogue, on-screen text and timing instructions from the Context stay in the opening part of
the video, and no cut is placed inside a shot that holds exact text. Sequence generation supports
text to video (T2VA), image to video (I2VA), first and last frame (FL2VA), last frame (L2VA) and
reference set (Ref2VA). T2VA and reference set plans can join segments continuously inside a shot;
the frame modes cut between segments. The opening frame belongs to the first segment
and the closing frame to the last. Ref2VA sequences work with one reference image, one
reference video or both per segment: ordinary references apply to every segment, a first or last
frame only to the opening or closing segment, and a segment supports at most one image and one
video (a frame counts as an image in its own segment). A plan that needs more is refused when it
is proposed. Keep the declared **Load Image** and **Load Video** nodes, their media and crops
available on the original workflow throughout generation.

### Generate and assemble in the editor

1. Open the clip editor's **Sequence** tab and choose **Check readiness**. It confirms that your
   host, models and extension can generate the plan. The result is valid for about a minute.
   If readiness flags a segment, use the message to decide what to change before checking again.

   - For input from **H3 Hard Constraint Producer**, put the wording and timing in the shot rows
     or remove the node's input.
   - For subjects declared through **H3 Intent Graph Producer**, describe the subjects in the shot
     rows or remove the node's input.
   - When a segment exceeds 4,096 characters, shorten the shot rows in the segment with the most
     text. The limit counts the segment's whole prompt, including the labels Studio adds.
2. Download a copy of your workflow with ComfyUI's **Export**, then choose **Generate approved
   sequence** and, in the question that follows, **Replace and generate**. The run writes each
   segment's workflow into the tab you generate from and leaves the last one there. Turn ComfyUI's
   **Auto Save** setting off first, and leave it off until you have closed that tab without saving
   (**Close anyway** if ComfyUI asks): it can save that workflow over your file. Segments are
   generated one after another. A failed segment can be retried with **Retry segment N**, and
   **Cancel sequence** stops the rest.
   A longer video can be retried only once, and not at all after you have left it with
   **Continue current segment while I leave** and resumed it.
   A segment you stopped with ComfyUI's own interrupt cannot be retried: choose **Cancel sequence**
   and start again (see [Generating again](#generating-again)). You can focus a segment in the
   Production timeline while generation runs without changing which segments are selected.
3. To leave while it runs, choose **Continue current segment while I leave**: the current segment
   finishes and the rest pause. Later choose **Reconnect to running sequence** and **Resume
   remaining segments** before the deadline shown.
   Closing the sidebar or opening another sidebar tab does not pause the sequence. While you are
   on another workflow, the next segment waits: return to the sequence's workflow and resume it.
   A page reload interrupts the sequence; reconnect to see its state. Nothing is resubmitted.
4. Choose **Output format** before assembly: **Original size (24 fps)** is the default, with
   32 kHz stereo sound and the segments' common original size. **512 × 512 (30 fps)** keeps the
   previous format with 48 kHz stereo sound. Then choose **Assemble sequence**. While an assembly
   is running, **Cancel assembly** stops it; after a failed assembly, choose **Retry assembly**.

On Windows, sequence assembly supports a ComfyUI user folder at an absolute path of up to 150
characters with long paths disabled. If assembly fails, check the ComfyUI log for the recorded
cause and stage.
See [assembly diagnostics](HOST_INTEGRATION.md#production-assembly-diagnostics).

A continuous join uses the end of the previous segment, which the ComfyUI server keeps in memory for
15 minutes after that segment finishes. If the next segment starts later, for example after a long
pause, or ComfyUI was restarted in between, that boundary runs as a cut. The **Sequence** tab
shows the cut and why it happened. A segment that was already prepared and then waits more than 15
minutes in ComfyUI's queue is refused when it starts.

The original-size format requires all segments to share one supported size; incompatible sizes
are refused rather than resized. It keeps the native rates. The segments' pictures are joined as
they are and only the sound is encoded; if they cannot be joined that way, the final video is
encoded once.
After assembly, **Cuts between segments** shows **smooth**, **visible change** or
**not measured** for each boundary. At a continuous join, the label uses the picture jump relative
to changes in nearby frames. At a cut, including a join that ran as a cut, the label also uses the
change in brightness across the boundary. To judge whether it looks right, preview it, or save it
with **Download film** in Production. The assembled film is kept only while its project is.
Changing the project's segments, about 15 minutes without activity, releasing the project or a
ComfyUI restart removes it,
so download it to keep it.
A sequence that finishes before the media tools are ready can offer assembly on a later
Production refresh once the tools become available.

Assembly does not apply editor overlays or effects. To edit the result, import the segments into
the media bin, place them on the timeline and render the final video there. The editor holds at
most 3 videos per project in total, so importing is a way to edit up to three segments, not a way
to save a longer film; use **Download film** for that.

#### Generating again

After a run that was cancelled or failed, you can generate again from the same plan. Cancel a
paused run first.

After a run that finished, that plan's film has been generated, so **Check readiness** and
**Generate approved sequence** stay off. To generate it again:

1. If you still need this project, choose **Assemble sequence**, then **Download film** in
   Production, or save the project with **Save project** or **Download project** under **Project
   file**. The page shows the new project once you have made it.
2. The tab you generated from now holds the last segment's workflow. If you have your workflow as a
   file (saved, or downloaded with **Export**), close that tab without saving (**Close anyway** if
   ComfyUI asks), open your file, and run its Context. For a film that starts from your own video,
   this is the workflow that holds the video. Without a file, neither saved nor exported, do not
   close that tab (it may hold the only copy of nodes you added): open a new workflow tab, choose
   **Start H3 App Mode** there, set your prompt, length and any frames, references or video, and
   run it.
3. Choose **Prepare planning context**. If the page still shows this project, it is refused,
   because the project already holds a plan, and **Create planned project** appears: choose it. In
   a new project, go on with the proposal.
4. Choose **Approve and import to Production**, then generate. If the new project shows no
   proposal, prepare and propose there first.

The segment videos stay in ComfyUI's output folder.

After a run that used frames, references or your own video, **Generate approved sequence** puts your
workflow back on the canvas before it starts. If you are on another workflow tab, switch back to the
film's tab: the plan's project stays with that tab. If you changed the film's canvas or reloaded the
page, close that tab without saving and only then open your saved workflow (opening a workflow that
is already open only shows that tab). Run it and prepare the plan again, as in steps 3 and 4 above.
