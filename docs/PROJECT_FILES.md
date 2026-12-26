# Project Files

Use **Project file** in Production, the Editor summary, or the editor's Project menu. A `.h3proj`
file preserves accepted editable project data: segment order and relationships, draft prompts,
planning script and storyboard, source roles, tracks, cuts, text, fonts, transforms, effects,
transitions and the audio settings supported by the current editor. Unapplied Inspector drafts and
the editor's temporary selection, playhead, zoom and layout are not included. The file does record
which Production segments are selected.

Accepted title strokes, shadows and background padding are preserved by Save/Open and draft
recovery, including undo/redo. Older projects without those settings keep their existing style.
Project format version 1 remains in use, but a project using these optional decorations requires
a reader that supports them. Version 1.1.0 readers refuse such a project rather than silently
discarding the decorations; use version 1.2.0 or later to reopen it.

Directional wipe transitions (from the left, right, top or bottom) are preserved by Save/Open and
draft recovery. Project format version 1 remains in use, but a project or saved draft that uses a
directional wipe requires version 1.4.0 or later. Version 1.3.2 and earlier refuse such a project
rather than silently dropping the wipe.

Titles in Traditional Chinese, Simplified Chinese, Japanese or Korean are preserved by Save/Open
and draft recovery. Project format version 1 remains in use, but editing or rendering such a title
requires version 1.4.5 or later. Versions 1.4.0 and 1.4.1 open the project and keep the text, but
refuse to edit or render those titles.

A project or saved draft that holds a video of more than 512 frames, or more than 2,048 frames
across its videos, requires version 1.5.0 or later. 1.4.9 and earlier refuse it.

## Save And Open

**Save project** uses the browser's native save picker when available. **File written** means
the write and close completed for the captured revision. Edits made afterward remain unsaved.
The browser asks before you leave or reload the page while there are edits that would be lost.
**Download project** is also available. Browsers without the native picker use this fallback
automatically. **Download prepared** does not confirm that the browser wrote a file to disk.

After **New project**, the **Project title** field keeps the previous project's name until you
change it, and saving uses that name.

If you import outputs with **Import selected to editor** before you have opened an editor, a
project saved afterwards does not list the original reference files of its segments. Your edit
and the generated clips are saved.

**Open project** creates a new editable project. It does not replace your ComfyUI workflow or
submit a Context, generation or render. **Previous project** returns to the previous in-memory
view; it is not a backup and remains subject to workspace expiry. Export important work before
switching, reloading or restarting. Invalid, unsupported or oversized files leave current work
unchanged. The current format is version 1 and accepts at most 2 MiB of UTF-8 JSON.

## Media Is Separate

The file contains media identifiers and permitted timing and integrity facts, not media bytes,
host paths, URLs, credentials, execution permissions or an undo/redo history. Opening a file
does not read or restore media automatically. Missing media leaves the document editable;
operations that need a current source remain unavailable.

If a compatible video has already been explicitly retained (switch on **Keep verified media** in
Settings, then use **Retain output** in Production), choose **Refresh retained videos**, select it
for the missing media row, then **Relink media**. Relinking checks the current
bytes and complete supported timing profile before creating a fresh source binding. It does not
generate video or start a preview. A changed or incompatible copy is refused. Retained media is
optional; Save and Open remain usable when recovery storage is disabled.

In a project you opened, relink missing media before you add a Production output or a generated
transition. After that, **Relink media** is refused until you save the project and open it again.

A transition generated between two clips is a video like any other: the file keeps its clip and
its place on the timeline, not the video. It has no row in Production, so there is no **Retain
output** step. With **Keep verified media** on, which needs the media tools on Windows x64 or Linux
(x86-64 or ARM64), its video is kept as soon as it is made, and the editor says whether that
worked; after a restart, relink it as above. With the setting off, or
when keeping failed, the video does not come back after a restart and that clip has no media.

Preview and the final render come back only when every video of the project has been linked
again. A video of your own that you loaded through a Context cannot be kept, so a project that
uses one, such as a transition between two of your own videos, cannot be previewed or rendered
after it is opened again. A still image cannot be linked again either, so the same holds for a
project that uses one.

Cancelling a relink request cannot prove that the server did not already commit it. An
outcome-unknown message requires reopening the saved file as a new project before continuing.

## Privacy And Limits

Exported files include your draft prompts and editable text. Treat them as private documents
when sharing. Media must be preserved separately. Files are not instructions, plugins or a way
to authorize access to a source merely by naming it. The existing editor's track, clip, timing,
font and audio-profile limits still apply; opening a file does not enable unsupported audio
editing. There is no cloud synchronization or automatic project-file backup in this workflow.

## Optional Server Recovery

Recovery settings require a trusted single-user host reachable only through loopback, with CORS
disabled and no public-origin override. On Windows, use fixed local NTFS storage. On Linux, the
private ComfyUI user folder must be on a writable local ext4, XFS, Btrfs or F2FS filesystem that
passes the ownership, permissions and storage checks. If the host refuses storage, manual
Save/Open remains available.

On a qualified Linux host, use **Keep recovery metadata** in Settings and **Save draft recovery**
under **Project file** in Production. Saving and restoring editable Production drafts works from
that page. **Keep verified media** can enable the retained-media catalog, and adding verified
generated clips to it requires the media tools on Windows x64 or Linux (x86-64 or ARM64).

Opening a project or reloading the page writes no recovery record until you edit something.

**Save draft recovery** is off by default. Enabling it stores draft prompts, titles, accepted
editable content and a bounded data-only undo/redo history on this trusted, single-user local
server. It does not enable the separate metadata or video-retention settings. Browser content
is not backed up in localStorage or IndexedDB. Only drafts admitted by the server are covered.

**Include retained video links** is a separate choice. It protects only already retained videos
that have been freshly verified and bound to this project. It neither copies unretained video
nor enables media retention. Missing media remains editable data and requires explicit relinking.

**Save recovery now** waits for a server acknowledgement. **Recovery saved** covers that exact
document revision, not later edits, a prepared download or an export. A failed write of an already
tracked server draft leaves that draft protected from workspace expiry; retry or explicitly
discard before replacing it. A transport or qualification failure does not prove that browser-only
edits reached the server. Visible
workspace renewal continues independently, and a hidden or disconnected browser is not the
authority for backend saves. Draft changes still waiting to reach the server may be lost.

After reconnecting or restarting, choose a recovery and **Restore as a new project**. This is
explicit: reconnect never loads sensitive draft content or starts generation, rendering or uploads.
Restored undo/redo uses fresh data ownership, not previous execution permissions or cursors.
Recoveries are limited to 16 per owner, 64 globally, and 10 MiB per snapshot, including up to
64 undo and 64 redo entries within an 8 MiB history budget. Closed, inactive recoveries expire
after seven days while recovery is enabled; active or unsaved projects are not removed by that
time limit. **Clear recovery** affects only the chosen inactive recovery, not exported files or
other projects. Disabling recovery keeps existing saved data until explicit clear or later expiry.

A process crash can lose edits without a durable acknowledgement. Coalescing targets a maximum
two-second scheduling delay under normal operation, in addition to actual storage time; this is
not a hard real-time, zero-loss or power-loss guarantee. Manual project files remain a separate
backup workflow.
