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
  [Generate a transition between two clips](docs/USER_GUIDE.md#generate-a-transition-between-two-clips).
- The media tools, the Clip editor and longer-video assembly now work
  on Linux x86-64 and ARM64, and so does the final video render.
  On Windows ARM64 the media tools, the Clip editor and longer-video assembly are offered, and the
  final video render was tested on a hosted ARM64 virtual machine without a graphics card. ComfyUI
  itself has not been run on a Windows ARM64 computer for this release, and local perception is not
  available there yet.
  See [Media tools](#media-tools) for the exact build of each platform.
- A longer video can go on from the end of a video you already have. See
  [Start from a video of your own](docs/USER_GUIDE.md#start-from-a-video-of-your-own).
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
  finished or cancelled. See [Generate and assemble in the editor](docs/USER_GUIDE.md#generate-and-assemble-in-the-editor).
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
  See [Model files](docs/USER_GUIDE.md#model-files).
- Fast generation is on by default. With the mode's **Lightning LoRA** available, an official
  template runs 8 steps; without it, normal mode runs 20. Both counts can be set from 1 to 50,
  on **Any good ideas? / Mode** or in **Settings**. A status line names the result, for example
  **Fast generation: 8 steps**. See [Fast generation](docs/USER_GUIDE.md#fast-generation).
- Reference set (Ref2VA) plans can be generated as longer videos, with one reference image, one
  reference video or both per segment. Before, they could be proposed and reviewed but not
  generated. See [Longer videos](docs/USER_GUIDE.md#longer-videos) for the limits.
- In Text to Video, Production plans now continue across segment boundaries inside a shot by
  default and cut at shot changes. Reference set (Ref2VA) plans of two or more segments do the
  same. Frame modes cut at every segment boundary. Switch individual joins to cuts in the
  proposal, or use **Cuts only** for the whole plan. See [Continuous joins](docs/USER_GUIDE.md#continuous-joins)
  for limits and host requirements.
- A Text to Video plan of two or more segments that joins continuously first makes one reference
  picture from the text of the first segment, and every segment carries it. Each segment takes
  longer.
- **Download film** saves the whole assembled film, at any length, and the aggregate preview now
  covers films up to 60 seconds. See [Longer videos](docs/USER_GUIDE.md#longer-videos).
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
  [Write a storyboard script](docs/USER_GUIDE.md#write-a-storyboard-script).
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
- [Install and update](#install-and-update)
- [Quick start](#quick-start)
- [The sidebar at a glance](#the-sidebar-at-a-glance)
- [Create a clip](#create-a-clip)
- [Production](#production)
- [Clip editor](#clip-editor)
- [Longer videos](#longer-videos)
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
  in [**Settings → Models**](docs/USER_GUIDE.md#model-files). Set **Steps for this LoRA** for each LoRA group.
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

<details>
<summary><h2>Before you start</h2> Requirements, and the combinations this release was tested on. Click to expand.</summary>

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

</details>

<details>
<summary><h2>Install and update</h2> Installing, updating an existing installation, and setting up the media tools. Click to expand.</summary>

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

</details>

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
[Connect and queue current canvas](docs/USER_GUIDE.md#start-h3-app-mode). If you want to leave the current canvas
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

Describe the video on the **Context** page, choose a task mode and your references, review the prompt,
then start H3 App Mode. Fast generation and the model files are chosen in **Settings**.

In the user guide: [Create a clip](docs/USER_GUIDE.md#create-a-clip), with
[task modes and references](docs/USER_GUIDE.md#task-modes-and-references), [cropping](docs/USER_GUIDE.md#crop-frame-and-reference-images),
[dialogue and exact text](docs/USER_GUIDE.md#dialogue-and-exact-text), [App Mode](docs/USER_GUIDE.md#start-h3-app-mode),
[model files](docs/USER_GUIDE.md#model-files) and [fast generation](docs/USER_GUIDE.md#fast-generation).

## Production

Finished clips become segments of your project on the **Production** page. Reorder, replace or
regenerate them, preview them and choose which ones to edit.

In the user guide: [Production](docs/USER_GUIDE.md#production), with [project and segments](docs/USER_GUIDE.md#project-and-segments)
and [arranging and generating segments](docs/USER_GUIDE.md#arrange-and-generate-segments).

## Clip editor

Arrange clips on the timeline, trim and split them, add titles, pictures and overlays, then render
and download an MP4.

In the user guide: [Clip editor](docs/USER_GUIDE.md#clip-editor), with the [media bin](docs/USER_GUIDE.md#media-bin), the
[timeline](docs/USER_GUIDE.md#timeline), [keyboard shortcuts](docs/USER_GUIDE.md#keyboard-shortcuts), the [inspector](docs/USER_GUIDE.md#inspector) and
[rendering](docs/USER_GUIDE.md#render-the-final-video).

<a id="generate-a-transition-between-two-clips"></a>The editor can also
[generate a transition between two clips](docs/USER_GUIDE.md#generate-a-transition-between-two-clips).

## Longer videos

Plan a video of 4 to 60 seconds in **Production**, then generate its segments and join them in the
clip editor's **Sequence** tab.

In the user guide: [Longer videos](docs/USER_GUIDE.md#longer-videos), with [planning](docs/USER_GUIDE.md#plan-in-production),
[continuous joins](docs/USER_GUIDE.md#continuous-joins), [starting from a video of your own](docs/USER_GUIDE.md#start-from-a-video-of-your-own)
and [writing a storyboard script](docs/USER_GUIDE.md#write-a-storyboard-script).

<a id="generating-again"></a>To make a film once more, see [generating again](docs/USER_GUIDE.md#generating-again).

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
  film again in a new project (see [Generating again](docs/USER_GUIDE.md#generating-again)) and generate it there.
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

- [User guide](docs/USER_GUIDE.md): creating clips, Production, the clip editor and longer videos.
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
