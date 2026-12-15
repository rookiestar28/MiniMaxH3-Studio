// A4.5 rows (1) to (15) of amendment A4 (R-C): when the product holds the host's side panel at the
// 704 px floor, Reka's own size for that panel must not sit below it, or the first part of a widening
// drag is lost (the dead zone of REPORT-I126, observed by D2 and repaired by the sequence D3 proved).
//
// Reka's own size is invisible to the DOM-write rows of sidebarWidth.test.ts, which is why the defect
// passed every row that ran. These rows pin the product's side of the contract with stubbed geometry
// and a recording model of Reka's mouse registry; the host row stays the proof of Reka's side.
//
// A5 (REPLY-1108, REPLY-1109) adds rows (16) to (20) and rewrites the second row (6) from "per value" to "per key".
// Window 5 showed the gap of the rows above: the model had no host restore on a container resize, and no row asked
// where Reka's size ends, so row (6) pinned "one sequence per value" while the page's host restored the start value
// once and left the panel in the dead zone. The model now has `restoreOnContainerResize` (the host's `usePanelSizing`
// watcher resizes Reka back to the size it started at when the group's width changes) and `restoreOnRelease`
// (something outside R-C restores the start size after each drag ends).
//
// Every row goes through the existing `createSidebarWidthController` entry point, so on a tree without
// R-C the failures here are assertion failures and never import errors. A row that asserts "nothing is
// dispatched" always pairs it with a positive control in the same row, because on a tree without R-C
// a bare "nothing" would pass for the wrong reason.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSidebarWidthController } from "../src/host/sidebarWidth";
import { findSplitterGutter } from "./e2e/journeys/host/splitterGutter";

const FLOOR = 704;

type Side = "right" | "left";
type HandleKind = "reka" | "primevue" | "none";

type HostOptions = {
  side?: Side;
  handle?: HandleKind;
  /** The panel carries Reka's `data-panel-size` and an inline `flex-grow`. */
  rekaPanel?: boolean;
  /** Reka's true size for the panel, in percent. */
  pct?: number;
  /** The splitter group's width, handles included. */
  group?: number;
  handleWidth?: number;
  /** The product already holds the panel at the floor (its inline min-width is in place). */
  heldAtFloor?: boolean;
  /** Reka's registry cancels a `mousedown` that lands on the handle. */
  accept?: boolean;
  /** Reka's registry applies a `mousemove` during a drag. */
  moves?: boolean;
  handleState?: string;
  /**
   * The host's `usePanelSizing` watcher: a change of the group's width (`setGroup`) resizes Reka back to the size the
   * host started at, one microtask later, before the controller's scheduled apply.
   */
  restoreOnContainerResize?: boolean;
  /** Something outside R-C restores the start size after each drag ends (F1 of REPLY-1104: the ping-pong). */
  restoreOnRelease?: boolean;
};

type Seen = {
  type: string;
  target: "handle" | "body" | "window" | "other";
  x: number;
  y: number;
  button: number;
  buttons: number;
  bubbles: boolean;
  cancelable: boolean;
  composed: boolean;
  /** The event's `view` is the page's window (D3's probe set `view: window`). */
  viewIsWindow: boolean;
  trusted: boolean;
};

type Host = ReturnType<typeof buildHost>;

// The registries name only what they use, so `Host` (derived from `buildHost`) is not circular.
// Captured once, before any spy: a second `record` must never take an already spied method for the real one.
const realDispatch = EventTarget.prototype.dispatchEvent;
// In this environment `window` is the Node global and its `dispatchEvent` is bound to the jsdom window: a spy on the
// prototype above never sees a window-targeted event, so the recorder spies on `window.dispatchEvent` as well.
const realWindowDispatch = window.dispatchEvent.bind(window);

// Under this runner jsdom refuses every `view` member of a mouse event, even `document.defaultView`
// ("member view is not of type Window"), while a browser accepts `view: window`, as D3's probe set it. The
// product sends D3's init exactly, so the rows install a `MouseEvent` that hands the rest of the init to jsdom
// and keeps the `view` it was given for the recorder. Without it the product's fail-safe `catch` would hide
// the refusal and every row would see no event at all.
const RealMouseEvent = MouseEvent;
class ViewKeepingMouseEvent extends RealMouseEvent {
  readonly viewGiven: unknown;
  constructor(type: string, init: MouseEventInit = {}) {
    const { view, ...rest } = init;
    super(type, rest);
    this.viewGiven = view;
  }
}

const recorders: Array<{
  host: { handle: HTMLElement };
  seen: Seen[];
  active: boolean;
}> = [];
const hosts: Array<{ destroy: () => void }> = [];
const disposers: Array<() => void> = [];
let restoreInnerWidth: (() => void) | undefined;
// Row (11): when set, the recorder's own spy throws for a `mousemove` dispatched on the body. A second spy on
// `document.body.dispatchEvent` would resolve to this spy and replace it.
let failMoveOnBody = false;

/**
 * A Reka-shaped splitter group: [panel][handle][canvas] for a right-hand handle, [canvas][handle][panel]
 * for a left-hand one. Geometry is derived from Reka's true size and the panel's inline min-width, as a
 * flex item of basis 0 beside fixed-size handles lays out; Reka's `flex-grow` is rendered with three
 * significant digits (`size.toPrecision(3)`) and `data-panel-size` with one decimal, both at the next
 * flush, as Vue does.
 */
