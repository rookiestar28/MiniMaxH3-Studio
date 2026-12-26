import { seamReady, seamUnavailable, type SeamResult } from "./hostSeams";

export type CanvasKeyboardGuardLease = Readonly<{ release(): void }>;
type Shape = Readonly<{
  owner: object;
  element: HTMLCanvasElement;
  document: Document;
  window: Window;
  key: EventListener;
  ghost: EventListener | null;
}>;
type Consumer = { invalidated: boolean; notify(): void };
type Entry = {
  host: unknown;
  shape: Shape;
  consumers: Set<Consumer>;
  removed: Map<"keydown" | "keyup", Set<EventListener>>;
  down: Set<string>;
  invalid: boolean;
  installed: boolean;
  observe(event: KeyboardEvent): void;
  blur(event: Event): void;
};
const entries = new WeakMap<object, Entry>();
const refuse = () => seamUnavailable("canvas_keyboard_guard_unavailable");

function data(host: unknown, member: string): unknown {
  let current = host;
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      current === null ||
      (typeof current !== "object" && typeof current !== "function")
    )
      return undefined;
    const descriptor = Reflect.getOwnPropertyDescriptor(current, member);
    if (descriptor !== undefined)
      return "value" in descriptor ? descriptor.value : undefined;
    current = Reflect.getPrototypeOf(current);
  }
  return undefined;
}

type Member =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "opaque" }>
  | Readonly<{ kind: "data"; own: boolean; value: unknown }>;

// Like data(), but keeps a member that is absent on the whole prototype chain apart
// from a data member holding undefined and from an accessor ("opaque": never read,
// never called). A chain that ends in null is the only proof of absence.
function member(host: unknown, name: string): Member {
  let current = host;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === null) return { kind: "absent" };
    if (typeof current !== "object" && typeof current !== "function")
      return { kind: "opaque" };
    const descriptor = Reflect.getOwnPropertyDescriptor(current, name);
    if (descriptor !== undefined)
      return "value" in descriptor
        ? { kind: "data", own: depth === 0, value: descriptor.value }
        : { kind: "opaque" };
    current = Reflect.getPrototypeOf(current);
  }
  return { kind: "opaque" };
}

function canvasOwner(host: unknown): unknown {
  // CRITICAL: inspect descriptors only; never read app.canvas or call a host getter.
  // Native hosts use canvas data, or (ComfyUI_frontend v1.55.11+) a prototype
  // canvas getter/setter backed by own canvasInternal data. Dropping that backing
  // shape prevents both the clip editor and crop dialog from opening on newer hosts.
  let current = host;
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      current === null ||
      (typeof current !== "object" && typeof current !== "function")
    )
      return undefined;
    const descriptor = Reflect.getOwnPropertyDescriptor(current, "canvas");
    if (descriptor !== undefined) {
      if ("value" in descriptor) return descriptor.value;
      if (
        current === host ||
        typeof descriptor.get !== "function" ||
        typeof descriptor.set !== "function"
      )
        return undefined;
      const backing = Reflect.getOwnPropertyDescriptor(
        host as object,
        "canvasInternal",
      );
      return backing !== undefined && "value" in backing
        ? backing.value
        : undefined;
    }
    current = Reflect.getPrototypeOf(current);
  }
  return undefined;
}

// Frontend 1.62 has no _ghostKeyHandler member. Its placement keydown listener is
// anonymous and exists only while _finishGhostPlacement holds a function (ghostNodeId
// is set just before). Idle means: the legacy member absent, no placement id, the
// _ghostPlacementBlocked flag an own boolean (the positive mark of that build), and
// _finishGhostPlacement an own member that is not a function.
function idleFrontend162Placement(owner: object, ghostId: unknown): boolean {
  const flag = member(owner, "_ghostPlacementBlocked");
  const finish = member(owner, "_finishGhostPlacement");
  return (
    member(owner, "_ghostKeyHandler").kind === "absent" &&
    ghostId === null &&
    flag.kind === "data" &&
    flag.own &&
    typeof flag.value === "boolean" &&
    finish.kind === "data" &&
    finish.own &&
    typeof finish.value !== "function"
  );
}

