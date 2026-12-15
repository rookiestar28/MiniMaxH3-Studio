// R-C: bring the host splitter's own size for the sidebar panel up to the product's 704 px floor.
//
// GUARD (invariant). Whenever the product holds the panel at its floor (the inline `min-width` written by
// `sidebarWidth.ts`), Reka's own size for that panel must not be below the floor. Reka keeps the size as an
// inline `flex-grow` percentage and never reads the DOM width; the floor only clamps what is drawn. With
// Reka's size under the floor the first part of a widening drag moves Reka's size and nothing on the screen
// (a dead zone of about 331 px at a 1,864 px group), so a +300 px drag does not widen the panel. One short
// synthetic mouse sequence on the host's own handle moves Reka's size to just under the floor and no more.
//
// GUARD (changes that look right and break it).
//  - Write the host's stored sidebar width instead: the host does not resync an open panel from it, it is
//    shared by every tab while the sidebar width is unified, and its key names are the host's and have changed.
//  - Write an inline `flex-grow`: Reka overwrites it at the first move and the dead zone returns.
//  - Send `pointer*` events: Reka reads coordinates only from events whose type starts with `mouse` or
//    `touch`; any other type reads as infinite coordinates and the drag goes nowhere.
//  - Drop the floor, or move it into the content: the floor on the panel is the design.
//  - Aim at the floor, or let the landing end above it: see `AIM_PX`. A landing above the floor lifts the DOM
//    width, and the host's own resize-end then stores that width, a write the product must never cause.
//  - Read the handle's state attribute right after the `mousedown`: it is a render that changes on the next
//    flush, so the read is stale. The return value of `dispatchEvent` is the synchronous check.
//  - Remove a gate because the events are "only synthetic": the host's DOM widget code blurs the focused
//    element of a node on any `mousedown` outside it, and its undo tracker captures state on any `mouseup`.
//
// This module reads and dispatches only. It writes no style, no attribute and no storage, and adds exactly
// two registrations: one capture-phase `window` function for the three gate events, and one observer of the
// panel's `data-panel-size`. Both are removed by `dispose`.

/** Aim this far under the floor, never at it. Reka's inline size is `size.toPrecision(3)`: a 0.1 % step, about
 * 1.9 px at a 1,864 px group, so a read is within 0.93 px of the true size. Aimed at the floor, a landing could end
 * above it (see the module guard). Two px under keeps the true landing between the floor minus 3.93 px and the
 * floor minus 1.07 px for a group up to 4,000 px. */
const AIM_PX = 2;
/** A read within this many px of the floor counts as at the floor: a landing read as low as the floor minus
 * 4.86 px (a 1,864 px group) then starts no second sequence. Up to a 2,069 px group it never does. */
const AT_FLOOR_PX = 5;
/** Beyond this group width the 0.1 % step is more than 4 px and the fixed aim could overshoot: do nothing. */
const MAX_GROUP_PX = 4000;
/** Per key: one completed sequence, and three presses Reka refused. They keep a stuck registry or a persistent
 * refusal from looping. A gated attempt spends neither.
 * The counts persist per key, not only for the key shown now, until a trusted `mouseup` (the user's own gesture)
 * or the bound below clears them: if something outside this module restored the size after each sequence,
 * counters that started again at every change of key would let two alternating values loop without end, and
 * each sequence ends in a `mouseup` that the host's undo tracker listens to.
 *
 * GUARD (the key). A key is the pair (the observed `data-panel-size` text, the splitter group's width rounded to a
 * whole px). The host's `usePanelSizing` resizes Reka back to the size it started at one tick after the container's
 * width changes, so that restore must reach a key that is not spent, and the panel then meets the floor again; a
 * restore that repeats the same key, the width unchanged, stays bounded. Failure it prevents: keyed by the value
 * alone, the first sequence spent "20.0", the restore to "20.0" after the width changed was refused for good, and
 * the panel stayed in the dead zone (window 5 on 1.61.7: the group read 1,866.5 px, then 1,864.0 px).
 * Changes that look right and break it: key on the value alone again (that failure); raise the counts instead of
 * keying on the width (a ping-pong then repeats more often); key on the unrounded width (an animating width would
 * make a key per frame); create the entry when a value is read instead of when a press is sent (a window-edge
 * drag passes many widths, and the clear below would drop the entry of the key that bounds a ping-pong). */