function buildHost(options: HostOptions = {}) {
  const side = options.side ?? "right";
  const handleKind = options.handle ?? "reka";
  const rekaPanel = options.rekaPanel ?? true;
  const handleWidth = handleKind === "none" ? 0 : (options.handleWidth ?? 1);
  // The size the host started at: what `usePanelSizing` resizes Reka back to.
  const startPct = options.pct ?? 20;
  const state = {
    pct: startPct,
    // The splitter group's width, handles included. A container resize changes it (`setGroup`).
    group: options.group ?? 1864,
    accept: options.accept ?? true,
    moves: options.moves ?? true,
    handleOffset: 0,
    handleStateAtMove: undefined as string | undefined,
  };
  const rekaHandlesWidth = handleKind === "reka" ? handleWidth : 0;

  const root = document.createElement("div");
  const panel = document.createElement("div");
  panel.className = "side-bar-panel";
  const content = document.createElement("div");
  content.className = "sidebar-content-container";
  const mount = document.createElement("div");
  content.append(mount);
  panel.append(content);
  const handle = document.createElement("div");
  if (handleKind === "reka") {
    handle.setAttribute("data-panel-resize-handle-id", "reka:r1");
    handle.setAttribute("data-panel-resize-handle-enabled", "true");
    handle.setAttribute("data-resize-handle", "");
    handle.setAttribute(
      "data-resize-handle-state",
      options.handleState ?? "inactive",
    );
  } else if (handleKind === "primevue") {
    handle.className = "p-splitter-gutter";
  }
  const canvas = document.createElement("div");
  canvas.className = "graph-canvas-panel";
  const children =
    handleKind === "none"
      ? side === "right"
        ? [panel, canvas]
        : [canvas, panel]
      : side === "right"
        ? [panel, handle, canvas]
        : [canvas, handle, panel];
  root.append(...children);
  document.body.append(root);

  const rekaPx = (): number =>
    (state.pct / 100) * (state.group - rekaHandlesWidth);
  const layout = () => {
    const group = state.group;
    const minWidth = Number.parseFloat(panel.style.minWidth) || 0;
    const inlineWidth = Number.parseFloat(panel.style.width) || 0;
    const panelWidth = Math.max(rekaPx(), minWidth, inlineWidth);
    if (side === "right") {
      const handleLeft = panelWidth;
      return {
        panel: { left: 0, right: panelWidth },
        handle: { left: handleLeft, right: handleLeft + handleWidth },
        canvas: { left: handleLeft + handleWidth, right: group },
      };
    }
    const handleRight = group - panelWidth;
    return {
      panel: { left: handleRight, right: group },
      handle: { left: handleRight - handleWidth, right: handleRight },
      canvas: { left: 0, right: handleRight - handleWidth },
    };
  };
  const stub = (
    element: HTMLElement,
    read: () => { left: number; right: number },
  ): void => {
    Object.defineProperty(element, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const { left, right } = read();
        return {
          bottom: 700,
          height: 600,
          left,
          right,
          toJSON: () => undefined,
          top: 100,
          width: right - left,
          x: left,
          y: 100,
        };
      },
    });
  };
  stub(root, () => ({ left: 0, right: state.group }));
  stub(panel, () => layout().panel);
  stub(content, () => layout().panel);
  stub(mount, () => layout().panel);
  stub(canvas, () => layout().canvas);
  stub(handle, () => {
    const box = layout().handle;
    return {
      left: box.left + state.handleOffset,
      right: box.right + state.handleOffset,
    };
  });
  if (options.heldAtFloor ?? true) panel.style.minWidth = `${FLOOR}px`;

  const renderSize = (): void => {
    panel.setAttribute("data-panel-size", state.pct.toFixed(1));
    panel.style.flexGrow = state.pct.toPrecision(3);
  };
  if (rekaPanel) renderSize();
  const resync = (pct: number): void => {
    state.pct = pct;
    renderSize();
  };

  // Reka's registry. For a `mousedown` that lands on a handle it cancels the event, starts the drag and
  // attaches `mousemove` on `body` and `mouseup` on `window`; the state attribute is a Vue render that
  // changes at the next flush, so a synchronous read after the press sees the old value.
  let drag:
    { startX: number; startPct: number; startWidth: number } | undefined;
  const setHandleState = (next: string): void => {
    queueMicrotask(() => handle.setAttribute("data-resize-handle-state", next));
  };
  const onMove = (event: Event): void => {
    const mouse = event as MouseEvent;
    state.handleStateAtMove =
      handle.getAttribute("data-resize-handle-state") ?? undefined;
    if (drag === undefined || !state.moves) return;
    const delta = ((mouse.clientX - drag.startX) / state.group) * 100;
    state.pct = Math.min(
      95,
      Math.max(5, drag.startPct + (side === "right" ? delta : -delta)),
    );
    queueMicrotask(renderSize);
  };
  const onUp = (): void => {
    document.body.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    if (drag === undefined) return;
    const widthNow = layout().panel.right - layout().panel.left;
    // The host's own `onResizeEnd` stores the panel's DOM width when it changed during the gesture.
    if (Math.abs(widthNow - drag.startWidth) > 0.5)
      window.localStorage.setItem(
        "Comfy.Sidebar.LeftWidth",
        String(Math.round(widthNow)),
      );
    drag = undefined;
    setHandleState("hover");
    if (options.restoreOnRelease) queueMicrotask(() => resync(startPct));
  };
  const onDown = (event: Event): void => {
    if (handleKind !== "reka" || !state.accept) return;
    const mouse = event as MouseEvent;
    const box = handle.getBoundingClientRect();
    const margin = 5;
    const hit =
      mouse.clientX >= box.left - margin &&
      mouse.clientX <= box.right + margin &&
      mouse.clientY >= box.top - margin &&
      mouse.clientY <= box.bottom + margin;
    if (!hit) return;
    mouse.preventDefault();
    drag = {
      startX: mouse.clientX,
      startPct: state.pct,
      startWidth: layout().panel.right - layout().panel.left,
    };
    setHandleState("drag");
    document.body.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };
  document.body.addEventListener("mousedown", onDown);

  const api = {
    root,
    panel,
    handle,
    canvas,
    mount,
    side,
    get group(): number {
      return state.group;
    },
    handleWidth,
    state,
    /** Reka's true size in px. */
    rekaPx,
    /** The panel's width in the layout. */
    domWidth: (): number => layout().panel.right - layout().panel.left,
    handleBox: () => handle.getBoundingClientRect(),
    centre: (): number => {
      const box = handle.getBoundingClientRect();
      return box.left + box.width / 2;
    },
    /** The host resyncs Reka's size (a window resize restores the stored percentage). */
    resync,
    /**
     * A container resize: the group's width changes and the window sends `resize`. With `restoreOnContainerResize` the
     * host's watcher (`usePanelSizing`: a `watch` over the container width, `flush: "post"`, after `nextTick`) then
     * resizes Reka back to the size the host started at. The restore is a microtask queued before the controller's
     * scheduled apply runs, as the watcher's tick comes before the next frame.
     */
    setGroup: (px: number): void => {
      state.group = px;
      if (options.restoreOnContainerResize)
        queueMicrotask(() => resync(startPct));
      window.dispatchEvent(new Event("resize"));
    },
    moveHandle: (px: number): void => {
      state.handleOffset += px;
    },
    destroy: (): void => {
      document.body.removeEventListener("mousedown", onDown);
      document.body.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      root.remove();
    },
  };
  hosts.push(api);
  return api;
}

/**
 * A recorder of every event the page dispatches, in order. Only the newest recorder collects: a row that
 * builds a second host reads the first host's list before it, and the first list stays as it was.
 */
function record(host: Host): Seen[] {
  for (const earlier of recorders) earlier.active = false;
  const entry = { host, seen: [] as Seen[], active: true };
  recorders.push(entry);
  const note = (target: EventTarget, event: Event): void => {
    const mouse = event instanceof RealMouseEvent ? event : undefined;
    for (const current of recorders) {
      if (!current.active) continue;
      current.seen.push({
        type: event.type,
        target:
          target === current.host.handle
            ? "handle"
            : target === document.body
              ? "body"
              : target === window || target === document.defaultView
                ? "window"
                : "other",
        x: mouse?.clientX ?? Number.NaN,
        y: mouse?.clientY ?? Number.NaN,
        button: mouse?.button ?? -1,
        buttons: mouse?.buttons ?? -1,
        bubbles: event.bubbles,
        cancelable: event.cancelable,
        composed: event.composed,
        viewIsWindow:
          mouse instanceof ViewKeepingMouseEvent && mouse.viewGiven === window,
        trusted: event.isTrusted,
      });
    }
  };
  if (recorders.length === 1) {
    vi.spyOn(EventTarget.prototype, "dispatchEvent").mockImplementation(
      function (this: EventTarget, event: Event): boolean {
        note(this, event);
        if (
          failMoveOnBody &&
          event.type === "mousemove" &&
          this === document.body
        )
          throw new Error("the move failed");
        return realDispatch.call(this, event);
      },
    );
    vi.spyOn(window, "dispatchEvent").mockImplementation(
      (event: Event): boolean => {
        note(window, event);
        return realWindowDispatch(event);
      },
    );
  }
  return entry.seen;
}

/** The events of the sequence, without the test's own `resize` triggers. */
function mice(seen: readonly Seen[]): Seen[] {
  return seen.filter((event) => event.type !== "resize");
}

function types(seen: readonly Seen[]): string[] {
  return mice(seen).map((event) => event.type);
}

/** How many sequences were sent: each starts with one `mousedown`. */
function sequencesIn(seen: readonly Seen[]): number {
  return seen.filter((event) => event.type === "mousedown").length;
}

function harness() {
  const queue: Array<() => void> = [];
  return {
    schedule: (callback: () => void): number => {
      queue.push(callback);
      return queue.length;
    },
    cancel: (): void => undefined,
    run: (): number => {
      let ran = 0;
      while (queue.length > 0) {
        queue.shift()?.();
        ran += 1;
      }
      return ran;
    },
    /**
     * One animation frame: only the callbacks queued before the frame starts run, and what they queue waits for the
     * next frame, as `requestAnimationFrame` does. `run` above drains the queue to rest, so a row that needs time to
     * pass between a width tick and the next read (A6) must step with this.
     */
    runFrame: (): number => {
      const batch = queue.splice(0, queue.length);
      for (const callback of batch) callback();
      return batch.length;
    },
    /** Callbacks queued and not yet run. The controller's scheduler is coalesced, so it holds at most one. */
    pending: (): number => queue.length,
  };
}

type Harness = ReturnType<typeof harness>;

function start(host: Host, h: Harness = harness()) {
  const dispose = createSidebarWidthController(host.mount, {
    schedule: h.schedule,
    cancel: h.cancel,
  });
  disposers.push(dispose);
  return { dispose, h };
}

/** Lets Reka's microtask renders, the attribute observer and the scheduled applies run to rest. */
async function settle(h: Harness, rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    h.run();
  }
}