function readShape(host: unknown): Shape | null {
  const owner = canvasOwner(host);
  if (owner === null || typeof owner !== "object") return null;
  const element = data(owner, "canvas");
  const key = data(owner, "_key_callback");
  const ghost = data(owner, "_ghostKeyHandler");
  const ghostId = data(data(owner, "state"), "ghostNodeId");
  // CRITICAL: admit a canvas only when every key listener that can reach it during an
  // editor session is named: _key_callback (document keyup) and either the
  // _ghostKeyHandler of frontends before 1.62 or, from frontend 1.62, no ghost placement
  // at all. 1.62 dropped _ghostKeyHandler; its placement keydown listener is anonymous,
  // so it cannot be suspended and the guard must refuse while a placement runs. Too
  // loose, and Escape, Delete and Backspace typed in the editor reach the canvas and
  // delete nodes; too strict, and the editor and crop dialog close on a healthy host.
  // Do not read the host version, treat an absent member as null, or drop a placement check.
  const legacyGhost =
    (ghost === null && ghostId === null) ||
    (typeof ghost === "function" &&
      (typeof ghostId === "string" ||
        (typeof ghostId === "number" && Number.isFinite(ghostId))));
  if (
    typeof document === "undefined" ||
    typeof HTMLCanvasElement === "undefined" ||
    !(element instanceof HTMLCanvasElement) ||
    element.ownerDocument !== document ||
    document.defaultView === null ||
    data(owner, "_events_binded") !== true ||
    typeof key !== "function" ||
    !(legacyGhost || idleFrontend162Placement(owner, ghostId))
  )
    return null;
  return {
    owner,
    element,
    document,
    window: document.defaultView,
    key: key as EventListener,
    ghost: typeof ghost === "function" ? (ghost as EventListener) : null,
  };
}

/** A read-only factory; acquisition rechecks the current callback lifecycle. */
export function probeCanvasKeyboardGuard(
  host: unknown,
): SeamResult<
  (onInvalidated: () => void) => SeamResult<CanvasKeyboardGuardLease>
> {
  try {
    return readShape(host) === null
      ? refuse()
      : seamReady((notify) => acquireCanvasKeyboardGuard(host, notify));
  } catch {
    return refuse();
  }
}

function current(entry: Entry): Shape | null {
  try {
    const shape = readShape(entry.host);
    return shape !== null &&
      shape.owner === entry.shape.owner &&
      shape.element === entry.shape.element &&
      shape.document === entry.shape.document &&
      shape.window === entry.shape.window
      ? shape
      : null;
  } catch {
    return null;
  }
}

function suspend(entry: Entry, shape: Shape): void {
  for (const [type, callback] of [
    ["keyup", shape.key],
    ["keydown", shape.ghost],
  ] as const) {
    if (callback === null) continue;
    // IMPORTANT: repeat removal on every capture event. A host can register the same
    // callback again; a remembered identity does not prove the listener remains suspended.
    entry.removed.get(type)!.add(callback);
    shape.document.removeEventListener(type, callback, true);
  }
}

function restore(entry: Entry): void {
  const shape = current(entry);
  if (shape !== null)
    for (const [type, callback] of [
      ["keyup", shape.key],
      ["keydown", shape.ghost],
    ] as const) {
      if (callback === null || !entry.removed.get(type)!.has(callback))
        continue;
      try {
        shape.document.addEventListener(type, callback, true);
      } catch {
        /* Bounded teardown must not throw into unmount. */
      }
    }
  entry.removed.get("keydown")!.clear();
  entry.removed.get("keyup")!.clear();
}

function finish(entry: Entry): void {
  if (entry.consumers.size !== 0 || entry.down.size !== 0 || !entry.installed)
    return;
  entry.installed = false;
  for (const [type, callback] of [
    ["keydown", entry.observe],
    ["keyup", entry.observe],
    ["keypress", entry.observe],
    ["blur", entry.blur],
  ] as const)
    try {
      entry.shape.window.removeEventListener(
        type,
        callback as EventListener,
        true,
      );
    } catch {
      /* External teardown cannot throw into the editor lifecycle. */
    }
  if (entries.get(entry.shape.owner) === entry)
    entries.delete(entry.shape.owner);
}

