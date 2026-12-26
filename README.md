# MiniMaxH3-Studio

https://github.com/user-attachments/assets/18875fe5-be58-47e6-b41c-9ab7e6ba8c04

Turn a description into a MiniMax H3 video without leaving ComfyUI. Build a prompt you can
inspect, generate clips with the official H3 workflows, plan a longer video, then cut and render
the result in a built-in editor.

Everything lives in one ComfyUI sidebar, backed by 30 canvas nodes that share the same prompt
pipeline. This is an independent custom-node project, not MiniMax's official Context-IR
implementation.

<p align="center">
  <img src="assets/overview.jpg" alt="Conceptual overview of the MiniMax H3 Studio workflow" width="80%">
</p>

<details><summary><h2>Latest Updates - Click to expand</h2></summary>

<details>

<summary><strong>1.5.0 — Linux media tools and longer videos from your own video</strong></summary>

- The Clip editor can generate a transition between two clips. See
  [Generate a transition between two clips](#generate-a-transition-between-two-clips).
- The media tools, the Clip editor and longer-video assembly now work
  on Linux x86-64 and ARM64, and so does the final video render.
  On Windows ARM64 the media tools, the Clip editor and longer-video assembly are offered, and the
  final video render was tested on a hosted ARM64 virtual machine without a graphics card. ComfyUI
  itself has not been run on a Windows ARM64 computer for this release, and local perception is not
  available there yet.
  See [Media tools](#media-tools) for the exact build of each platform.
- A longer video can go on from the end of a video you already have. See
  [Start from a video of your own](#start-from-a-video-of-your-own).
- A longer video no longer pauses after fifteen minutes and can carry a model-only LoRA or a sigma
  shift you added; an **Original size (24 fps)** film keeps its segments' pictures as they are.
- In Text to Video longer videos you choose whether a reference picture is made, and you can
  describe its subject.
- The Clip editor reads more reference videos, up to 1,800 frames, and lists the ones it cannot use.

</details>

<details>

<summary><strong>1.4.9 — Access over a local network, long requests and unsaved work</strong></summary>

- When you open ComfyUI over plain HTTP at a LAN address, rendering, title presets, Clip editor
  previews and longer-video preparation now work.
- On newer ComfyUI frontends, long assisted drafts, previews and media setup no longer stop after
  60 seconds.
- A longer-video sequence keeps running when the sidebar is closed or another sidebar tab is open,
  and waits while you are on another workflow. **Release workspace** waits until the sequence is
  finished or cancelled. See [Generate and assemble in the editor](#generate-and-assemble-in-the-editor).
- The browser asks before you leave the page with unsaved edits, and opening a project no longer
  writes a recovery record until you edit something.
- A request that is longer than the model's context now says about how much to shorten it.

</details>

<details>

<summary><strong>1.4.8 — Continuous joins, reference-set longer videos, fast generation and project recovery</strong></summary>

- The sidebar and Clip editor have a graphite palette, larger type and raised controls.
  Find the page switch in the sidebar's frosted title bar, the first stage under
  **Any good ideas? / Mode**, and named groups beside Production's segment actions.
  On/off settings use switches. Hints, notices and read-only values look the same across the
  sidebar and the Clip editor.
- In **Settings → Models**, choose the files Studio uses from ComfyUI's lists, or keep
  **Automatic (official names)**. **Steps for this LoRA** sets the step count of each LoRA group.
  See [Model files](#model-files).
- Fast generation is on by default. With the mode's **Lightning LoRA** available, an official
  template runs 8 steps; without it, normal mode runs 20. Both counts can be set from 1 to 50,
  on **Any good ideas? / Mode** or in **Settings**. A status line names the result, for example
  **Fast generation: 8 steps**. See [Fast generation](#fast-generation).
- Reference set (Ref2VA) plans can be generated as longer videos, with one reference image, one
  reference video or both per segment. Before, they could be proposed and reviewed but not
  generated. See [Longer videos](#longer-videos) for the limits.
- In Text to Video, Production plans now continue across segment boundaries inside a shot by
  default and cut at shot changes. Reference set (Ref2VA) plans of two or more segments do the
  same. Frame modes cut at every segment boundary. Switch individual joins to cuts in the
  proposal, or use **Cuts only** for the whole plan. See [Continuous joins](#continuous-joins)
  for limits and host requirements.
- A Text to Video plan of two or more segments that joins continuously first makes one reference
  picture from the text of the first segment, and every segment carries it. Each segment takes
  longer.
- **Download film** saves the whole assembled film, at any length, and the aggregate preview now
  covers films up to 60 seconds. See [Longer videos](#longer-videos).
- **Automatic storyboard** keeps each segment at least 10 seconds long wherever the shot timing
  allows it. Fixed segment lengths are unchanged.
- After assembly, seam labels use the rule for the boundary that actually ran. Continuous joins
  are judged by the picture jump relative to nearby frames. Cuts keep their existing checks.
- Sequence readiness explains when a segment uses hard constraints, has subjects declared by
  **H3 Intent Graph Producer**, or exceeds the 4,096-character prompt limit.
- On Windows, sequence assembly supports a ComfyUI user folder at an absolute path of up to 150
  characters with long paths disabled. Failed assemblies record the cause in the ComfyUI log.
- Assembling a long sequence no longer fails when its segments take more than about a minute to
  process. The time allowed now follows the size of the plan.
- Clicking a segment in the Production timeline while a sequence runs focuses it without stopping
  the sequence.
- Qualified local Linux hosts can keep recovery metadata and save editable Production drafts.
  Both settings are off by default. See [Project files](docs/PROJECT_FILES.md#optional-server-recovery)
  for storage requirements.
- Final export uses less memory for eligible repeated placements of a clip with the same visual
  settings on one track.
- The proposed segments in Production appear as cards. Each card shows its prompt in labelled
  blocks, such as **Subjects**, **Scene**, **Sound** and **Music**, of up to four lines each, with
  **Show full scene** when a block runs longer. A segment that repeats the previous segment's
  prompt says so instead of showing it again. The join or cut between two segments sits on a strip
  between their cards, with its **Cut here** or **Restore join** button. The stored and sent prompt
  is unchanged.
- A storyboard shot you type that holds a line of exact dialogue between `<d>` and `</d>` is kept
  whole, as shots loaded from the Context are. See
  [Write a storyboard script](#write-a-storyboard-script).
- **Inspect** says once, in a status line, that there is no idea proposal to review when none of the
  selected segments kept one. Before, each of them showed a warning card.
- In the Clip editor, **Escape** dismisses an icon button's description that opened on hover. A
  second **Escape** closes the editor.
- With a local Ollama model, **Optimize prompt** and **Refine prompt** wait for the model to load
  and answer instead of stopping at a fixed time limit, and a model that reports a thinking
  capability thinks before it answers. A suggestion that lost a heading the prompt needs is
  repaired once before it is offered. See [Assisted authoring](#assisted-authoring-optional).

</details>

<details>

<summary><strong>1.4.6 — Longer videos on ComfyUI 0.44 and later</strong></summary>

- Longer videos are no longer held on ComfyUI 0.44 and later. Version 1.4.5 did not recognize the
  native MiniMax H3 source those versions ship, so it held longer-video generation in T2VA and in
  the frame modes (I2VA, FL2VA and L2VA). This version recognizes it. ComfyUI versions that 1.4.5
  already recognized are handled as before.
- A two-segment text-to-video-with-audio sequence was generated on ComfyUI 0.46.0 with frontend
  1.59.11, using a 4-step turbo LoRA.
- When the extension does not recognize the MiniMax H3 nodes of your ComfyUI, the message now says
  so: update ComfyUI, and if it is already up to date, update this extension when a newer version
  is available. A single clip in H3 App Mode still works.

</details>

<details>

<summary><strong>1.4.5 — Longer videos from frames, CJK titles and title styles</strong></summary>

- Longer videos can now be generated in I2VA, FL2VA and L2VA, as in T2VA, with cuts between
  segments. The opening frame belongs to the first segment and the closing frame to the last.
  Ref2VA plans can be proposed and reviewed; their generation is not available yet.
- In Ref2VA whole-video plans, a first-frame reference belongs only to the opening segment and a
  last-frame reference only to the closing segment.
- Planning accepts Contexts whose plan-level sections name a reference or subject label, and a
  production Context with a subject but no dialogue can be prepared for generation.
- Titles can use Traditional Chinese, Simplified Chinese, Japanese and Korean text, in regular
  and bold. The bundled fonts make the download larger. Versions 1.4.0 and 1.4.1 open these
  projects but refuse CJK title editing and rendering.
- Eight **Title styles**, such as **Outline**, **Drop shadow** and **Caption box**, in the media
  bin's and the Inspector's **Text** tab. A style keeps the title's text, font, size, alignment
  and line height.
- A prepared I2VA canvas no longer carries an unconnected resolution selector.
- Fixed: **Start H3 App Mode** on the **Execute / Export** step works on a canvas App Mode
  prepared or that holds a compatible H3 graph. In 1.4.1 and earlier, the sidebar asked again
  whether to keep or replace the canvas, and nothing was queued.
- Fixed: after you crop an image and prepare the canvas, starting from the sidebar works. In
  1.4.0 and 1.4.1 it stopped with an error, and nothing was queued.
- Long Windows paths are handled consistently in rendering and segment storage. On Windows,
  rendering needs a ComfyUI folder path of at most 96 characters and refuses a deeper one before
  it starts.
- New checkouts use LF line endings on every platform.

</details>

<details>

<summary><strong>1.4.1 — Newer ComfyUI frontends and clip editor fixes</strong></summary>

- App Mode works with ComfyUI frontend 1.56.1 and later. These frontends add node pack details to
  the compiled workflow, which 1.4.0 refused with "The visible H3 graph could not be compiled."
- The clip editor and image crop open with ComfyUI frontend 1.57.1 and later, where 1.4.0 said the
  full editor was unavailable and the image could not be opened. Keys used inside them, such as
  Ctrl+Z, still stay there instead of changing the canvas.
- The sidebar, crop dialog and clip editor follow ComfyUI's light or dark palette on newer
  frontends too. Before, they could turn light while ComfyUI used a dark palette.
- The sidebar stays within the window on older and newer frontends, including after you make the
  window narrower. Before, it could reach past the window edge.
- Hover descriptions of the clip editor's icon buttons keep a readable width. A button alone in its
  group no longer squeezes its description into a narrow column.
- The empty preview monitor and empty timeline tracks now say to click a thumbnail in **Media**,
  instead of mentioning a **+** button the media bin does not show.
- **Settings → Language** shows the Traditional Chinese option in its own language.

</details>

<details>

<summary><strong>1.4.0 — Directional wipes, image cropping and easier App Mode setup</strong></summary>

- The clip editor adds four directional wipes, **Wipe from left**, **Wipe from right**,
  **Wipe from top** and **Wipe from bottom**. They appear beside **Cross dissolve** in the
  Inspector's **Transition** tab, and the final render closely matches the preview.
- A project or saved draft that uses a directional wipe needs 1.4.0 or later; earlier versions
  refuse it rather than dropping the wipe.
- The final render now encodes H.264 at a fixed, higher quality setting, so flat colours match the
  preview more closely. Rendered files can be larger than before.
- The clip editor now opens with ComfyUI frontend 1.55.11 and later, which current ComfyUI
  versions use. Versions of this extension up to 1.3.2 could not open it there.
- The clip editor now refuses a title that uses characters the bundled fonts cannot draw, such as
  Chinese, Japanese, Korean or emoji, and says why as soon as you add or edit it, instead of
  failing at the final render. The text you typed stays in place.
- App Mode can crop a first frame, last frame or reference image: use **Crop image** beside the
  image, drag the rectangle or pick an aspect ratio, then **Apply**. Starting or replacing the
  canvas adds ComfyUI's native **Crop Image** node, which you can still edit on the canvas.
- **Start H3 App Mode** and **Replace canvas and start H3 App Mode** now work for I2VA, FL2VA, L2VA
  and Ref2VA before you choose a source. They place the template's **Load Image** nodes, and the
  sidebar lists which nodes still need your images before you queue.
- Empty source lists explain which node to add to the main canvas, in English, Traditional Chinese
  and Simplified Chinese.
- App Mode recognizes the installed official H3 weight variants that ComfyUI's templates select,
  such as their video VAE and model precision variants, and prefers the template's own choice when
  you have it installed.
- **Refine prompt** now follows instructions that ask for camera moves or cuts between shots, while
  dialogue, on-screen text, reference labels and timing stay exact. If a suggestion cannot keep
  them, it says why instead of offering a changed prompt.
- **Optimize prompt** and **Refine prompt** keep the required content that is already in your
  prompt and never add forbidden content, as set on the **H3 Hard Constraint Producer** node.
- The GitHub repository is now named **MiniMaxH3-Studio**. GitHub redirects the old address, so
  existing clones and links keep working, and an existing installation folder can keep its name.
  The Comfy Registry name **ComfyUI-MiniMaxH3-Studio** is unchanged.

</details>

<details>

<summary><strong>1.3.2 — App Mode finishes on current ComfyUI</strong></summary>

- App Mode runs finish again on current ComfyUI versions. ComfyUI now adds extra details to each
  saved video, which 1.3.0 did not recognize, so a finished run could stay at "Verifying the exact
  saved output" indefinitely.
- If ComfyUI's saved-video message is missing or not recognized when the run finishes, the sidebar
  looks the video up in that run's ComfyUI history for up to about 16 seconds. If it still cannot
  be matched, the run ends with a message and **Continue with native nodes** instead of waiting.
- The **H3 Reference Registry** node refuses more than three audio tracks in total, including video
  soundtracks, before generation starts. This matches the sidebar and the native H3 limit.

</details>

<details>

<summary><strong>1.3.0 — Ordered references, original-size assembly and clearer cut reports</strong></summary>

- Ref2VA now executes linked references from the sidebar and bundled reference graphs.
- Select and reorder up to 9 images, 3 videos and 3 audio references, within a total of 12 files
  and 3 audio tracks including video soundtracks. Move or remove individual references and see
  their final labels before applying the graph. At least one image or video is required.
- Assemble at the segments' original size, 24 fps and 32 kHz stereo by default, with one final
  video encode. The previous 512 × 512, 30 fps, 48 kHz format remains selectable.
- Review a report for each cut: **smooth**, **visible change** or **not measured**. These bounded
  measurements describe the cut; they do not guarantee visual or audio continuity.
- A finished sequence can offer assembly when the media tools become ready later, without
  restarting ComfyUI. English assembly inputs now show separate segment and cut counts.

</details>

<details>

<summary><strong>1.2.1 — Manual media tools setup and sequence assembly fix</strong></summary>

- The extension no longer downloads or installs FFmpeg. **Settings → Media tools** now opens the
  exact download page, shows the archive name and SHA-256, and admits the extracted **bin**
  folder after verifying both programs. Retry the action you started once the tools are selected.
- A **?** button beside **Media tools** explains setup, checksum verification and the supported
  build in English, Traditional Chinese and Simplified Chinese.
- Tools that 1.2.0 or earlier already set up keep working without changes. Leftover files from an
  earlier interrupted setup are removed only when you choose the cleanup control.
- Sequences built from your own ComfyUI video generations now assemble; earlier versions
  refused those segments because of their color tag and their millisecond-rounded length.

</details>

<details>

<summary><strong>1.2.0 — Title decorations, editor updates and local perception setup</strong></summary>

- Style titles with strokes, sharp shadows and background padding. Preserve literal line breaks
  in preview and final rendering, and enable or reset each decoration separately.
- Save accepted title styles in project files and acknowledged draft recovery. Older 1.1.0
  readers refuse the new optional decoration settings rather than silently discarding them.
- Configure qualified local visual or audio analysis through an operator-owned startup file,
  then inspect readiness in **Settings → Local perception**. Execution requires its supported
  native Windows setup; refreshing status does not launch a model or change configuration.
- The timeline toggle is now called **Ripple edits** and keeps its existing edited-track scope.
- Reduce repeated redraws of unchanged timeline, monitor and media controls during
  edits. Keep seeking and toolbar actions synchronized with the current editor state.

</details>

<details>

<summary><strong>1.1.0 — Project files, recovery and editor improvements</strong></summary>

- Save and open editable `.h3proj` projects, with explicit relinking when media is missing.
- Optionally retain verified generated videos and recover acknowledged drafts with data-only
  undo/redo after a restart. Each storage option is off by default.
- Adjust clip volume, mute and fades in the Inspector, preview and final render; enjoy steadier
  playback across edits and cuts, reliable timeline shortcuts and clearer title-insertion feedback.
- Generated-video closure now accepts Linux host paths. Editor media and durable recovery still
  require their supported Windows setup.
- Source and Registry distributions include complete public developer inputs and exclude private
  records, dependency installations and caches.

</details>

<details>

<summary><strong>1.0.2 — Assisted prompt writing and model setup</strong></summary>

- Set up Ollama or a remote provider, reload available models and choose an exact model; readiness
  is checked automatically, and reloading keeps the selection when the model is still available.
- Browse provider-reported model dates, limits and lifecycle labels, with a local filter for large
  model lists and requests adapted to each provider's API.
- Use **Refine prompt** to direct a revision while preserving exact dialogue, visible text,
  reference roles and timing. Every suggestion remains yours to review before applying.
- Read and compare prompts without losing local edits, focus, text selection or scroll position.
- Review typed semantic suggestions with a bounded repair attempt for invalid responses. The
  canvas **H3 Semantic Proposal Producer** can use an exact installed Ollama model while keeping
  historical workflows compatible.

</details>

</details>

## Contents

- [Features](#features)
- [Before you start](#before-you-start)
  - [Requirements](#requirements)
  - [Compatibility](#compatibility)
- [Install and update](#install-and-update)
  - [Install](#install)
  - [Update an existing installation](#update-an-existing-installation)
  - [Media tools](#media-tools)
- [Quick start](#quick-start)
- [The sidebar at a glance](#the-sidebar-at-a-glance)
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
  - [Write a storyboard script](#write-a-storyboard-script)
  - [Generate and assemble in the editor](#generate-and-assemble-in-the-editor)
- [Canvas nodes](#canvas-nodes)
- [Assisted authoring (optional)](#assisted-authoring-optional)
- [Privacy and storage](#privacy-and-storage)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)
- [More documentation](#more-documentation)
- [License](#license)

## Features

- **Inspectable prompts.** Turn your idea, references, duration and exact dialogue or on-screen
  text into a structured plan, a prompt and a validation report. Missing information stays
  visible instead of being guessed.
- **Five task modes.** Text to video, opening image, first and last frames, ending image, or a
  reference set of image, video and audio with explicit roles.
- **One-click official workflows.** App Mode writes the official MiniMax H3 workflow for your mode
  into the active workflow tab using the H3 weights you have installed, or connects your prompt to
  an H3 graph you already have. Use a separate empty tab to try the official template while keeping
  your current workflow. Crop a first frame, last frame or reference image before the canvas is
  prepared.
- **Fast generation.** On by default. App Mode and longer-video generation use fewer steps when
  the mode's **Lightning LoRA** is available: 8 by default. Without it, or with fast generation
  off, normal mode runs 20. Each count can be set from 1 to 50.
- **Model files.** Choose the **Video model** or **Reference video model** and its
  **Lightning LoRA**, plus the shared **Text encoder**, **Video VAE** and **Audio VAE**
  in [**Settings → Models**](#model-files). Set **Steps for this LoRA** for each LoRA group.
- **Production workbench.** Collect generated clips as segments of a project; reorder, replace or
  regenerate them, preview them and pick which ones to edit.
- **Longer videos.** Plan a 4 to 60 second video as a storyboard, generate its segments one after
  another and join them. A longer video can also go on from the end of a video of your own.
- **Built-in editor.** Arrange clips on up to eight tracks, trim and split, add text, picture and
  video overlays, adjust position, crop, colour, transitions and each clip's volume and fades,
  generate a transition between two clips, then render and download an MP4.
- **Optional assisted authoring.** Ask Ollama or Gemini to suggest prompt improvements; you accept
  or reject every suggestion. OpenAI and Anthropic connections support model discovery and
  readiness checks.
- **Project files and optional recovery.** Save accepted editable work to `.h3proj` files. On a
  qualified local Windows or Linux host, opt in to metadata or draft recovery. Retaining verified
  generated clips uses the media tools on Windows x64 or Linux (x86-64 or ARM64). Exported projects
  do not embed media or execution permissions.
- **Three languages.** English, Traditional Chinese and Simplified Chinese.

Public source and Registry packages include the test suites and their support files. See
[development and testing](docs/DEVELOPMENT.md) for environment setup and validation commands.

## Before you start

### Requirements

- **ComfyUI** with its native MiniMax H3 nodes (`MiniMaxH3ImageToVideo`,
  `MiniMaxH3ReferenceToVideo`), the official `video_minimax_h3_*` workflow templates and a frontend
  that supports sidebar extensions. Python 3.10 or newer. Continuous joins, generated transitions
  and longer videos in the frame modes also use the native `MiniMaxH3AddGuide` node.
- **MiniMax H3 model weights** and suitable hardware to generate video. Building and checking
  prompts needs no weights.
- **Windows x64, Windows ARM64, Linux x86-64 or Linux ARM64 with 64-bit Python** for the clip editor,
  Production import, longer-video assembly and final rendering.
  These features use the
  [media tools](#media-tools), which you provide and the extension verifies. Retaining verified
  generated clips needs Windows x64 or Linux (x86-64 or ARM64).
- **A short ComfyUI folder path on Windows** for rendering a final video from the editor timeline.
  The longest temporary file path must fit within 259 UTF-16 code units, so the ComfyUI folder's
  absolute path can be at most 96 UTF-16 code units. For deeper installations, move ComfyUI to a
  shorter folder before using **Render final video**.
- **Folder permissions on Linux.** Group write access to the ComfyUI folder, or to a folder above
  it, is accepted only when that group is yours alone: a local group with your user name and no other
  member, and no access list on the folder. A shared group or write access for everyone is refused.

The package has no required Python dependencies and never installs or changes ComfyUI, its
frontend or your models.

### Compatibility

The sidebar checks what your host actually provides (the native H3 nodes, their inputs, the
templates and the frontend functions it uses), not a version number. If something is missing, the
message names it. The canvas nodes keep working even when the sidebar cannot load.

- The prompt pipeline runs on Windows, Linux and WSL. On a qualified local Linux host,
  **Project file** in Production supports saving and restoring editable drafts, and Settings
  supports recovery metadata. The media features described above run on Windows x64, Linux x86-64 and
  Linux ARM64, and are offered on Windows ARM64, except that retaining verified generated clips needs
  Windows x64 or Linux (x86-64 or ARM64), and that Windows ARM64 has no local perception yet.
  There, an x64 Python running under emulation counts as Windows ARM64. On Windows ARM64 the final
  render was tested on a hosted
  ARM64 virtual machine without a graphics card; ComfyUI itself has not been run
  on a Windows ARM64 computer for this release. Linux ARM64 was tested on one machine without a
  graphics card: media tools setup, Production import, two clips on the editor's timeline, the final
  render with its preview and download, recovery after a ComfyUI restart, and joining the segments of
  a longer video from clips made earlier on another computer. Making videos was tested on a second
  ARM64 Linux computer with a graphics card, using an earlier build of this version, not the final
  one. No longer video has been generated on ARM64 Linux.
- These are the combinations this release and earlier releases were tested on. They are tested
  combinations, not minimum versions.
  - A longer Text to Video plan with an added LoRA was generated on ComfyUI 0.49.0 with frontend
    1.62.3: two 5-second segments with a cut.
  - Longer Text to Video (T2VA) plans were generated on ComfyUI 0.47.0 (v0.47.0 plus 18 commits)
    with frontend 1.60.3: three 5-second segments, with cuts and with continuous joins, assembled
    and imported, and five-segment, 60-second films at 6 steps.
  - Longer videos were also generated and assembled at 8 steps on ComfyUI 0.47.0: Text to Video
    plans of 20 and 60 seconds with a reference picture, with continuous joins and with cuts, and a
    27-second Reference set (Ref2VA) plan with user-supplied references.
  - App Mode, Production, longer videos, the clip editor and Settings were exercised on ComfyUI
    0.47.0 (v0.47.0 plus 18 commits) with frontend 1.60.3, with three clips generated.
  - Fast generation at 6 steps was run on ComfyUI 0.46.0 (v0.46.0 plus 39 commits) with
    frontend 1.59.11, for a single T2VA clip and for a two-segment reference-set sequence.
  - Reference-set (Ref2VA) longer videos were generated and assembled at 4 steps on ComfyUI 0.42.0
    (v0.42.0 plus 50 commits) with frontend 1.57.1: two 5-second segments from one image, and
    three from an image and a video.
  - The sidebar layout was checked, without generating a video, on ComfyUI 0.46.0 (v0.46.0 plus
    39 commits) with frontends 1.59.11 and 1.61.7.
  - Optional recovery on Linux was checked, without generating a video, on a WSL2 distribution with
    an ext4 file system, ComfyUI 0.46.0 and frontend 1.59.15.
  - Earlier releases were tested on ComfyUI 0.42.0 with frontends 1.55.18 and 1.57.1 for the clip
    editor, image crop and the start check of App Mode, without generating a video. Starting on a
    crop-prepared canvas was tested on ComfyUI 0.42.0 with frontend 1.57.1, and longer videos in
    the frame modes on ComfyUI 0.42.0.
- Longer-video generation checks the installed H3 implementation separately. If it reports an
  incompatibility, use a complete, compatible ComfyUI installation; installing FFmpeg or waiting
  does not fix it.

If you open ComfyUI through a reverse proxy, a port mapping or a host name other than `localhost`,
see [opening ComfyUI from another address](docs/SECURITY_AND_PROVIDERS.md#opening-comfyui-from-another-address).

## Install and update

### Install

To install manually:

1. Save any open ComfyUI workflows and download the videos you want to keep, then stop ComfyUI.
2. Clone or copy the complete repository into `ComfyUI/custom_nodes/MiniMaxH3-Studio`:

   ```bash
   cd ComfyUI/custom_nodes
   git clone https://github.com/rookiestar28/MiniMaxH3-Studio.git
   ```

   Keep both the root `__init__.py` and the `comfyui_h3_context/` folder.
3. Start ComfyUI and check that the H3 Context nodes and the **MiniMax H3 Studio** sidebar appear.

Installation does not download models, contact a provider or run a frontend build; the browser
extension comes prebuilt.

If the package is available through your Comfy Registry or ComfyUI Manager, search for
**ComfyUI-MiniMaxH3-Studio**, or run:

```text
comfy node install minimax-h3-studio
```

### Update an existing installation

On a Windows on ARM computer where you use local perception with 1.4.9 under an emulated x64
Python, stay on 1.4.9: 1.5.0 has no local perception there. If you update any Windows on ARM
computer that runs an emulated x64 Python, download the Windows ARM64 media tools that the **Media
tools** card names: the x64 ones you used with 1.4.9 are refused.

Before 1.5.0, a longer video left out an added LoRA or another model loader without saying so. A
further **Load LoRA** node (model only) and the MiniMax H3 sigma shift are now carried. A node it
cannot carry is named and the video does not start: remove it, bypass it, or connect its source
directly.

Keep the previous version for rollback. Save accepted Production/editor work as a `.h3proj` file
and preserve its media separately before updating. A workflow save or downloaded video does not
back up the editable project. Optional recovery covers only acknowledged server saves, not edits
still waiting in the browser.

1. Save your workflows and download the videos you want to keep. In a tab that App Mode or a
   longer video wrote into, turn ComfyUI's **Auto Save** off and do not choose plain Save: close the
   tab without saving, or use **Save As** with a new name and then close the first tab without
   saving.
2. Replace the whole package with the new version. Do not mix files from two versions, and do not
   keep a second copy of this pack beside the first.
3. Restart ComfyUI and refresh the browser. If the old interface still shows, hard-refresh after
   checking that the host loaded the intended version. The sidebar header shows the loaded
   version; when the host provides them, hover it to read the short **sources** and **bundle**
   build identifiers. A **!** beside the version means the loaded browser file does not match its
   build record, which can happen when files from two versions are mixed.

### Media tools

The clip editor, Production import, longer-video assembly and final video rendering use one exact
FFmpeg build for each supported system:

- **Windows x64 with 64-bit Python:** the BtbN FFmpeg-Builds `win64` GPL build
  `autobuild-2026-11-30-12-45` (FFmpeg 8.1.3).
- **Windows ARM64 with 64-bit Python (native, or x64 under emulation):** the BtbN FFmpeg-Builds
  `winarm64` GPL build `autobuild-2026-11-30-12-45` (FFmpeg 8.1.3).
- **Linux x86-64 with 64-bit Python:** the BtbN FFmpeg-Builds `linux64` GPL build
  `autobuild-2026-11-30-12-45` (FFmpeg 8.1.3).
- **Linux ARM64 with 64-bit Python:** the BtbN FFmpeg-Builds `linuxarm64` GPL build
  `autobuild-2026-11-30-12-45` (FFmpeg 8.1.3).

On Linux the media tools need a 64-bit system with glibc 2.28 or newer and kernel 4.18 or newer.
Distributions built on musl, such as Alpine, are not supported. On ARM64 they were tested with 4 KB
memory pages and glibc 2.41; kernels with 16 KB or 64 KB pages were not tested.

- **Provide the supported tools.** In **Settings → Media tools**, choose **Open download page**, then
  download the archive named on the card and compare its SHA-256 with the value shown. The **?** button
  beside **Media tools** shows these steps, including checksum commands, in your language. The extension
  verifies both programs before saving the selection; retry your original action after selecting them.
  - **Windows x64:** the
    [release page](https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45),
    `ffmpeg-n8.1.3-1018-g945159fc5b-win64-gpl-8.1.zip` (about 188 MB). Extract it yourself, enter the
    **bin** folder containing both `ffmpeg.exe` and `ffprobe.exe`, then choose **Use folder**.
  - **Windows ARM64:** the
    [release page](https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45),
    `ffmpeg-n8.1.3-1018-g945159fc5b-winarm64-gpl-8.1.zip` (about 130 MB). Extract it yourself, enter
    the **bin** folder containing both `ffmpeg.exe` and `ffprobe.exe`, then choose **Use folder**.
  - **Linux:** the
    [release page](https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45),
    `ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz` (about 60 MB); on 64-bit ARM it is
    `ffmpeg-n8.1.3-1018-g945159fc5b-linuxarm64-gpl-8.1.tar.xz` (about 50 MB). Extract it yourself with
    `tar -xf`, enter its **bin** folder containing both `ffmpeg` and `ffprobe` (a local folder that
    allows running programs, not a `noexec` mount), then choose **Use folder**. The build links the C
    library dynamically; if your system cannot start it, the card says the tools were found but could
    not start.
  - **Linux folder permissions for the tools:** `ffmpeg`, `ffprobe` and every folder above them must
    not be writable by a group or by others, even by a group of your own. Run `chmod go-w` on the two
    programs and on each of those folders, or move the tools out of a shared folder such as `/tmp`.
- **Automatic discovery.** A supported pair in your Python environment or on `PATH` is found on
  first use. Choose **Check again** after changing `PATH`; **Advanced → Search automatically**
  clears a saved local selection and restores discovery. A copy that an earlier version set up on
  Windows x64 holds the older build and is no longer used; provide the supported build as above.
  Earlier setup leftovers are removed only by the explicit cleanup control, which preserves an
  older copy until its managed replacement is verified.
- **Offline or managed computers.** Select a locally provided supported pair with **Use folder**.
  The extension performs no media-tool download, archive extraction or executable installation.
- **Administrators** can set `H3_CONTEXT_AUTHORIZED_FFMPEG_PATH` and
  `H3_CONTEXT_AUTHORIZED_FFPROBE_PATH` to the two programs in one folder; this overrides everything
  else. `H3_CONTEXT_AUTHORIZED_MEDIA_SCRATCH_ROOT` can also name the temporary media folder; it is
  accepted only together with both program paths.
- **Linux: what else a chosen tool folder must meet.** Besides not being writable by a group or by
  others (the card then says **The media tools or a folder above them are writable by a group or by
  others.**):
  - `ffmpeg` and `ffprobe` are ordinary files with the execute permission: no symbolic link and no
    second hard link;
  - both belong to the account that runs ComfyUI, so a copy installed with `sudo` is refused unless
    ComfyUI itself runs as root;
  - every folder above them belongs to that account or to root, with no folder of root's inside one
    of yours, and none is a symbolic link;
  - they are on a local ext4, XFS, Btrfs, F2FS, tmpfs or overlay file system that allows running
    programs, so ZFS, NTFS, network folders and `noexec` mounts are refused.

  For any of these the card says the folder holds a media tools version this extension does not
  support (for a symbolic link in the folder's path, that it does not contain usable media tools),
  unless it finds write access for a group or others first and says that instead.
  Downloading the build again does not help.

  Where the card asks for `chmod go-w` and that changes nothing (an NTFS, exFAT or network mount),
  or where the tools lie below `/tmp`, move them to a folder of your own on a local file system.

Any other FFmpeg build, a modified file or a build made for another system or processor is not
used, and 32-bit Python and other systems are not supported; the card says why. To check a copy
yourself, compare these SHA-256 fingerprints:

- Windows x64 `ffmpeg.exe`: `c093e1393774bb68b78c03fd719e63f5832aa2cbf3908889a45ab7336858095e` <!-- pragma: allowlist secret -->
- Windows x64 `ffprobe.exe`: `a12a8fb843b78c80d9e431c550fcddedde6af5f022944e2b580c408153fa4059` <!-- pragma: allowlist secret -->
- Windows ARM64 `ffmpeg.exe`: `8c120809b48d85842bcb3cefbe830d5f31c9b3adadf5364098d4082ef4d796f4` <!-- pragma: allowlist secret -->
- Windows ARM64 `ffprobe.exe`: `b149f494bdac50453240bef693a8bfba45cc94d75603b54c0df4735eb8291c8a` <!-- pragma: allowlist secret -->
- Linux x86-64 `ffmpeg`: `080f4ec79a5f2a28e59cbacb4be1319dbefb7cf31fd5656418a9429c1b553e51` <!-- pragma: allowlist secret -->
- Linux x86-64 `ffprobe`: `06c42aceb3540ac7d536c1e8ce865259e3f39df211c6acb53c48606ef54fdea2` <!-- pragma: allowlist secret -->
- Linux ARM64 `ffmpeg`: `7516fb98c569f5d3a606f2048ee3b6f6ef33e1abeaa359378038e54c5fffc394` <!-- pragma: allowlist secret -->
- Linux ARM64 `ffprobe`: `05eeb62a1e32dd51d95073e7c81767f2cce2705ea4c5c8a9d693aaf608f4e68a` <!-- pragma: allowlist secret -->

FFmpeg is licensed separately under GPL-3.0-or-later and is not shipped with this package.

## Quick start

1. Save your current ComfyUI workflow. To try the official H3 template separately, open a new empty
   workflow tab and make it active.
2. Open **MiniMax H3 Studio** in the ComfyUI sidebar.
3. On the **Context** page, choose a task mode, describe the video and set a duration of 4 to 15
   seconds.
4. If the canvas already has image, video or audio nodes you want to use, choose them for that
   mode. In an empty tab there is nothing to choose yet; leave the sources unchosen.
5. Press **Start H3 App Mode**. The official workflow appears in the active tab. For I2VA, FL2VA
   and L2VA, each frame you left unchosen becomes its **Load Image** node from the template. For
   Ref2VA, leaving every reference unchosen keeps the template's **Load Image** nodes. They hold
   sample images until you set your own, and the sidebar lists the nodes that still need them.
   For Ref2VA, then choose the references in the pickers.
6. Check the workflow's settings and queue it with **Apply and queue current H3 graph** or
   ComfyUI's own Queue button.
7. When the video is ready it appears on the **Production** page. Each new run from the same
   workflow adds a segment to the same project.

To use your own H3 workflow, keep its tab active and follow
[Connect and queue current canvas](#start-h3-app-mode). If you want to leave the current canvas
untouched, choose **Keep canvas and exit H3 App Mode** when offered.

## The sidebar at a glance

Open **MiniMax H3 Studio** from the ComfyUI sidebar and use the switch in its title bar to choose a
page. The title bar and custom sidebar popovers use a frosted surface. Reduced-transparency and
forced-colors settings use solid surfaces.

| Page       | What it is for                                                                                |
| ---------- | --------------------------------------------------------------------------------------------- |
| Context    | Choose a task mode, describe the video, pick references, review the prompt and start App Mode |
| Production | Your generated clips as a project, longer-video planning, and the entry to the clip editor    |
| Settings   | Language, fast generation, model files, media tools, recovery metadata, retained media, local-perception status and the optional assisted-authoring provider |

**Settings** groups media tools, recovery metadata, retained media, local perception and provider
controls in cards. On/off controls such as **Fast generation** use switches.

**Settings → Language** offers **Automatic (ComfyUI locale)**, English, Traditional Chinese and
Simplified Chinese.
The Chinese options are listed in their own languages.

**Settings → Local perception** shows whether the host's existing visual and audio setup is
available. **Refresh status** reads its readiness; it does not install dependencies, launch a
model or reread startup configuration. Local perception runs only on its supported native
Windows x64 setup; it is not supported on Linux. Ask the host operator to
configure it using the
[local-perception setup instructions](docs/HOST_INTEGRATION.md#local-perception-visual-and-audio),
then restart ComfyUI after changing the startup file. These host settings are separate from
assisted-authoring provider connections and cannot be edited on this page.

The prompt is built on the ComfyUI host by the same nodes you can use on the canvas, so the sidebar
and the canvas never disagree.

## Create a clip

<p align="center">
  <img src="assets/app_mode.jpg" alt="The Context page of the MiniMax H3 Studio sidebar" width="75%">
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
`hard_constraints` input of **H3 Context Request** (see [Canvas nodes](#canvas-nodes)). Its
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
- choose **Optimize prompt** when [assisted authoring](#assisted-authoring-optional) is set up, then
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
  <img src="assets/production.jpg" alt="The Production page with the production workbench" width="75%">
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
  <img src="assets/clip_editor.jpg" alt="The clip editor with the media bin, preview, inspector and timeline" width="75%">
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
  [Project files](docs/PROJECT_FILES.md) for media relinking and the difference between a written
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
close the project. See [Project files](docs/PROJECT_FILES.md).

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
  [Project files](docs/PROJECT_FILES.md) for limits, save acknowledgements and media relinking.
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
See [assembly diagnostics](docs/HOST_INTEGRATION.md#production-assembly-diagnostics).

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

## Canvas nodes

The sidebar's prompt-building features are built on canvas nodes you can also use directly. The
smallest route is:

```text
Request -> Plan -> Compiler -> Validator -> Preview
```

**H3 Context Request** holds your intent, task mode, duration and hard constraints. **H3 Context
Plan** and **H3 Context Compiler** turn it into a plan and the final prompt. **H3 Context
Validator** reports problems without rewriting anything, and **H3 Context Preview** shows the
result. Add **H3 Reference Registry** for reference media, and **H3 Native MiniMax H3 Adapter** to
connect the prompt to ComfyUI's H3 nodes. Media always stays on its own connections.

All 30 nodes, grouped by purpose:

| Group                  | Nodes                                                                                                                                                                                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core prompt pipeline   | Context Request, Reference Registry, Context Plan, Full-Reference Plan, Context Compiler, Context Validator, Context Preview, Context Audit Override                                                                                                                                |
| Detailed planning      | Hard Constraint Producer, Intent Graph Producer, Evidence Fusion Producer, Cross Reference Producer, Directive Authority Producer, Full Reference Timeline Producer, Feasible AV Timeline, Hierarchical Evidence Reduction, Constrained Semantic Planning, Source-Profiled Renderer |
| Media and perception   | Media Admission Producer, Visual Perception Producer, Audio Perception Producer                                                                                                                                                                                                     |
| Generation and sidebar | Native MiniMax H3 Adapter, Product Shell Boundary, Local Reconstruction Acceptance, Sequence Continuation Tail, Sequence Continuation Finish                                                                                                                                        |
| Providers and status   | Provider Transparency, Reliability Status, Semantic Proposal Producer, Official Context-IR                                                                                                                                                                                          |

A few nodes worth knowing:

- **H3 Context Sequence Continuation Tail** supplies the previous segment's picture and audio
  ending to a prepared continuous join. **H3 Context Sequence Continuation Finish** trims the
  generated lead-in when needed and keeps the end available for the next segment. Sequence
  preparation supplies these nodes' temporary inputs.
- **H3 Context Audit Override** records a deliberate decision to proceed with a prompt edit while
  keeping the original diagnostics visible.
- **H3 Intent Graph Producer** has a `complete_silence` option. Turn it on only when silence is the
  intended sound; an empty soundscape otherwise counts as unspecified.
- **H3 Provider Transparency** and **H3 Reliability Status** only display information; they never
  call a provider or start, retry or cancel work.
- **H3 Visual Perception Producer** and **H3 Audio Perception Producer** describe short media
  locally after a host operator sets them up (see [host integration](docs/HOST_INTEGRATION.md)).
  Without that setup, the node refuses to run and says the perception profile is unavailable or
  needs configuration; describe the fact yourself or enter it as a hard constraint.
- **H3 Official Context-IR** needs a connection supplied by the host and otherwise refuses to run.

Bundled files:

- `subgraphs/`: the reusable **H3 Context Assistant** (base and reference) and **H3 Product Shell
  Boundary** graphs.
- `workflows/`: example graphs that need no models, in ComfyUI's API format (each file's `prompt`
  section), covering the base, reference and full-reference routes and the other node groups.
  Use the current bundled reference examples when upgrading. In an older saved API prompt,
  connect each reference to its own numbered Registry input instead of placing several links
  inside one input value.
- `examples/minimal_core_pipeline.py`: a pure-Python example that needs neither ComfyUI nor a
  provider.

None of these load model weights or promise a particular result.

## Assisted authoring (optional)

Assisted authoring is off by default, and the normal path needs no provider; **None selected** is
the default. It powers **Optimize prompt** and **Refine prompt** on the Context page. Set it up in **Settings → Assisted
authoring provider**:

| Profile                              | Runs on                             |
| ------------------------------------ | ----------------------------------- |
| `ollama.local`      | Your own Ollama on the ComfyUI host |
| `anthropic.remote`  | Anthropic                           |
| `openai.remote`     | OpenAI                              |
| `gemini.remote`     | Google Gemini                       |

Prompt generation is enabled for Ollama and Gemini in this release. OpenAI and Anthropic support
connection setup, model discovery and readiness checks; prompt generation is currently unavailable
for those connections.

For Ollama:

1. Choose Ollama, then **Reload available models**.
2. Pick the **Exact model**. Its readiness check runs automatically.

For Anthropic, OpenAI or Gemini:

1. Choose the provider and read **What leaves this computer**.
2. Enter your API key and choose **Allow text-only requests and reload models**.
3. Pick the **Exact model**. Its readiness check runs automatically; switching models within the
   same connection keeps the permission you granted.

Use **Optimize prompt** or **Refine prompt** when the selected connection is ready and assisted
execution is available. A reachable provider may still show that execution is unavailable.
Open **Consent** to **Withdraw consent**, which removes the permission, and **Credential** to
**Discard** the API key.

With your own Ollama, a model can take a while to load and answer on a slower machine, so Studio
sets no time limit on that call. It loads the model once for the action and unloads it when the
action ends, which frees its memory; a model you also use elsewhere loads again there. The action
ends when the model answers, when you cancel, or with an error if Ollama stops responding. A model that reports a thinking capability is asked to think
before it answers; only its final answer is used. If a suggestion has lost a heading the prompt
needs, Studio asks the model to repair it once, and does not offer a suggestion that is still
incomplete.

The model list uses the provider's exact identifiers. Large lists offer a local filter; model
dates, limits and lifecycle labels appear only when the provider reports them. **Reload available
models** keeps the selected model and refreshes its readiness if it is still present. If the model
disappears, the selection and readiness are cleared; choose a model from the current list.

**Refine prompt** takes a revision instruction of up to 2,048 characters and 8,192 UTF-8 bytes.
It can revise wording and style, or add camera moves and cuts between shots. Protected dialogue,
visible text, reference labels, reference roles and timing stay exact. Dialogue that you typed into
the prompt text can still be changed by **Optimize prompt** and **Refine prompt**: compare the lines
before you accept a rewrite. Optimize and Refine retain
required content already present and never introduce forbidden content that was absent. An
explicit static-camera, no-cuts or single-shot restriction still wins, and added cuts must fall
within the clip's duration. Change typed facts through their existing controls. Stage an unstaged
prompt edit first, and resolve any active proposal before asking for another suggestion. Your
instruction stays in browser memory for the current workspace.

**Reader** retains your text, selection and scrolling when you return to the editor.
**Compare with current report** shows the report and the active proposal separately and retains
newer local edits. These views do not send requests or accept a proposal. Copy and export continue
to use the current report; viewing a candidate does not make it the accepted prompt.

- Only prompt text, revision instructions and derived text are sent, never media. A suggestion is shown for you to accept, edit or reject; nothing
  is applied automatically, and a failure never switches to another provider.
- Switching providers or replacing credentials requires permission for the new setup. Sessions
  expire after 30 minutes without use or eight hours in total, and a ComfyUI restart clears them.
- Billing, quota and data retention are between you and your provider.

The canvas **H3 Semantic Proposal Producer** is configured separately. Choose `ollama.local` and
enter an exact installed Ollama model identifier in `ollama_model`. It checks the model's current
native identity and completion capability before generating, and finishes cleanup before a proposal
can be reviewed. The previous exact-model profile remains available for historical workflows.

Semantic suggestions have separate subject, scene, action, camera, style and audio fields, grounded
in the facts you supplied. Exact dialogue and text bindings remain protected. An invalid semantic
response can receive one bounded repair attempt; a repaired suggestion still needs your review and
is never applied automatically.

See [Security and providers](docs/SECURITY_AND_PROVIDERS.md#assisted-authoring-providers) for what
is sent and checked.

## Privacy and storage

Prompt building, previews and final rendering happen on the ComfyUI host and in your browser. If
ComfyUI runs on another computer, your prompts and media are processed there too, and the sidebar
adds no sign-in of its own. No feature sends media to an assisted-authoring provider, and
credentials are never saved into workflows, reports or diagnostics. The optional **H3 Official
Context-IR** node sends its prompt, and any connected media as public HTTPS URLs, to MiniMax only
when the host supplies a connection.

| What                                 | Where and for how long                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| Copies of verified generated videos  | ComfyUI's private user data; volatile process-scoped storage, not saved projects |
| Rendered final videos                | The media tools' temporary folder; about one hour, at most 16                         |
| App Mode diagnostics                 | Browser storage, 32 KiB across the four latest runs; codes only, no prompts or media  |
| Sequence reconnect pointer           | Browser storage until it expires                                                      |
| Production and editor workspace contents | Host memory; cleared on restart or after about 15 minutes without workspace activity |
| Project and provider session pointers | Tab session storage, cleared when the tab closes; these are not saved projects        |
| Provider credentials and permission  | Host memory only; 30 minutes idle or eight hours, cleared on restart                  |
| Optional workspace metadata          | Private host storage; enabled separately with **Keep recovery metadata** in Settings; no prompts or media |
| Optional retained videos             | Verified copies in private host storage; requires the media tools on Windows x64 or Linux (x86-64 or ARM64). Enable **Keep verified media** in Settings, then use **Retain output** on the Production page for a finished segment. Up to 16 videos and 256 MiB, with unreferenced copies expiring after seven days |
| Optional draft recovery              | Private host snapshots of acknowledged editable data and bounded undo/redo; enabled with **Save draft recovery** in the **Project file** controls; closed recoveries are kept for seven days |
| Exported `.h3proj` files              | The file you save or download; includes editable text, not media bytes                |
| Image crop                           | The crop dialog reads the chosen image from the ComfyUI host into your browser; App Mode writes no image file, and ComfyUI's Crop Image node may save a preview of the cropped picture in its temporary folder |

Verified generated-video copies use a random process folder under private user data, outside
ComfyUI's served input, output and temporary directories. The original output stays unchanged.
The live store allows at most 256 copies and 4 GiB, with a seven-day expiry. After a restart, the
next generated-copy operation performs bounded cleanup of recognizable folders whose owner has
exited; busy or unknown folders are retained. This storage is not durable recovery, and old
preview handles do not survive a restart. Download originals you need to keep, or explicitly
retain a verified copy on a qualified Windows x64 or Linux (x86-64 or ARM64) host. Turn on **Keep
verified media** under **Settings → Retained media**, then use **Retain output** in Production.

On Linux, the folder `__h3_context` in ComfyUI's user folder is readable only by the account that
runs ComfyUI. A backup, a sync tool or another account needs that account or root to read it, and
opening it again with `chmod` lasts only until the next start.

Metadata, video retention and draft recovery are three separate, default-off choices. Durable
storage requires a trusted single-user host on loopback, CORS disabled and no configured
public-origin override. Use fixed local NTFS storage on Windows, or a qualifying private
filesystem on Linux. See [Project files](docs/PROJECT_FILES.md#optional-server-recovery) for the
Linux checks. Recovery can contain private prompts and titles. Restoring it is always explicit.
Only a saved acknowledgement covers the named revision. It is not a zero-loss, power-loss or
cloud-backup guarantee. See [Project files](docs/PROJECT_FILES.md).

Thumbnails, filmstrips and waveforms are made from your media and can reveal private content.
Review workflows and screenshots before sharing them. More detail is in
[Security and providers](docs/SECURITY_AND_PROVIDERS.md).

## Known limitations

- **Longer videos** support T2VA, the three frame modes (I2VA, FL2VA, L2VA) and Ref2VA with
  one reference image, one reference video or both per segment. T2VA and Ref2VA plans can join
  segments continuously inside a shot; the frame modes cut. A Ref2VA segment supports at most
  one image and one video. Readiness checks plan and host support
  for about a minute; frame and reference sources are checked when generation starts and before
  each segment. After a page reload, a running sequence can be viewed but not resumed: cancel it
  and start again.
- **Chosen frames and references.** App Mode remembers your chosen frames and references by node
  number. After preparing the canvas, loading another workflow or switching to another workflow tab,
  choose them again before you prepare again, or another file can be used without a message.
- **Replacing a segment** of an imported plan ends that plan: **Assemble sequence** is no longer
  offered for it. When Production allows changes to the segment selection, changing it also ends
  the imported plan. A finished run can still show which boundaries joined. To assemble, plan the
  film again in a new project (see [Generating again](#generating-again)) and generate it there.
- **Audio as the only reference** is not offered.
- **Image crop** works on images from 32 to 16,384 pixels per side, and a crop is at least 32
  pixels wide and high.
- **Media features** (clip editor, import, assembly, rendering) need Windows x64, Windows ARM64,
  Linux x86-64 or Linux ARM64 and the media tools. Local perception is not available on Windows
  ARM64 yet.
- **Audio in the editor** comes from the main track's video only, with each clip's volume, mute and
  fades. Overlay videos are silent and there are no separate audio tracks.
- **Frame rates**: assembly defaults to the original-size 24 fps / 32 kHz stereo format; the
  selectable 512 × 512 format uses 30 fps / 48 kHz stereo. The editor's final render remains
  1920 × 1080 at 24 fps, up to 2.5 minutes.
- **Project media and recovery**. `.h3proj` files do not embed media. After a project is opened
  again, it cannot be previewed or rendered if it uses a still image, or a video that has no kept
  copy, such as a video of your own loaded through a Context. Durable metadata and draft
  recovery are opt-in on qualified local Windows and Linux hosts. Retaining verified clips
  requires the media tools on Windows x64 or Linux (x86-64 or ARM64). A crash can lose
  unacknowledged edits. Rendered files are temporary and are kept for about an hour. In a project
  you opened, relink missing media before you add a Production output or a generated transition.
  After that, **Relink media** is refused until you save the project and open it again.
- **Previews** in the monitor are approximate; check the rendered file.
- **Title characters**: bundled fonts cover Latin, Greek, Cyrillic and regional CJK. CJK supports
  regular and bold; turn off italic. A single face must cover the whole title. Emoji and other
  uncovered characters remain unsupported.
- **Quality**: validation and guide readiness check the prompt, not the visual result, and do not
  make this equivalent to MiniMax's own implementation.
- **Local perception** requires the qualified native Windows x64 setup described in the host
  integration guide, and is not supported on Linux. An unavailable status does not
  install a model or fall back to a provider.
- **Visual timeline**: the **H3 Full Reference Timeline Producer** needs a connected, qualified
  result from the **Visual Perception Producer** and an operator-configured local visual profile.
  Its timeline remains partial; without that setup, write prompts with the Plan and Compiler nodes.
- **Official Context-IR** needs a host-supplied connection.
- **Designed cuts**. The direction of travel may not carry across a designed cut.
- **Editor videos**. The Clip editor takes at most 3 videos per project, counting Context
  reference videos and generated transitions, so importing is a way to edit up to three segments,
  not a way to save a longer film. Use **Download film** for that. A Production output that has no
  colour primaries or transfer tag is refused when you add it to the Clip editor. A project at the
  largest reference-video limits (three videos of 1,800 frames) keeps 11 undo steps instead of 40.
- **Generated transitions** join two clips on the **Main** track only; clips on overlay tracks
  cannot get one.
- **Colour over long films**. Colour can drift over a long film. The change can be slight and
  recover in a later segment, or the picture can turn clearly warmer and darker partway through
  and stay that way.
- **Voices over long films**. In a film of about a minute with speech, a speaker's voice can come
  to differ from the opening after about 40 seconds, and the pronunciation can get worse. No way
  to prevent it is known.
- On Linux, an emulated processor is recognised only with kernel 6.1 or newer, and was checked with
  one version of one emulator (qemu). Rosetta for Linux, and an ARM64 environment emulated on an
  x86-64 computer, were not tested.
- Video generation uses the graphics driver, CUDA and PyTorch already installed for ComfyUI. H3
  Context does not install, pin or check them: make sure ComfyUI itself can generate on your
  computer first.
- Under WSL, keep ComfyUI's user directory on the Linux file system, for example in your home
  folder. On a Windows drive mounted in WSL the extension cannot register a finished video; the
  video itself stays in ComfyUI's output folder.

## Troubleshooting

**Setup and App Mode**

| Problem                                                          | What to check                                                                                                                                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H3 Context nodes are missing                                     | The complete repository must be directly under `custom_nodes`. Restart ComfyUI once.                                                                                                  |
| The sidebar is missing                                           | The ComfyUI frontend must support sidebar extensions, and the complete repository must be directly under `custom_nodes`. The sidebar does not depend on the native H3 nodes. The canvas nodes still work. |
| An old interface remains after updating                          | Make sure only one complete version is installed, restart ComfyUI and hard-refresh the browser.                                                                                       |
| I want to try App Mode without replacing my workflow             | Download a copy with ComfyUI's **Export**, then make a new empty workflow tab active. To leave the existing canvas untouched, choose **Keep canvas and exit H3 App Mode**.            |
| I want to use the prompt with my existing H3 workflow             | Keep its tab active and choose **Connect and queue current canvas** when offered. Use **Automatic (official names)** in **Settings → Models** for loaders whose current files you want to keep. |
| **Start H3 App Mode** stays disabled                             | The duration has not resolved yet, or a reference selection exceeds its limits. Queueing Ref2VA still needs a chosen image or video reference. A notice above the button names any other blocker, such as an unsupported host or template. |
| **Media tool status is unavailable.** with **Automatic setup is not available on this operating system.** on an ARM64 Linux computer | An x86-64 Python or ComfyUI run through an emulator is not supported. Use a Python and a ComfyUI built for your computer's own processor. |
| **Crop image** is unavailable                                    | Crop works when preparing a new canvas, on a host with ComfyUI's native Crop Image node. On a canvas that is already prepared, edit its Crop Image node. |
| **Execute / Export** asks you to prepare the canvas              | A crop is applied. In **Any good ideas? / Mode**, choose **Start H3 App Mode** or **Replace canvas and start H3 App Mode**, or reset the crop. |
| A model role is reported missing                                 | Choose an installed file for that role in **Settings → Models**, or install an official MiniMax H3 file and use **Automatic (official names)**.                                         |
| App Mode refuses a run                                           | Follow the reason shown. **Copy diagnostics** gives a report for support with private details left out.                                                                               |
| **Fast generation: unavailable** appears, or a run uses normal mode | Download the mode's **Lightning LoRA** or select a file ComfyUI lists in **Settings → Models**. For official templates, check for a template update. To choose normal mode, turn off **Settings → Fast generation**. |
| A request is rejected                                            | Read the first diagnostic and supply the named input, or fix the mode or duration conflict.                                                                                           |
| Validation passes but Guide readiness is **Incomplete**          | Add the missing information named in the reason. For intended silence, enable `complete_silence` on **H3 Intent Graph Producer**.                                                     |
| A perception node refuses to run, or **Settings** shows perception unavailable | No perception was set up on this host; describe the fact yourself or enter it as a hard constraint. |
| Actions fail when ComfyUI is opened through a proxy or host name | The ComfyUI log shows `H3 Context refused a browser request`. Add the page's exact origin to `H3_CONTEXT_PUBLIC_ORIGINS` and restart, or open the page at the address ComfyUI serves. |

**Media, editor and longer videos**

| Problem                                                   | What to check                                                                                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A media feature says it is unavailable                    | Open **Settings → Media tools** and follow the card: **Use folder**, **Check again**, or the reason shown.                                                 |
| **Final render unavailable on this host.** after every start, and the log says `render capability unavailable` | ComfyUI may have been closed, or the disk filled, while the final renderer was being set up. Free disk space, stop ComfyUI and open `__h3_context/media-runtime/scratch` in ComfyUI's user folder (or the folder you named in `H3_CONTEXT_AUTHORIZED_MEDIA_SCRATCH_ROOT`); on Linux, use the account that runs ComfyUI, or `sudo`. Remove a folder named `h3-render-` and 32 characters only if it is empty, or holds nothing but an empty `owner.json`. Then start ComfyUI. |
| A Production segment checkbox is disabled during a sequence | Clicking the segment still focuses it. Follow the hint beside the segment list to see when selection is available again. |
| **Import** is missing or does nothing                     | Select up to three finished segments in Production first.                                                                                                  |
| An imported clip is in the bin but not on the timeline    | Import only adds sources; click its card.                                                                                                         |
| An imported clip became unavailable                       | Keep its Production project available, or open a saved project and explicitly relink compatible retained media. A released source is never silently replaced. |
| **Add title** is unavailable                              | Read the reason beside the button. Choose an available font, shorten the text, or free a text track at the playhead when all eight track slots are in use. |
| The final render says the title font cannot render some characters | Remove uncovered characters, or turn off italic for CJK text, then render again. |
| The final render says the ComfyUI folder path is too deep | On Windows, move ComfyUI to a folder whose absolute path is at most 96 characters, then render again. |
| **Add title** says some characters are not supported      | Use supported Latin, Greek, Cyrillic or CJK characters. Remove uncovered characters such as emoji. CJK supports regular and bold only.                       |
| A number changed but the picture did not                  | Number fields apply on **Enter** or the group's apply button.                                                                                              |
| On-picture handles are missing                            | Select one clip, put the playhead inside it, and make sure the clip and track are enabled and unlocked.                                                    |
| The Audio tab is missing or has no effect                 | It appears only for a video with sound, and is heard only on the **Main** track.                                                                           |
| A keyboard shortcut does nothing                          | Finish or cancel a keyboard edit draft. Fields, menus and buttons outside the timeline keep their own keys.                                                |
| Thumbnails stay on **Loading thumbnail**, or waveforms and filmstrips do not appear | Check the media tools and that the source is still available. Importing the same source again does not help.                                               |
| The monitor shows **Preview unavailable**                 | Read the reason and choose **Retry**.                                                                                                                      |
| An edit is refused                                        | Read the reason (source length, locked track or placement) before trying again.                                                                            |
| The final video is longer than expected                   | Check **Content extent**, including disabled clips and clips on hidden tracks at the end.                                                                  |
| The render is labelled as an earlier revision             | You edited after rendering; render again.                                                                                                                  |
| A sequence cannot be resumed after a reload               | Cancel it and start again.                                                                                                                                 |
| Readiness expired before generating                       | Choose **Check readiness** again.                                                                                                                          |
| Readiness says the host does not provide every native MiniMax H3 workflow | The loaded native H3 implementation is incomplete or not supported; use a complete, compatible ComfyUI installation.                                                     |
| Readiness says the MiniMax H3 nodes in this ComfyUI are a version this extension cannot use for longer videos | Update ComfyUI. If it is already up to date, update this extension when a newer version is available. A single clip in H3 App Mode still works.            |
| A remote assisted-authoring profile does not run          | Check the message, profile, permission, API key and your provider quota.                                                                                   |

When reporting a problem, include the node name, the diagnostic code and the profile or contract
version. Remove credentials, URLs, private paths, media and provider responses from logs and
screenshots.

## More documentation

- [Project files](docs/PROJECT_FILES.md): Save/Open, media relinking and optional draft recovery.
- [Development and testing](docs/DEVELOPMENT.md): public source, tests and distribution verification.
- [Security and providers](docs/SECURITY_AND_PROVIDERS.md): what is sent, stored and checked.
- [Host integration](docs/HOST_INTEGRATION.md): optional services for host operators and developers.

## License

Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). The bundled Noto Sans fonts use the SIL
Open Font License 1.1. The compiled sidebar includes React, ReactDOM and Scheduler, which are
licensed under the MIT License; their notice is in [NOTICE](NOTICE). FFmpeg is not included: you
provide the supported build yourself, and it is licensed separately under GPL-3.0-or-later. The
official workflow templates are served by the ComfyUI frontend (Comfy-Org `workflow_templates`,
MIT) and are not redistributed here. Models and provider services have their own terms. This
project is not affiliated with or endorsed by MiniMax.