/**
 * One animation frame, for the rows of A6 (the settle gate counts frames). Reka's renders, the host's restore and the
 * attribute observer run first (microtasks), then only the callbacks queued before this frame, and what they cause
 * settles before the next frame. Returns how many applies ran: each is one read of the group's width.
 */
async function oneFrame(h: Harness): Promise<number> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const reads = h.runFrame();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return reads;
}

/**
 * Starts the controller with a recorder, and reaches the module's capture-phase `window` function through the
 * registrations it makes. jsdom cannot create a trusted event, so rows call that function with plain objects.
 */
function withTracker(host: Host) {
  const added: Array<[string, EventListener, unknown]> = [];
  const addListener = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation(
    (type: string, listener: unknown, options?: unknown) => {
      added.push([type, listener as EventListener, options]);
      addListener(
        type,
        listener as EventListener,
        options as AddEventListenerOptions,
      );
    },
  );
  const seen = record(host);
  const { h } = start(host);
  const gate = added.filter(
    ([type, , options]) =>
      ["mousedown", "mouseup", "mousemove"].includes(type) &&
      (options === true ||
        (options as { capture?: boolean } | undefined)?.capture === true),
  );
  const listener = gate[0]?.[1];
  const feed = (type: string, buttons: number, isTrusted = true): void => {
    listener?.({ type, buttons, isTrusted } as unknown as Event);
  };
  return { seen, h, feed, found: listener !== undefined };
}

/** One more `apply()` through the controller's own resize trigger. */
async function tick(h: Harness): Promise<void> {
  window.dispatchEvent(new Event("resize"));
  await settle(h);
}

function setInnerWidth(width: number): void {
  const previous = window.innerWidth;
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  restoreInnerWidth = () =>
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: previous,
    });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  failMoveOnBody = false;
  recorders.length = 0;
  for (const dispose of disposers.splice(0)) dispose();
  for (const host of hosts.splice(0)) host.destroy();
  document.body.replaceChildren();
  window.localStorage.clear();
  window.sessionStorage.clear();
  restoreInnerWidth?.();
  restoreInnerWidth = undefined;
});

/** The sequence the plan names, for a start size the test states. */
function expectedDistance(pct: number, group: number, handles: number): number {
  const read = Number(pct.toPrecision(3));
  const rekaPx = (read / 100) * (group - handles);
  return Math.floor(((FLOOR - 2 - rekaPx) * group) / (group - handles));
}