const MAX_COMPLETED_PER_KEY = 1;
const MAX_REFUSED_PER_KEY = 3;
/** The record of spent keys is cleared when it would pass this many entries. */
const MAX_SPENT_KEYS = 32;

/**
 * GUARD (the settle gate). No sequence is sent until the splitter group's exact width has repeated for this many reads
 * in a row, one read per animation frame, so the gate opens at the seventh read at one width (six frame-to-frame
 * comparisons, about 100 ms at 60 frames per second).
 *
 * The invariant. "One read per frame" holds only because every `attempt()` runs inside the controller's `apply()`, and
 * `apply()` runs only through its coalesced `scheduleApply` (a `requestAnimationFrame` by default, one handle at a time).
 * The gate's own retry is `requestApply()`, that same scheduler, so any number of triggers in one frame (a `resize`, a
 * `data-panel-size` mutation, this retry) give one read.
 *
 * The chain. The retries form a chain, bounded by MAX_SETTLE_REQUESTS so that a width that never stops moving cannot ask
 * for frames for ever. `chainPending` marks the apply that the gate itself asked for, and `run()` gives a full count to any
 * other apply (a resize, a `data-panel-size` change, the controller's own), so a later resize or a later panel-size change
 * must start a new chain. Reset the count at every apply instead, and a chain that the gate drives itself never ends. Drop
 * the reset, and after 120 requests nothing asks for the frames that follow the last width change, so no sequence goes out
 * and the dead zone returns.
 *
 * The failure it prevents (window 6 on 1.61.7, `landed.dead_zone_remains`). Opening a sidebar tab makes the host's side
 * toolbar animate its `max-width` from 48 px to 56 px over 300 ms, and the splitter group, its flex sibling, narrows by
 * the same 8 px (1,872 px to 1,864 px at a 1,920 px viewport). The host's `usePanelSizing` restores Reka's size at every
 * change of that width, and the end of the easing is a run of sub-pixel steps that round to one whole px. A sequence
 * sent during the animation spends the key (size text and rounded width) that the host's last restore then needs, and
 * Reka stays in the dead zone. While the width moves, nothing is sent and nothing is spent.
 *
 * Changes that look right and break it: count `MutationObserver` callbacks instead of frames (a burst of mutations in
 * one frame would look like a settled width); use a timer in place of the scheduler (it is not tied to the frame the
 * width is read in, and this module has no timer); make the key coarser instead of
 * gating (the tail's frames and the final width share one bucket, however wide, so the first tail frame spends it);
 * key on the unrounded width (a key per frame is about 18 synthetic sequences in 300 ms, each ending in a `mouseup`
 * that the host's undo tracker listens to); put the gate before the in-band return (it would then keep asking for
 * frames while Reka already stands in the band); put it after the key lookup (a gated read would then create entries).
 */
const SETTLE_READS = 6;
/** Follow-up applies the gate may ask for in one chain; an apply that nobody in the chain asked for starts a new chain. */
const MAX_SETTLE_REQUESTS = 120;

type SpentCaps = { completed: number; refused: number };

const rekaHandleSelector = "[data-panel-resize-handle-id]";
const gateEventTypes = ["mousedown", "mouseup", "mousemove"] as const;
// Input types that take no text: a focused one holds nothing back (gate G2).
const nonTextInputTypes = new Set([
  "button",
  "checkbox",
  "radio",
  "range",
  "color",
  "file",
  "image",
  "reset",
  "submit",
]);

export type SplitterRebase = Readonly<{
  /** Run once per `apply()`, after the floor is written. `floorPx` is the minimum written to the panel. */
  run: (hostOwner: HTMLElement | undefined, floorPx: number) => void;
  dispose: () => void;
}>;

type RekaHandle = Readonly<{ element: HTMLElement; side: "left" | "right" }>;

/**
 * The Reka resize handle beside the panel. The same rule as the host spec's `findSplitterGutter`, written
 * again here because `src` cannot import test code; a PrimeVue gutter is not a Reka handle.
 */
function findRekaHandle(panel: HTMLElement): RekaHandle | undefined {
  const next = panel.nextElementSibling;
  if (next instanceof HTMLElement && next.matches(rekaHandleSelector))
    return { element: next, side: "right" };
  const previous = panel.previousElementSibling;
  if (previous instanceof HTMLElement && previous.matches(rekaHandleSelector))
    return { element: previous, side: "left" };
  return undefined;
}

function widthOf(element: HTMLElement): number {
  const rectWidth = element.getBoundingClientRect().width;
  return rectWidth > 0 ? rectWidth : element.clientWidth;
}

