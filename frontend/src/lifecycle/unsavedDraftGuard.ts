/**
 * The browser's leave prompt for drafts that only this page holds.
 *
 * The project file's `dirty` flag cannot drive this: it is true on a pristine page, a download
 * never clears it and a restore resets it. This guard keeps its own baseline instead.
 */
export function createUnsavedDraftGuard(ports: {
  content(): string;
  /** An edit the project file does not carry, so no save can clear it. */
  unsavedElsewhere(): boolean;
}) {
  let baseline = ports.content();
  let listening = false,
    disposed = false;
  const unsaved = () =>
    ports.content() !== baseline || ports.unsavedElsewhere();
  const ask = (event: BeforeUnloadEvent) => {
    // A change that reached no render yet is still judged at the moment of leaving.
    if (!unsaved()) return;
    event.preventDefault();
    event.returnValue = true;
  };
  function update() {
    // IMPORTANT: listen only while something would be lost. A permanent beforeunload listener
    // keeps the page out of the back/forward cache in some browsers.
    const wanted = !disposed && unsaved();
    if (wanted === listening) return;
    listening = wanted;
    if (wanted) globalThis.window?.addEventListener("beforeunload", ask);
    else globalThis.window?.removeEventListener("beforeunload", ask);
  }
  return {
    update,
    /** Pass the content that was written, so an edit made while saving still counts. */
    saved(content: string = ports.content()) {
      baseline = content;
      update();
    },
    dispose() {
      disposed = true;
      update();
    },
  };
}