describe("R-C: the host splitter's own layout meets the 704 px floor", () => {
  // A viewport wider than every group in the rows, so the floor is the full 704 px.
  beforeEach(() => {
    setInnerWidth(5000);
    vi.stubGlobal("MouseEvent", ViewKeepingMouseEvent);
  });

  it("model control: a hand-driven press, move and release moves the modeled Reka size", async () => {
    // Not a plan row. It proves the recorder and the listener model before any row relies on them, so a
    // red row cannot hide a broken model: the model is the part of this file that stands for Reka.
    const host = buildHost({ pct: 20 });
    const seen = record(host);
    const x = host.centre();
    const accepted = !host.handle.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: 400,
        buttons: 1,
      }),
    );
    expect(accepted).toBe(true);
    // A Vue render: the state attribute still shows the old value right after the press.
    expect(host.handle.getAttribute("data-resize-handle-state")).toBe(
      "inactive",
    );
    document.body.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: x + 100,
        clientY: 400,
        buttons: 1,
      }),
    );
    window.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        clientX: x + 100,
        clientY: 400,
      }),
    );
    await settle(harness());
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    expect(host.state.pct).toBeCloseTo(20 + (100 / 1864) * 100, 6);
    expect(host.panel.getAttribute("data-panel-size")).toBe("25.4");
    expect(host.handle.getAttribute("data-resize-handle-state")).toBe("hover");
    expect(host.domWidth()).toBe(FLOOR);
  });

  it("model control: the listener spies see a capture registration and its removal", () => {
    // Not a plan row. Rows 8 and 13 read the product's window listeners through these spies; this proves
    // the spies themselves, with a listener the test registers, before any row relies on them.
    const added: unknown[][] = [];
    const removed: unknown[][] = [];
    const addListener = window.addEventListener.bind(window);
    const removeListener = window.removeEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      added.push([type, listener, options]);
      addListener(type, listener, options);
    }) as typeof window.addEventListener);
    vi.spyOn(window, "removeEventListener").mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => {
      removed.push([type, listener, options]);
      removeListener(type, listener, options);
    }) as typeof window.removeEventListener);
    let heard = 0;
    const listener = (): void => {
      heard += 1;
    };
    window.addEventListener("mousedown", listener, true);
    window.dispatchEvent(new MouseEvent("mousedown", { buttons: 1 }));
    window.removeEventListener("mousedown", listener, true);
    window.dispatchEvent(new MouseEvent("mousedown", { buttons: 1 }));
    expect(heard).toBe(1);
    expect(added).toEqual([["mousedown", listener, true]]);
    expect(removed).toEqual([["mousedown", listener, true]]);
  });

  it("model control: the recorder sees events on the handle, the body and the window", () => {
    const host = buildHost({ pct: 20 });
    const seen = record(host);
    host.handle.dispatchEvent(new MouseEvent("mouseenter"));
    document.body.dispatchEvent(new MouseEvent("mouseover"));
    window.dispatchEvent(new MouseEvent("mouseout"));
    document.defaultView?.dispatchEvent(new MouseEvent("mouseleave"));
    expect(seen.map((event) => [event.type, event.target])).toEqual([
      ["mouseenter", "handle"],
      ["mouseover", "body"],
      ["mouseout", "window"],
      ["mouseleave", "window"],
    ]);
  });

  it("(1) sends the checked sequence to the aim point 2 px under the floor", async () => {
    const host = buildHost({ pct: 20 });
    const seen = record(host);
    const { h } = start(host);
    await settle(h);
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    const [down, move, up] = mice(seen) as [Seen, Seen, Seen];
    // No pointer event of any kind: Reka reads infinite coordinates for them.
    expect(seen.every((event) => !event.type.startsWith("pointer"))).toBe(true);
    // The init members are D3's probe exactly (planner, REPLY to REPORT-I135): D3 is the only evidence that
    // Reka honours these events, so any other member would make it evidence for a different sequence.
    // D3: bubbles, cancelable and composed true, `view: window`, button 0, `buttons` 1, 1, 0, one `clientY`.
    const handleBox = host.handle.getBoundingClientRect();
    for (const event of [down, move, up]) {
      expect(Number.isFinite(event.x)).toBe(true);
      expect(Number.isFinite(event.y)).toBe(true);
      expect(event.y).toBe(handleBox.top + handleBox.height / 2);
      expect(event.button).toBe(0);
      expect(event.bubbles).toBe(true);
      expect(event.cancelable).toBe(true);
      expect(event.composed).toBe(true);
      expect(event.viewIsWindow).toBe(true);
      expect(event.trusted).toBe(false);
    }
    expect([down.buttons, move.buttons, up.buttons]).toEqual([1, 1, 0]);
    // The press is cancelable (Reka cancels an accepted press), at the handle's centre, on the handle.
    expect(down).toMatchObject({
      target: "handle",
      cancelable: true,
      buttons: 1,
    });
    expect(down.x).toBe(host.centre());
    // 20 % of (1864 - 1) is 372.6 px; the aim is 704 - 2; the distance is in drag pixels of the group.
    const distance = expectedDistance(20, 1864, 1);
    expect(distance).toBe(329);
    expect(move).toMatchObject({ target: "body", buttons: 1 });
    expect(move.x).toBe(down.x + distance);
    expect(up).toMatchObject({ target: "window", buttons: 0 });
    expect(up.x).toBe(move.x);
    // Reka's own size now sits just under the floor and never above it; the DOM did not move.
    expect(host.rekaPx()).toBeGreaterThanOrEqual(FLOOR - 4);
    expect(host.rekaPx()).toBeLessThan(FLOOR);
    expect(host.domWidth()).toBe(FLOOR);
  });

  it("(1) also runs on a first mount, after the product's own width repair", async () => {
    // The panel starts below the floor (Reka's 373 px); the product writes its minimum and repairs the
    // basis in the same apply, and the rebase still sees Reka's size below the DOM floor.
    const host = buildHost({ pct: 20, heldAtFloor: false });
    const seen = record(host);
    const { h } = start(host);
    await settle(h);
    expect(host.panel.style.minWidth).toBe(`${FLOOR}px`);
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    expect(host.rekaPx()).toBeLessThan(FLOOR);
    expect(host.rekaPx()).toBeGreaterThanOrEqual(FLOOR - 4);
  });

  it("(2) does nothing in a group wider than 4,000 px and runs at 4,000 px", async () => {
    // 10 % of a 4,000 px group is 400 px, under the floor; 20 % would be 800 px, above it, and R-C rightly
    // does nothing there, which would make the control below say nothing about the width.
    const wide = buildHost({ pct: 10, group: 4001 });
    const wideSeen = record(wide);
    const { h: wideH } = start(wide);
    await settle(wideH);
    // 4,001 px: no press reached the wide host's handle, and Reka's size is untouched.
    expect(wideSeen.filter((event) => event.target === "handle")).toEqual([]);
    expect(wide.state.pct).toBe(10);
    // The control: the same panel in a 4,000 px group runs, so the "nothing" above is about the width.
    const narrow = buildHost({ pct: 10, group: 4000 });
    const narrowSeen = record(narrow);
    const { h: narrowH } = start(narrow);
    await settle(narrowH);
    expect(types(narrowSeen)).toEqual(["mousedown", "mousemove", "mouseup"]);
  });

  it("(2) does nothing within 5 px of the floor or above it, and runs just outside the band", async () => {
    // Group 1864, handle 1: 37.5 % reads 698.6 px (5.4 px under); 37.6 % reads 700.5 px (inside the band).
    const outside = buildHost({ pct: 37.5 });
    const outsideSeen = record(outside);
    const { h: outsideH } = start(outside);
    await settle(outsideH);
    expect(types(outsideSeen)).toEqual(["mousedown", "mousemove", "mouseup"]);

    for (const pct of [37.6, 37.7, 40, 55]) {
      const host = buildHost({ pct });
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      expect(
        seen.filter((event) => event.target === "handle"),
        `${pct} % is inside the band or above the floor`,
      ).toEqual([]);
    }
  });

  it("(2) never ends above the floor over a whole step of the read, and a landing read at its lowest starts no second sequence", async () => {
    const storageWrite = vi.spyOn(Storage.prototype, "setItem");
    let sequences = 0;
    let secondSequences = 0;
    for (const group of [800, 1864, 2069, 3000, 4000]) {
      for (const handleWidth of [1, 3]) {
        const perPx = (group - handleWidth) / 100;
        // True sizes (px) that the 0.1 % step of the read can round either way, plus a dense run over
        // one step at the edge of the band, as the design check of A4.4 sweeps.
        const targets = [120.4, 372.6, 500.77, 640.01];
        for (let target = 690; target < 699.2; target += 0.71)
          targets.push(target);
        for (const target of targets) {
          const pct = target / perPx;
          const host = buildHost({ pct, group, handleWidth });
          const seen = record(host);
          const { h, dispose } = start(host, harness());
          await settle(h, 3);
          const presses = seen.filter(
            (event) => event.type === "mousedown",
          ).length;
          sequences += presses;
          if (presses > 1) secondSequences += 1;
          // The persistence trap: a landing above the floor lifts the DOM and the host stores a width.
          expect(
            host.rekaPx(),
            `${group}/${handleWidth}/${target}`,
          ).toBeLessThanOrEqual(FLOOR);
          expect(host.domWidth()).toBe(FLOOR);
          expect(presses).toBeLessThanOrEqual(3);
          if (group <= 2069)
            expect(
              presses,
              `${group}/${handleWidth}/${target}`,
            ).toBeLessThanOrEqual(1);
          dispose();
          host.destroy();
        }
      }
    }
    expect(storageWrite).not.toHaveBeenCalled();
    // The sweep reached the code it is about: many sequences ran (the wide groups may chain, A4.4).
    expect(sequences).toBeGreaterThan(100);
    expect(secondSequences).toBeLessThan(sequences);
  }, 120_000);

  it("(3) does nothing while the handle's state is drag, and runs when it is not", async () => {
    const host = buildHost({ pct: 20, handleState: "drag" });
    const seen = record(host);
    const { h } = start(host);
    await settle(h);
    expect(types(seen)).toEqual([]);
    host.handle.setAttribute("data-resize-handle-state", "inactive");
    await tick(h);
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
  });

  it("(4) does nothing on a PrimeVue shape or without a handle, while the existing writes still happen", async () => {
    // The Reka shape runs (control), so each "nothing" below is about the shape and not the harness.
    const reka = buildHost({ pct: 20 });
    const rekaSeen = record(reka);
    const { h: rekaH } = start(reka);
    await settle(rekaH);
    expect(types(rekaSeen)).toEqual(["mousedown", "mousemove", "mouseup"]);

    const prime = buildHost({ pct: 20, handle: "primevue", rekaPanel: false });
    const primeSeen = record(prime);
    const { h: primeH } = start(prime);
    await settle(primeH);
    expect(prime.panel.style.minWidth).toBe(`${FLOOR}px`);
    expect(primeSeen.filter((event) => event.type !== "resize")).toEqual([]);

    const bare = buildHost({ pct: 20, handle: "none" });
    const bareSeen = record(bare);
    const { h: bareH } = start(bare);
    await settle(bareH);
    expect(bare.panel.style.minWidth).toBe(`${FLOOR}px`);
    expect(bareSeen.filter((event) => event.type !== "resize")).toEqual([]);
  });

  it("(5) is idempotent: a second apply with the new size dispatches nothing", async () => {
    const host = buildHost({ pct: 20 });
    const seen = record(host);
    const { h } = start(host);
    await settle(h);
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    for (let round = 0; round < 3; round += 1) await tick(h);
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
  });

  it("(6) caps a completed sequence and the unengaged presses per observed data-panel-size value", async () => {
    // Reka takes the press and ignores the move: its size, and so its observed value, never changes.
    const stuck = buildHost({ pct: 20, moves: false });
    const stuckSeen = record(stuck);
    const { h: stuckH, dispose: stuckDispose } = start(stuck);
    await settle(stuckH);
    for (let round = 0; round < 5; round += 1) await tick(stuckH);
    expect(
      stuckSeen.filter((event) => event.type === "mousedown"),
    ).toHaveLength(1);
    expect(stuckSeen.filter((event) => event.type === "mouseup")).toHaveLength(
      1,
    );
    // The value changes (the host resyncs Reka): the cap starts again, once.
    stuck.resync(21);
    await settle(stuckH);
    for (let round = 0; round < 3; round += 1) await tick(stuckH);
    expect(
      stuckSeen.filter((event) => event.type === "mousedown"),
    ).toHaveLength(2);

    // One registry per handle, as on a page: the stuck host leaves before the next is built (its registry would
    // otherwise accept a press aimed at the same coordinates).
    stuckDispose();
    stuck.destroy();
    // Reka refuses the press: three presses for one value, never a fourth, and none moves.
    const refusing = buildHost({ pct: 20, accept: false });
    const refusingSeen = record(refusing);
    const { h: refusingH } = start(refusing);
    await settle(refusingH);
    for (let round = 0; round < 6; round += 1) await tick(refusingH);
    expect(
      refusingSeen.filter((event) => event.type === "mousedown"),
    ).toHaveLength(3);
    expect(
      refusingSeen.filter((event) => event.type === "mousemove"),
    ).toHaveLength(0);
    refusing.resync(21);
    await settle(refusingH);
    for (let round = 0; round < 6; round += 1) await tick(refusingH);
    expect(
      refusingSeen.filter((event) => event.type === "mousedown"),
    ).toHaveLength(6);
  });

  it("(6) the caps hold per key: at one group width a host that restores a value after each sequence gets one sequence per value, and a trusted mouseup ends the cycle", async () => {
    // F1 (planner, REPLY-1104), as amended by A5 (REPLY-1108). Something outside R-C restores Reka's size after each
    // sequence. The counters used to start again at every change of the observed value, so two alternating values were
    // not bounded at all; they are kept per key now, the pair (observed value, group width in whole px). This row holds
    // the group width fixed, so a key is a value here and the bound is the one F1 asked for.
    // The first version of this row said "one per value" with no width. It counted sequences and never asked where
    // Reka's size ends, so it pinned the dead zone that window 5 then showed on a real host, whose own watcher restores
    // the start value once after the group's width changes. Rows (16) and (17) assert the final size, and row (18)
    // pins what a change of the width earns. The bound stays; only its key changed.
    const host = buildHost({ pct: 20 });
    const { seen, h, feed } = withTracker(host);
    const sequences = (): number =>
      seen.filter((event) => event.type === "mousedown").length;
    await settle(h);
    expect(sequences()).toBe(1);
    for (let round = 0; round < 6; round += 1) {
      host.resync(round % 2 === 0 ? 21 : 20);
      await settle(h);
    }
    // 20 was spent at the start and 21 once: nothing more, however often the host alternates. The module's own
    // releases (a script's event is never trusted) did not clear the record either.
    expect(sequences()).toBe(2);
    // A trusted release is the user's own gesture, and it ends a cycle: each value is allowed once more.
    feed("mouseup", 0);
    host.resync(20);
    await settle(h);
    expect(sequences()).toBe(3);
    host.resync(21);
    await settle(h);
    host.resync(20);
    await settle(h);
    expect(sequences()).toBe(4);
  });

  it("(6) the record of spent values is bounded: after more than 32 distinct values the first is allowed once more", async () => {
    // A pin, not a RED row: without the bound the record would grow with every value the host ever shows.
    const host = buildHost({ pct: 10 });
    const { seen, h } = withTracker(host);
    const sequences = (): number =>
      seen.filter((event) => event.type === "mousedown").length;
    await settle(h);
    for (let step = 1; step < 40; step += 1) {
      host.resync(10 + step / 10);
      await settle(h);
    }
    expect(sequences()).toBe(40);
    host.resync(10);
    await settle(h);
    expect(sequences()).toBe(41);
  });

  it("(7) moves the other way for a left-hand handle", async () => {
    const host = buildHost({ pct: 20, side: "left" });
    const seen = record(host);
    const { h } = start(host);
    await settle(h);
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    const [down, move, up] = mice(seen) as [Seen, Seen, Seen];
    const distance = expectedDistance(20, 1864, 1);
    expect(move.x).toBe(down.x - distance);
    expect(up.x).toBe(move.x);
    // The modeled panel grew by dragging left: Reka's size is under the floor again, never above it.
    expect(host.rekaPx()).toBeGreaterThanOrEqual(FLOOR - 4);
    expect(host.rekaPx()).toBeLessThan(FLOOR);
  });

  it("(8) teardown disconnects the observer, removes the gate listeners and dispatches nothing afterwards", async () => {
    const created: Array<{ disconnected: number }> = [];
    const RealObserver = globalThis.MutationObserver;
    class TrackingObserver {
      readonly record = { disconnected: 0 };
      private readonly inner: MutationObserver;
      constructor(callback: MutationCallback) {
        this.inner = new RealObserver(callback);
        created.push(this.record);
      }
      observe(target: Node, options?: MutationObserverInit): void {
        this.inner.observe(target, options);
      }
      disconnect(): void {
        this.record.disconnected += 1;
        this.inner.disconnect();
      }
      takeRecords(): MutationRecord[] {
        return this.inner.takeRecords();
      }
    }
    globalThis.MutationObserver =
      TrackingObserver as unknown as typeof MutationObserver;
    const added: Array<[string, unknown, unknown]> = [];
    const removed: Array<[string, unknown, unknown]> = [];
    const addListener = window.addEventListener.bind(window);
    const removeListener = window.removeEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(
      (type: string, listener: unknown, options?: unknown) => {
        added.push([type, listener, options]);
        addListener(
          type,
          listener as EventListener,
          options as AddEventListenerOptions,
        );
      },
    );
    vi.spyOn(window, "removeEventListener").mockImplementation(
      (type: string, listener: unknown, options?: unknown) => {
        removed.push([type, listener, options]);
        removeListener(
          type,
          listener as EventListener,
          options as EventListenerOptions,
        );
      },
    );
    try {
      const host = buildHost({ pct: 20 });
      const seen = record(host);
      const { dispose, h } = start(host);
      await settle(h);
      // Control: the live controller ran its sequence and watches the panel.
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
      expect(created.length).toBeGreaterThanOrEqual(1);
      const gate = added.filter(
        ([type, , options]) =>
          ["mousedown", "mouseup", "mousemove"].includes(type) &&
          (options === true ||
            (options as { capture?: boolean } | undefined)?.capture === true),
      );
      expect(gate.map(([type]) => type).sort()).toEqual([
        "mousedown",
        "mousemove",
        "mouseup",
      ]);
      expect(new Set(gate.map(([, listener]) => listener)).size).toBe(1);

      dispose();
      dispose();
      expect(created.every((entry) => entry.disconnected >= 1)).toBe(true);
      for (const [type, listener, options] of gate) {
        expect(removed).toContainEqual([type, listener, options]);
      }
      const before = seen.length;
      host.resync(21);
      await tick(h);
      expect(types(seen.slice(before))).toEqual([]);
    } finally {
      globalThis.MutationObserver = RealObserver;
    }
  });

  it("(9) writes no storage and no style other than the existing three properties", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const clear = vi.spyOn(Storage.prototype, "clear");
    const styleProto = Object.getPrototypeOf(
      document.body.style,
    ) as CSSStyleDeclaration;
    const setProperty = vi.spyOn(styleProto, "setProperty");
    const host = buildHost({ pct: 20, heldAtFloor: false });
    const seen = record(host);
    const { dispose, h } = start(host);
    await settle(h);
    for (let round = 0; round < 2; round += 1) await tick(h);
    dispose();
    // Control: the sequence ran, so a clean record is not an idle one.
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    const written = new Set(setProperty.mock.calls.map(([name]) => name));
    for (const name of written)
      expect(["min-width", "width", "flex-basis"]).toContain(name);
    expect(written.has("flex-grow")).toBe(false);
  });

  it("(10) finds the handle the way the host spec's helper does", async () => {
    const shapes: Array<{ label: string; options: HostOptions }> = [
      {
        label: "a next Reka handle",
        options: { side: "right", handle: "reka" },
      },
      {
        label: "a previous Reka handle",
        options: { side: "left", handle: "reka" },
      },
      {
        label: "a PrimeVue gutter beside a Reka panel",
        options: { side: "right", handle: "primevue" },
      },
      { label: "no handle", options: { side: "right", handle: "none" } },
    ];
    const distance = expectedDistance(20, 1864, 1);
    for (const { label, options } of shapes) {
      const host = buildHost({ pct: 20, ...options });
      const found = findSplitterGutter(host.panel);
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      const sent = mice(seen);
      if (found.lookup === "reka_handle") {
        expect(
          sent.map((event) => event.type),
          label,
        ).toEqual(["mousedown", "mousemove", "mouseup"]);
        expect(sent[0]?.target, label).toBe("handle");
        expect(found.element, label).toBe(host.handle);
        const sign = found.side === "left" ? -1 : 1;
        expect((sent[1]?.x ?? 0) - (sent[0]?.x ?? 0), label).toBe(
          sign * distance,
        );
      } else {
        expect(sent, label).toEqual([]);
      }
    }
  });

  it("(11) checks the press by the return value of dispatchEvent and always releases", async () => {
    // Reka refuses: no move is sent, the release is, and the press repeats at most twice more.
    const refusing = buildHost({ pct: 20, accept: false });
    const refusingSeen = record(refusing);
    const { h: refusingH, dispose: refusingDispose } = start(refusing);
    await settle(refusingH);
    for (let round = 0; round < 5; round += 1) await tick(refusingH);
    expect(
      refusingSeen.filter((event) => event.type === "mousedown"),
    ).toHaveLength(3);
    expect(
      refusingSeen.filter((event) => event.type === "mousemove"),
    ).toHaveLength(0);
    expect(
      refusingSeen.filter((event) => event.type === "mouseup"),
    ).toHaveLength(3);
    for (const event of mice(refusingSeen))
      if (event.type === "mouseup") expect(event.target).toBe("window");
    refusingDispose();
    refusing.destroy();

    // Reka accepts: the state attribute is still stale when the move arrives (a Vue render), yet the
    // move is sent, so the check cannot be a read of that attribute.
    const accepting = buildHost({ pct: 20 });
    const acceptingSeen = record(accepting);
    const { h: acceptingH, dispose: acceptingDispose } = start(accepting);
    await settle(acceptingH);
    expect(types(acceptingSeen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    expect(accepting.state.handleStateAtMove).toBe("inactive");
    acceptingDispose();
    accepting.destroy();

    // The sequence throws at the move: the release still goes out, and the controller stays up.
    const throwing = buildHost({ pct: 20 });
    const throwingSeen = record(throwing);
    failMoveOnBody = true;
    const { h: throwingH } = start(throwing);
    await settle(throwingH);
    expect(throwingSeen.some((event) => event.type === "mousedown")).toBe(true);
    expect(
      throwingSeen.some(
        (event) => event.type === "mouseup" && event.target === "window",
      ),
    ).toBe(true);
    expect(throwing.panel.style.minWidth).toBe(`${FLOOR}px`);
  });

  it("(12) presses at the handle's rectangle as read at dispatch", async () => {
    const host = buildHost({ pct: 20 });
    const seen = record(host);
    const { h } = start(host);
    await settle(h);
    const first = mice(seen)[0];
    expect(first?.type).toBe("mousedown");
    expect(first?.x).toBe(host.centre());
    // The handle moves 7 px (D2 saw 2.5 to 6.6 px between two reads) and the host resyncs Reka. The value is a
    // new one (21): the caps are per value, so a value spent at the start would get no second sequence.
    const centreBefore = host.centre();
    host.moveHandle(7);
    expect(host.centre()).toBe(centreBefore + 7);
    seen.length = 0;
    host.resync(21);
    await settle(h);
    const downs = mice(seen).filter((event) => event.type === "mousedown");
    expect(downs).toHaveLength(1);
    expect(downs[0]?.x).toBe(centreBefore + 7);
    // The model refuses a press outside the handle's current rectangle, so a stale centre would fail.
    expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    expect(host.rekaPx()).toBeGreaterThanOrEqual(FLOOR - 4);
  });

  describe("(13) G1: nothing is dispatched while a trusted mouse button is down", () => {
    it("holds while a trusted press is down and runs after a trusted release", async () => {
      // Reka starts inside the band, so nothing is due at the start; a resync then makes one due.
      const host = buildHost({ pct: 37.6 });
      const { seen, h, feed, found } = withTracker(host);
      await settle(h);
      expect(found).toBe(true);
      feed("mousedown", 1);
      host.resync(20);
      await settle(h);
      expect(types(seen)).toEqual([]);
      // An event a script dispatches never sets or clears the state, the module's own included.
      window.dispatchEvent(new MouseEvent("mouseup", { buttons: 0 }));
      seen.length = 0;
      await tick(h);
      expect(types(seen)).toEqual([]);
      feed("mouseup", 0);
      await tick(h);
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    });

    it("clears on a trusted move with no button, as after a drag-and-drop that never sent a release", async () => {
      const host = buildHost({ pct: 37.6 });
      const { seen, h, feed } = withTracker(host);
      await settle(h);
      feed("mousedown", 1);
      host.resync(20);
      await settle(h);
      expect(types(seen)).toEqual([]);
      feed("mousemove", 0);
      await tick(h);
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    });

    it("never takes a synthetic event for a user's press, so its own sequence does not trip the gate", async () => {
      const host = buildHost({ pct: 37.6 });
      const { seen, h, feed } = withTracker(host);
      await settle(h);
      feed("mousedown", 1, false);
      host.resync(20);
      await settle(h);
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
      // The sequence's own untrusted press (buttons 1) did not hold the next one either (a new value: the caps
      // are per value, so 20, spent just now, would get no second sequence).
      seen.length = 0;
      host.resync(21);
      await settle(h);
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    });
  });

  describe("(14) G2: nothing is dispatched while an editable element outside the H3 mount has focus", () => {
    function editable(kind: string): HTMLElement {
      if (kind === "textarea") return document.createElement("textarea");
      if (kind === "select") return document.createElement("select");
      if (kind === "text input")
        return Object.assign(document.createElement("input"), { type: "text" });
      if (kind === "search input")
        return Object.assign(document.createElement("input"), {
          type: "search",
        });
      if (kind === "button") return document.createElement("button");
      if (kind === "checkbox")
        return Object.assign(document.createElement("input"), {
          type: "checkbox",
        });
      if (kind === "range")
        return Object.assign(document.createElement("input"), {
          type: "range",
        });
      const element = document.createElement("div");
      element.tabIndex = 0;
      // jsdom does not implement isContentEditable; a browser reports it for a contenteditable element.
      Object.defineProperty(element, "isContentEditable", { value: true });
      return element;
    }

    for (const kind of [
      "textarea",
      "text input",
      "search input",
      "select",
      "contenteditable element",
    ]) {
      it(`a focused ${kind} outside the mount holds the sequence back, and blur releases it`, async () => {
        const host = buildHost({ pct: 20 });
        const element = editable(kind);
        document.body.append(element);
        element.focus();
        expect(document.activeElement).toBe(element);
        const seen = record(host);
        const { h } = start(host);
        await settle(h);
        expect(types(seen)).toEqual([]);
        element.blur();
        await tick(h);
        expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
      });
    }

    for (const kind of ["button", "checkbox", "range"]) {
      it(`a focused ${kind} does not hold the sequence back`, async () => {
        const host = buildHost({ pct: 20 });
        const element = editable(kind);
        document.body.append(element);
        element.focus();
        expect(document.activeElement).toBe(element);
        const seen = record(host);
        const { h } = start(host);
        await settle(h);
        expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
      });
    }

    it("the body having focus does not hold the sequence back", async () => {
      const host = buildHost({ pct: 20 });
      expect(document.activeElement).toBe(document.body);
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    });

    it("an editable element inside the H3 mount does not hold the sequence back", async () => {
      const host = buildHost({ pct: 20 });
      const prompt = document.createElement("textarea");
      host.mount.append(prompt);
      prompt.focus();
      expect(document.activeElement).toBe(prompt);
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    });
  });

  describe("(15) a gated attempt retries and spends no cap", () => {
    it("holds across ten applies, then the first apply after the release dispatches the full sequence", async () => {
      const host = buildHost({ pct: 20 });
      const field = document.createElement("textarea");
      document.body.append(field);
      field.focus();
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      for (let round = 0; round < 10; round += 1) await tick(h);
      expect(types(seen)).toEqual([]);
      field.blur();
      await tick(h);
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
    });

    it("leaves the unengaged-press allowance whole: three presses still follow the release", async () => {
      const host = buildHost({ pct: 20, accept: false });
      const field = document.createElement("textarea");
      document.body.append(field);
      field.focus();
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      for (let round = 0; round < 10; round += 1) await tick(h);
      expect(seen.filter((event) => event.type === "mousedown")).toHaveLength(
        0,
      );
      field.blur();
      for (let round = 0; round < 6; round += 1) await tick(h);
      expect(seen.filter((event) => event.type === "mousedown")).toHaveLength(
        3,
      );
    });
  });

  describe("(16) to (20) A5: the host restores Reka's size, and R-C still meets the floor", () => {
    // The real shape of window 5 on 1.61.7: the group read 1,866.5 px at `floor` and 1,864.0 px from the first settle
    // on, and the host's `usePanelSizing` watcher then resized Reka back to 20 % (373.1 px, then 372.6 px). The
    // property the item needs is the final size, not a count of sequences, so rows (16) and (17) assert where Reka ends.
    const expectAtFloor = (host: Host): void => {
      const px = host.rekaPx();
      expect(px).toBeGreaterThanOrEqual(FLOOR - 5);
      expect(px).toBeLessThanOrEqual(FLOOR);
      expect(host.domWidth()).toBe(FLOOR);
    };

    it("(16) a host that restores the start size when the group's width changes still ends with Reka's size at the floor", async () => {
      const host = buildHost({
        pct: 20,
        group: 1866.5,
        restoreOnContainerResize: true,
      });
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      // The first sequence ran at 1,866.5 px (Reka 373.1 px, as read at `floor`) and landed.
      expect(types(seen)).toEqual(["mousedown", "mousemove", "mouseup"]);
      expectAtFloor(host);
      // The group becomes 1,864.0 px, as in the readback, and the host restores 20 % (372.6 px).
      host.setGroup(1864);
      await settle(h);
      expectAtFloor(host);
      expect(sequencesIn(seen)).toBe(2);
    });

    it("(17) a run of five width changes, each with the host's restore, ends inside the band after each one", async () => {
      const host = buildHost({
        pct: 20,
        group: 1866.5,
        restoreOnContainerResize: true,
      });
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      expectAtFloor(host);
      let sequences = sequencesIn(seen);
      expect(sequences).toBe(1);
      for (const width of [1864, 1860, 1855, 1850, 1845]) {
        host.setGroup(width);
        await settle(h);
        expectAtFloor(host);
        // Each change reaches a new key, and the restore that follows it gets exactly one sequence.
        expect(sequencesIn(seen)).toBe(sequences + 1);
        sequences += 1;
      }
    });

    it("(18) a host that restores the start size after each sequence, with the width unchanged, gets exactly one sequence", async () => {
      const host = buildHost({ pct: 20, restoreOnRelease: true });
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      for (let round = 0; round < 8; round += 1) await tick(h);
      expect(sequencesIn(seen)).toBe(1);
      // The positive control: the sequence ran and the host put the start size back, so one is a bound and not an absence.
      expect(host.state.pct).toBe(20);
    });

    it("(18) a change of the rounded group width between rounds earns one more sequence per round, the host restoring after each", async () => {
      const host = buildHost({ pct: 20, group: 1864, restoreOnRelease: true });
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      expect(sequencesIn(seen)).toBe(1);
      for (let round = 1; round <= 4; round += 1) {
        host.setGroup(1864 - 7 * round);
        await settle(h);
        for (let extra = 0; extra < 3; extra += 1) await tick(h);
        expect(sequencesIn(seen)).toBe(1 + round);
        expect(host.state.pct).toBe(20);
      }
    });

    it("(19) the key's width is the rounded px: under half a pixel keeps the key, the next whole px is a new one", async () => {
      const host = buildHost({ pct: 20, group: 1864, restoreOnRelease: true });
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      expect(sequencesIn(seen)).toBe(1);
      // 1,864.4 px rounds to 1,864: the same key, so nothing is sent. This is the named residual of A5.4, pinned.
      host.setGroup(1864.4);
      await settle(h);
      for (let extra = 0; extra < 3; extra += 1) await tick(h);
      expect(sequencesIn(seen)).toBe(1);
      // 1,865 px is another whole px: a new key.
      host.setGroup(1865);
      await settle(h);
      for (let extra = 0; extra < 3; extra += 1) await tick(h);
      expect(sequencesIn(seen)).toBe(2);
    });

    it("(20) a read that sends nothing creates no record entry: forty widths with Reka already in the band leave a spent key spent", async () => {
      // GUARD for the creation rule of A5.4. With the width in the key, an entry made for every read would fill the
      // record of 32 during a window-edge drag, and its clear would drop the entry of a key that bounds a ping-pong.
      const host = buildHost({ pct: 20, group: 1864, restoreOnRelease: true });
      const seen = record(host);
      const { h } = start(host);
      await settle(h);
      expect(sequencesIn(seen)).toBe(1);
      expect(host.state.pct).toBe(20);
      // Reka sits inside the band at forty other widths (a width near the floor was stored): every apply returns
      // before it would send anything, and so spends nothing.
      for (let step = 0; step < 40; step += 1) {
        const width = 1900 + step;
        host.setGroup(width);
        host.resync((702 / (width - host.handleWidth)) * 100);
        await settle(h);
      }
      expect(sequencesIn(seen)).toBe(1);
      // Back at the first key with the start size: it is still spent.
      host.setGroup(1864);
      host.resync(20);
      await settle(h);
      for (let extra = 0; extra < 3; extra += 1) await tick(h);
      expect(sequencesIn(seen)).toBe(1);
    });

    // (21) A6, RED on `9d198ec0`. The shape of window 6 on 1.61.7 (REPORT-I148), read from the host's own source and the
    // width diagnostic of window 3: opening a sidebar tab flips the host's side toolbar from its floating to its connected
    // style, and the toolbar's `max-width` (`SideToolbar.vue`: `transition-[max-width,...] duration-300 ease-in-out`,
    // 48 px to 56 px) animates for 300 ms. The splitter group is its flex sibling, so the group narrows by the same 8 px
    // (1,920 - 48 = 1,872 px before; 1,920 - 56 = 1,864 px after), whatever the side panel's size is. The panel size does not
    // move the width: the diagnostic read 1,864.0 px with the size at 20.0 and again with it at 36.1. Every frame of the
    // animation is a new width for the host's `containerWidth` watcher, which restores Reka's size at each tick, and the
    // tail of the easing is a run of sub-pixel steps that all round to the same whole px. The properties pinned here: the
    // size the product leaves is the final size, after the last tick, and not the count of sequences.
    it("(21) a group width that animates for 300 ms, the host restoring at every tick, still ends with Reka's size at the floor", async () => {
      // CSS `ease-in-out` as Tailwind writes it, cubic-bezier(0.4, 0, 0.2, 1), solved for x by bisection.
      const bezier = (a: number, b: number, u: number): number =>
        3 * a * u * (1 - u) ** 2 + 3 * b * u ** 2 * (1 - u) + u ** 3;
      const ease = (t: number): number => {
        let low = 0;
        let high = 1;
        for (let step = 0; step < 40; step += 1) {
          const mid = (low + high) / 2;
          if (bezier(0.4, 0.2, mid) < t) low = mid;
          else high = mid;
        }
        return bezier(0, 1, (low + high) / 2);
      };
      const FRAMES = 18; // 300 ms at 60 frames per second
      const widths = Array.from({ length: FRAMES }, (_, index) =>
        index === FRAMES - 1 ? 1864 : 1872 - 8 * ease((index + 1) / FRAMES),
      );
      // The tail is what the row is about: the last steps are under a pixel and round to the final whole px.
      expect(Math.round(widths[FRAMES - 3])).toBe(1864);
      expect(widths[FRAMES - 3] - 1864).toBeLessThan(0.5);

      const host = buildHost({
        pct: 20,
        group: 1872,
        restoreOnContainerResize: true,
      });
      const seen = record(host);
      const { h } = start(host);
      // One frame: Reka's renders, the host's restore and the observer run first (microtasks), then the scheduled
      // callbacks that were queued before this frame, and what they cause settles before the next frame.
      const frame = async (): Promise<void> => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        h.runFrame();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      };
      // The panel opens at 1,872 px and the width holds still for a while: a sequence lands.
      for (let step = 0; step < 12; step += 1) await frame();
      expectAtFloor(host);
      const before = sequencesIn(seen);
      expect(before).toBeGreaterThanOrEqual(1);
      // The toolbar's transition: one new width a frame, the host restoring Reka's size at each tick.
      for (const width of widths) {
        host.setGroup(width);
        await frame();
      }
      // The width has stopped at 1,864 px; a quiet half second of frames follows (the host does nothing more).
      for (let step = 0; step < 30; step += 1) await frame();
      // Model control: R-C was engaged by the animation, and the host did restore Reka's size at some tick.
      expect(sequencesIn(seen)).toBeGreaterThanOrEqual(before + 1);
      // The property: the final size. RED on `9d198ec0`: the last restore landed on a key the tail had already spent.
      expectAtFloor(host);
    });
  });

  describe("(22) to (26) A6: the settle gate sends nothing while the group's width moves", () => {
    // The gate (SETTLE_READS 6, MAX_SETTLE_REQUESTS 120): no sequence until the group's exact width has been the same at
    // six reads in a row, one read a frame; the retry is the controller's own coalesced scheduler. Every row steps whole
    // frames with `oneFrame`, because the gate counts frames and `settle` drains a queue to rest in no time at all.
    const expectAtFloor = (host: Host): void => {
      expect(host.rekaPx()).toBeGreaterThanOrEqual(FLOOR - 5);
      expect(host.rekaPx()).toBeLessThanOrEqual(FLOOR);
      expect(host.domWidth()).toBe(FLOOR);
    };

    it("(22) a width that changes at every frame sends nothing, and the sequence goes out at the sixth equal read, not before", async () => {
      const host = buildHost({
        pct: 20,
        group: 1872,
        restoreOnContainerResize: true,
      });
      const seen = record(host);
      const { h } = start(host);
      // The width changes at every frame for 40 frames, the host restoring Reka's size at each tick.
      for (let step = 1; step <= 40; step += 1) {
        host.setGroup(1872 - 0.2 * step);
        await oneFrame(h);
      }
      expect(sequencesIn(seen)).toBe(0);
      // The gate is waiting and not finished: one retry is queued, and Reka's size is still below the band.
      expect(h.pending()).toBe(1);
      expect(host.rekaPx()).toBeLessThan(FLOOR - 5);
      // The width holds still. Five equal reads are not enough.
      for (let step = 1; step <= 5; step += 1) await oneFrame(h);
      expect(sequencesIn(seen)).toBe(0);
      // The sixth equal read opens the gate: exactly one sequence, and the panel ends at the floor.
      await oneFrame(h);
      expect(sequencesIn(seen)).toBe(1);
      for (let step = 1; step <= 10; step += 1) await oneFrame(h);
      expect(sequencesIn(seen)).toBe(1);
      expectAtFloor(host);
      // The chain has ended: Reka stands in the band, so nothing asks for another frame.
      expect(h.pending()).toBe(0);
    });

    it("(22) two requests for an apply in one frame give one read", async () => {
      // A resize, a second resize and a rewrite of `data-panel-size` (the observer's trigger), all in one frame.
      const burst = async (host: Host): Promise<void> => {
        window.dispatchEvent(new Event("resize"));
        window.dispatchEvent(new Event("resize"));
        host.resync(host.state.pct);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      };
      // Control: with Reka inside the band the gate asks for nothing, so each trigger below is the only request. The queue
      // going from empty to one callback shows that each of them does ask, and then that the scheduler coalesces three.
      const inBand = buildHost({ pct: 37.5, group: 1872 });
      const control = start(inBand);
      control.h.run();
      expect(control.h.pending()).toBe(0);
      window.dispatchEvent(new Event("resize"));
      expect(control.h.pending()).toBe(1);
      expect(control.h.runFrame()).toBe(1);
      inBand.resync(inBand.state.pct);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(control.h.pending()).toBe(1);
      expect(control.h.runFrame()).toBe(1);
      expect(control.h.pending()).toBe(0);
      await burst(inBand);
      expect(control.h.pending()).toBe(1);
      expect(control.h.runFrame()).toBe(1);
      expect(control.h.pending()).toBe(0);
      control.dispose();
      inBand.destroy();
      // The gated host: the gate's own retry is already queued when the same three triggers arrive in its frame.
      const host = buildHost({ pct: 20, group: 1872 });
      const { h } = start(host);
      expect(h.pending()).toBe(1);
      await burst(host);
      expect(h.pending()).toBe(1);
      // One read for the frame, the gate asks for the next frame, and the next one is again a single read.
      expect(h.runFrame()).toBe(1);
      expect(h.pending()).toBe(1);
      await burst(host);
      expect(h.runFrame()).toBe(1);
    });

    it("(23) a window-edge drag, 60 frames of a width that moves by 1 px and by under half a pixel, sends nothing, and one sequence follows when it stops", async () => {
      const host = buildHost({
        pct: 20,
        group: 1900,
        restoreOnContainerResize: true,
      });
      const seen = record(host);
      const { h } = start(host);
      let width = 1900;
      for (let step = 0; step < 60; step += 1) {
        width -= step % 2 === 0 ? 1 : 0.3;
        host.setGroup(width);
        await oneFrame(h);
      }
      expect(sequencesIn(seen)).toBe(0);
      expect(host.rekaPx()).toBeLessThan(FLOOR - 5);
      for (let step = 1; step <= 5; step += 1) await oneFrame(h);
      expect(sequencesIn(seen)).toBe(0);
      await oneFrame(h);
      expect(sequencesIn(seen)).toBe(1);
      for (let step = 1; step <= 10; step += 1) await oneFrame(h);
      expect(sequencesIn(seen)).toBe(1);
      expectAtFloor(host);
    });

    it("(24) the retry chain is bounded at 120 requests, and a resize starts it again", async () => {
      const host = buildHost({ pct: 20, group: 1900 });
      const seen = record(host);
      const { h } = start(host);
      // The width moves at every frame for 300 frames with no event of its own (as the toolbar's transition does), so the
      // only requests are the gate's. The constructor's read made the first request, and each of 120 requests is one read.
      let reads = 0;
      for (let step = 1; step <= 300; step += 1) {
        host.state.group = 1900 - 0.5 * step;
        reads += await oneFrame(h);
      }
      expect(reads).toBe(120);
      expect(h.pending()).toBe(0);
      expect(sequencesIn(seen)).toBe(0);
      // A resize is an apply that nobody in the chain asked for: it starts a new chain with a full count.
      host.state.group = 1700;
      window.dispatchEvent(new Event("resize"));
      expect(h.pending()).toBe(1);
      expect(await oneFrame(h)).toBe(1);
      expect(h.pending()).toBe(1);
      // The width now holds still: the new chain ends in one sequence at the sixth equal read, and Reka ends at the floor.
      for (let step = 1; step <= 8; step += 1) await oneFrame(h);
      expect(sequencesIn(seen)).toBe(1);
      expectAtFloor(host);
    });

    it("(25) a retry queued before dispose dispatches nothing after it", async () => {
      const run = async (
        disposeAtFrame: number | undefined,
      ): Promise<{
        sequences: number;
        pendingAtDispose: number | undefined;
      }> => {
        const host = buildHost({ pct: 20, group: 1872 });
        const seen = record(host);
        const { dispose, h } = start(host);
        let pendingAtDispose: number | undefined;
        for (let frame = 1; frame <= 12; frame += 1) {
          if (frame === disposeAtFrame) {
            pendingAtDispose = h.pending();
            dispose();
          }
          await oneFrame(h);
        }
        const sequences = sequencesIn(seen);
        dispose();
        host.destroy();
        return { sequences, pendingAtDispose };
      };
      // Control: the same host with no teardown sends its sequence at the sixth equal read.
      expect((await run(undefined)).sequences).toBe(1);
      // Torn down at frame 3 with a retry queued: the queued callback still runs (the test's `cancel` is a no-op, as a
      // late frame would be) and finds the controller gone.
      const torn = await run(3);
      expect(torn.pendingAtDispose).toBe(1);
      expect(torn.sequences).toBe(0);
    });

    it("(26) a read the gate holds back creates no key and spends no cap: forty held reads leave a spent key spent", async () => {
      // GUARD for the order of the gate and the key lookup. A gated read that created an entry would fill the record of 32
      // during a window-edge drag, and its clear would drop the entry of the key that bounds a ping-pong.
      const host = buildHost({ pct: 20, group: 1872, restoreOnRelease: true });
      const seen = record(host);
      const { h } = start(host);
      for (let step = 1; step <= 12; step += 1) await oneFrame(h);
      expect(sequencesIn(seen)).toBe(1);
      // The host put the start size back after the drag: Reka is below the band, and only the spent key holds it.
      expect(host.state.pct).toBe(20);
      // Forty other widths, one a frame: Reka stays below the band and the gate holds every read back.
      for (let step = 0; step < 40; step += 1) {
        host.setGroup(1900 + step);
        await oneFrame(h);
      }
      expect(sequencesIn(seen)).toBe(1);
      expect(host.state.pct).toBe(20);
      // Back at the first key and still: the gate opens, finds the key spent and sends nothing.
      host.setGroup(1872);
      for (let step = 1; step <= 10; step += 1) await oneFrame(h);
      expect(sequencesIn(seen)).toBe(1);
      expect(host.state.pct).toBe(20);
    });
  });
});