function invalidate(entry: Entry, event: KeyboardEvent): void {
  // IMPORTANT: block this dispatch before notifying a consumer that can synchronously
  // unmount and restore host callbacks. An unproved key must never continue to capture.
  event.stopImmediatePropagation();
  entry.invalid = true;
  for (const consumer of [...entry.consumers]) {
    if (consumer.invalidated) continue;
    consumer.invalidated = true;
    try {
      consumer.notify();
    } catch {
      /* Other consumers still require notification. */
    }
  }
}

function createEntry(host: unknown, shape: Shape): Entry {
  const entry: Entry = {
    host,
    shape,
    consumers: new Set(),
    removed: new Map([
      ["keydown", new Set()],
      ["keyup", new Set()],
    ]),
    down: new Set(),
    invalid: false,
    installed: false,
    observe(event) {
      const code = event.code || event.key;
      if (entry.consumers.size === 0) {
        // IMPORTANT: close/invalidation can unmount at keydown. Restore callbacks immediately
        // but drain its trailing keypress/keyup; a fresh host keydown owns its new gesture.
        if (event.type === "keyup" && entry.down.delete(code))
          event.stopImmediatePropagation();
        else if (event.type === "keypress" && entry.down.has(code))
          event.stopImmediatePropagation();
        else if (event.type === "keydown" && !event.repeat)
          entry.down.delete(code);
        finish(entry);
        return;
      }
      if (event.type === "keydown") entry.down.add(code);
      else if (event.type === "keyup") entry.down.delete(code);
      const next = current(entry);
      if (entry.invalid || next === null) {
        invalidate(entry, event);
        return;
      }
      try {
        suspend(entry, next);
      } catch {
        invalidate(entry, event);
      }
    },
    blur(event) {
      // IMPORTANT: window capture also observes descendant blur. Focus return at close
      // must retain the editor's trailing keyup; only actual window blur abandons it.
      if (event.target !== event.currentTarget) return;
      entry.down.clear();
      finish(entry);
    },
  };
  return entry;
}

/** Suspend only the host's declared canvas keyboard capture callbacks while presented. */
export function acquireCanvasKeyboardGuard(
  host: unknown,
  onInvalidated: () => void,
): SeamResult<CanvasKeyboardGuardLease> {
  try {
    const shape = readShape(host);
    if (shape === null || typeof onInvalidated !== "function") return refuse();
    let entry = entries.get(shape.owner);
    if (
      entry !== undefined &&
      (entry.host !== host ||
        current(entry) === null ||
        (entry.invalid && entry.consumers.size > 0))
    )
      return refuse();
    if (entry === undefined) entry = createEntry(host, shape);
    try {
      suspend(entry, shape);
      if (!entry.installed) {
        entry.installed = true;
        entry.shape.window.addEventListener("keydown", entry.observe, true);
        entry.shape.window.addEventListener("keyup", entry.observe, true);
        entry.shape.window.addEventListener("keypress", entry.observe, true);
        entry.shape.window.addEventListener("blur", entry.blur, true);
      }
    } catch {
      if (entry.consumers.size === 0) {
        restore(entry);
        entry.down.clear();
        finish(entry);
      } else entry.invalid = true;
      return refuse();
    }
    entry.invalid = false;
    const consumer = { invalidated: false, notify: onInvalidated };
    entry.consumers.add(consumer);
    entries.set(shape.owner, entry);
    const ownedEntry = entry;
    let released = false;
    return seamReady(
      Object.freeze({
        release() {
          if (released) return;
          released = true;
          ownedEntry.consumers.delete(consumer);
          if (ownedEntry.consumers.size !== 0) return;
          restore(ownedEntry);
          finish(ownedEntry);
        },
      }),
    );
  } catch {
    return refuse();
  }
}