export function createSplitterRebase(
  mount: HTMLElement,
  requestApply: () => void,
): SplitterRebase {
  let active = true;
  // Gate G1: `buttons` of the last event whose `isTrusted` is true. A script's own events are never trusted,
  // this module's included, so the product cannot trip its own gate. A stale non-zero value only delays R-C.
  let trustedButtons = 0;
  let observer: MutationObserver | undefined;
  let watched: HTMLElement | undefined;
  // What each key (value and group width) has spent (see the caps above).
  const spent = new Map<string, SpentCaps>();
  // The settle gate (see SETTLE_READS): the group's exact width at the previous read, how many reads in a row repeated
  // it (capped at SETTLE_READS), the follow-up applies asked for in this chain, and whether the apply now pending was
  // asked for by the gate itself (an apply that was not starts a new chain: see "The chain" at SETTLE_READS).
  let lastGroupWidth: number | undefined;
  let stableReads = 0;
  let settleRequests = 0;
  let chainPending = false;

  const track = (event: Event): void => {
    const mouse = event as MouseEvent;
    if (mouse.isTrusted !== true) return;
    trustedButtons = Number(mouse.buttons) || 0;
    // A trusted release is the user's own gesture and ends a cycle. Without this clear, a later user drag that
    // lands again on a value seen before would get no rebase. This module's own releases are never trusted.
    if (mouse.type === "mouseup") spent.clear();
  };
  for (const type of gateEventTypes) window.addEventListener(type, track, true);

  const watch = (panel: HTMLElement): void => {
    if (watched === panel) return;
    observer?.disconnect();
    observer = undefined;
    watched = panel;
    if (typeof MutationObserver !== "function") return;
    // The host resyncs Reka's size (a window resize restores the stored percentage): apply again then.
    observer = new MutationObserver(() => {
      if (active) requestApply();
    });
    observer.observe(panel, {
      attributes: true,
      attributeFilter: ["data-panel-size"],
    });
  };

  // Gate G2: an editable element outside the H3 mount has focus. A synthetic `mousedown` outside a node's
  // text widget would make the host blur it, and the host's undo tracker would checkpoint a pending edit.
  const editableElsewhere = (doc: Document): boolean => {
    const focused = doc.activeElement;
    if (!(focused instanceof HTMLElement) || mount.contains(focused))
      return false;
    if (focused.isContentEditable) return true;
    if (
      focused instanceof HTMLTextAreaElement ||
      focused instanceof HTMLSelectElement
    )
      return true;
    return (
      focused instanceof HTMLInputElement &&
      !nonTextInputTypes.has(focused.type)
    );
  };

  const attempt = (hostOwner: HTMLElement, floorPx: number): void => {
    const sizeText = hostOwner.getAttribute("data-panel-size");
    if (sizeText === null) return; // not a Reka panel: today's behaviour
    watch(hostOwner);
    const flexGrow = Number.parseFloat(hostOwner.style.flexGrow);
    if (!Number.isFinite(flexGrow) || flexGrow <= 0) return;
    const found = findRekaHandle(hostOwner);
    if (found === undefined) return;
    const handle = found.element;
    if (handle.getAttribute("data-resize-handle-state") === "drag") return;
    if (widthOf(hostOwner) < floorPx - 1) return;
    const group = hostOwner.parentElement;
    if (group === null) return;
    const groupWidth = group.getBoundingClientRect().width;
    if (!(groupWidth > 0) || groupWidth > MAX_GROUP_PX) return;
    let handlesWidth = 0;
    for (const child of group.children) {
      if (child.matches(rekaHandleSelector))
        handlesWidth += child.getBoundingClientRect().width;
    }
    if (!(groupWidth > handlesWidth)) return;
    // Settle gate, tracking (see SETTLE_READS). It runs at every read of the width, before the in-band return, so a
    // width change seen while Reka stands in the band is not lost. The exact float is compared: layout rounds to
    // 1/64 px, so frames at a standstill read equal.
    if (groupWidth === lastGroupWidth) {
      if (stableReads < SETTLE_READS) stableReads += 1;
    } else {
      lastGroupWidth = groupWidth;
      stableReads = 0;
    }
    // Reka's size in px: its percentage of the group's width minus the handles, as a flex item of basis 0.
    const rekaPx = (flexGrow / 100) * (groupWidth - handlesWidth);
    if (rekaPx >= floorPx - AT_FLOOR_PX) return;
    // Settle gate, the gate itself: after the in-band return, so it applies only where this read would go on to send
    // (a read with Reka in the band returns above and asks for nothing, which ends the retry chain), and before the
    // key is looked up, so a gated read creates no key and spends no cap. The retry is the controller's own coalesced
    // scheduler: no timer, no listener.
    if (stableReads < SETTLE_READS) {
      if (settleRequests < MAX_SETTLE_REQUESTS) {
        settleRequests += 1;
        chainPending = true;
        requestApply();
      }
      return;
    }
    settleRequests = 0;
    // The key is looked up and never created here: a read that sends nothing spends nothing (see the key's guard).
    const key = `${sizeText}@${Math.round(groupWidth)}`;
    const spentSoFar = spent.get(key);
    if (
      spentSoFar !== undefined &&
      (spentSoFar.completed >= MAX_COMPLETED_PER_KEY ||
        spentSoFar.refused >= MAX_REFUSED_PER_KEY)
    )
      return;
    // The gates come last and spend no cap: a gated attempt is retried by the next `apply()` or the next
    // `data-panel-size` change, with no timer and no extra listener.
    if (trustedButtons !== 0) return;
    if (editableElsewhere(hostOwner.ownerDocument)) return;

    // Reka turns a drag of `d` px into `d / groupWidth * 100` points, while the panel's px are its percentage of
    // the group minus the handles: the distance is the missing px times groupWidth over (groupWidth - handles).
    const missing = floorPx - AIM_PX - rekaPx;
    const distance = Math.floor(
      (missing * groupWidth) / (groupWidth - handlesWidth),
    );
    if (!(distance >= 1)) return;
    // The press point is read now, in the same synchronous turn as the `mousedown`: D2 saw the handle's centre
    // move by several px between two reads a few hundred milliseconds apart.
    const box = handle.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const doc = handle.ownerDocument;
    // GUARD: the sequence is the one the host check D3 sent, member for member: press on the handle, move on
    // `document.body`, release on `window`; `bubbles`, `cancelable` and `composed` true, `view: window`,
    // `button` 0, `buttons` 1, 1, 0, one `clientY`. D3 is the only evidence that Reka honours these events; a
    // different member (a pointer type, a missing `view`, a non-cancelable press) is evidence for another sequence.
    const fire = (
      target: EventTarget,
      type: string,
      clientX: number,
      buttons: number,
    ): boolean =>
      target.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          button: 0,
          buttons,
          clientX,
          clientY: y,
        }),
      );
    const sign = found.side === "left" ? -1 : 1;
    let finalX = x;
    let pressed: boolean | undefined;
    try {
      // `dispatchEvent` returns false when a listener cancelled the event: Reka's registry cancels exactly
      // an accepted press (the pointer is on a handle). Do not read the handle's state attribute instead.
      pressed = !fire(handle, "mousedown", x, 1);
      if (pressed) {
        finalX = x + sign * distance;
        fire(doc.body, "mousemove", finalX, 1);
      }
    } finally {
      // Always release: a press that hit no handle still leaves Reka's registry in its pressed state until a
      // `mouseup`, and a registry stuck there stops following the user's real mouse.
      try {
        fire(window, "mouseup", finalX, 0);
      } catch {
        // The release is best effort; the caps below bound what a failure can repeat.
      }
      // The entry is created here, where a press was sent, and nowhere else.
      let caps = spent.get(key);
      if (caps === undefined) {
        if (spent.size >= MAX_SPENT_KEYS) spent.clear();
        caps = { completed: 0, refused: 0 };
        spent.set(key, caps);
      }
      if (pressed === true) caps.completed += 1;
      else caps.refused += 1;
    }
  };

  return {
    run: (hostOwner, floorPx) => {
      if (!active) return;
      // `run` is called once per `apply()`, so this sees every apply: one the gate did not ask for (a resize, a
      // `data-panel-size` change, the controller's own) starts a new chain with a full count of follow-ups.
      if (!chainPending) settleRequests = 0;
      chainPending = false;
      if (hostOwner === undefined) return;
      try {
        attempt(hostOwner, floorPx);
      } catch {
        // Fail-safe: an exception leaves the layout as it is without R-C, which is today's behaviour.
      }
    },
    dispose: () => {
      if (!active) return;
      active = false;
      for (const type of gateEventTypes)
        window.removeEventListener(type, track, true);
      observer?.disconnect();
      observer = undefined;
      watched = undefined;
    },
  };
}
